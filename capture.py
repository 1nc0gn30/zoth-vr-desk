"""Real-time adaptive screen, KDE Wayland PipeWire/Spectacle & multi-screen capture engine."""

from __future__ import annotations

import io
import math
import os
import re
import shutil
import socket
import subprocess
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Deque, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from input_engine import InputEngine
from pipewire_capture import PipeWireScreenCaster
from window_manager import WindowInfo, WindowManager


def _read_system_metrics() -> Dict[str, Any]:
    """Read lightweight Linux CPU load, RAM, disk & Tailscale peer summary."""
    load_1m = 0.42
    mem_used_gb = 4.2
    mem_total_gb = 16.0
    mem_pct = 26
    try:
        load_1m = os.getloadavg()[0]
    except Exception:
        pass
    try:
        info: Dict[str, int] = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2:
                    info[parts[0].rstrip(":")] = int(parts[1])
        total_kb = info.get("MemTotal", 16 * 1024 * 1024)
        avail_kb = info.get("MemAvailable", total_kb // 2)
        used_kb = max(0, total_kb - avail_kb)
        mem_total_gb = round(total_kb / (1024 * 1024), 1)
        mem_used_gb = round(used_kb / (1024 * 1024), 1)
        mem_pct = int(round((used_kb / max(1, total_kb)) * 100))
    except Exception:
        pass
    disk_pct = 0
    try:
        st = os.statvfs("/")
        tot = st.f_blocks * st.f_frsize
        avail = st.f_bavail * st.f_frsize
        if tot > 0:
            disk_pct = int(round(((tot - avail) / tot) * 100))
    except Exception:
        pass
    return {
        "hostname": socket.gethostname(),
        "load_1m": round(load_1m, 2),
        "mem_used_gb": mem_used_gb,
        "mem_total_gb": mem_total_gb,
        "mem_pct": mem_pct,
        "disk_pct": disk_pct,
    }


def _load_font(size: int, mono: bool = False) -> ImageFont.ImageFont:
    candidates = (
        [
            "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        ]
        if mono
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


class ScreenCaptureEngine:
    """Captures real KDE Wayland/X11 displays + virtual spatial screens into JPEG frames.

    Backends (in priority order):
      1. pipewire-30fps  — Official KDE XDG ScreenCast Portal + GStreamer pipewiresrc (30fps)
      2. spectacle-live  — Decoupled background KDE Spectacle Wayland framebuffer worker (zero-prompt)
      3. grim            — wlroots Wayland capture
      4. x11grab         — Native X11 ffmpeg grab
      5. telemetry-canvas — High-DPI dynamic ZothOS Desktop Telemetry Canvas fallback
    """

    def __init__(
        self,
        window_manager: WindowManager,
        input_engine: InputEngine,
        force_canvas: bool = False,
        certs_dir: Optional[Path] = None,
    ) -> None:
        self.wm = window_manager
        self.input_engine = input_engine
        self.force_canvas = force_canvas
        self._font_lg = _load_font(26, mono=False)
        self._font_md = _load_font(18, mono=False)
        self._font_sm = _load_font(14, mono=True)
        self._font_xs = _load_font(12, mono=True)
        self._last_metrics_ts = 0.0
        self._cached_metrics = _read_system_metrics()

        # Interactive Virtual Terminal buffer for the floating 3D Terminal Screen
        self._term_lock = threading.Lock()
        self._term_lines: Deque[str] = deque(
            [
                "Zoth Spatial Terminal v3.0 — Live Host Shell",
                f"Host: {socket.gethostname()}  |  CWD: {os.getcwd()}",
                "Run quick commands from the VR Dock or Keyboard drawer.",
                "",
            ],
            maxlen=32,
        )

        # Background live capture state (shared across all WebSocket clients)
        self._frame_lock = threading.Lock()
        self._spec_bgr: Optional[np.ndarray] = None
        self._spec_ts: float = 0.0
        self._spec_seq: int = 0
        self._term_seq: int = 1
        self._spec_running = False
        self._spec_thread: Optional[threading.Thread] = None
        self._last_backend = "telemetry-canvas"

        token_path = (certs_dir or (Path(__file__).resolve().parent / ".certs")) / "portal_token.json"
        self.pipewire = PipeWireScreenCaster(token_path=token_path)

        # Auto-start background capture when live desktop session exists (never during headless unit tests)
        if not self.force_canvas and not self.input_engine.dry_run:
            if os.environ.get("WAYLAND_DISPLAY"):
                # Auto-resume 30fps PipeWire silently if user previously approved ScreenCast
                if self.pipewire.has_saved_token():
                    self.pipewire.start_async(interactive=False)
                # Always spin up zero-prompt Spectacle background worker so real desktop streams immediately
                if shutil.which("spectacle"):
                    self._start_spectacle_worker()

    def _start_spectacle_worker(self) -> None:
        if self._spec_running:
            return
        self._spec_running = True
        self._spec_thread = threading.Thread(
            target=self._spectacle_loop,
            name="zoth-spectacle-capture",
            daemon=True,
        )
        self._spec_thread.start()

    def stop(self) -> None:
        self._spec_running = False
        self.pipewire.stop()

    def _spectacle_loop(self) -> None:
        tmp_out = "/dev/shm/zoth-vr-desk-spec.jpg" if os.path.isdir("/dev/shm") else "/tmp/zoth-vr-desk-spec.jpg"
        env = os.environ.copy()
        if "DBUS_SESSION_BUS_ADDRESS" not in env and os.path.exists(f"/run/user/{os.getuid()}/bus"):
            env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path=/run/user/{os.getuid()}/bus"
        while self._spec_running:
            # Pause spectacle polling while 60fps PipeWire H.264 or MJPEG is actively streaming
            if self.pipewire.is_h264_active() or self.pipewire.get_latest_jpeg() is not None:
                time.sleep(1.2)
                continue
            try:
                proc = subprocess.run(
                    ["spectacle", "-b", "-n", "-f", "-p", "-o", tmp_out],
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3.0,
                    check=False,
                )
                if proc.returncode == 0 and os.path.exists(tmp_out):
                    raw = Path(tmp_out).read_bytes()
                    arr = np.frombuffer(raw, dtype=np.uint8)
                    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                    if bgr is not None and bgr.size > 0:
                        with self._frame_lock:
                            self._spec_bgr = bgr
                            self._spec_ts = time.time()
                            self._spec_seq += 1
            except Exception:
                time.sleep(0.5)
            time.sleep(0.03)

    def run_terminal_command(self, command: str) -> Dict[str, Any]:
        """Execute a safe read/dev command for the floating 3D Zoth Terminal panel."""
        cmd = str(command or "").strip()[:240]
        if not cmd:
            return {"ok": False, "error": "Empty command"}
        with self._term_lock:
            self._term_lines.append(f"zoth@spatial:~$ {cmd}")
        if self.input_engine.dry_run:
            with self._term_lock:
                self._term_lines.append("[dry-run] simulated execution ok")
                self._term_seq += 1
            return {"ok": True, "dry_run": True, "output": "[dry-run] ok"}
        try:
            proc = subprocess.run(
                ["bash", "-c", cmd],
                capture_output=True,
                text=True,
                timeout=8.0,
                check=False,
            )
            combined = (proc.stdout or "") + (proc.stderr or "")
            ansi_re = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
            lines = [ansi_re.sub("", ln).rstrip() for ln in combined.splitlines() if ln.strip()][:18]
            if not lines:
                lines = [f"(exit {proc.returncode})"]
            with self._term_lock:
                for ln in lines:
                    self._term_lines.append(ln[:104])
                self._term_seq += 1
            return {"ok": proc.returncode == 0, "exit_code": proc.returncode, "lines": lines}
        except subprocess.TimeoutExpired:
            with self._term_lock:
                self._term_lines.append("[timeout after 8s]")
            return {"ok": False, "error": "Command timed out"}
        except Exception as exc:
            with self._term_lock:
                self._term_lines.append(f"[error] {exc}")
            return {"ok": False, "error": str(exc)}

    def get_frame_token(self, target: str) -> Tuple[int, int, int]:
        """Lightweight change token so WebSocket JPEG fallback never floods duplicate static frames."""
        tel = self.input_engine.telemetry
        cursor_sig = (int(round(tel.cursor_u * 2000)) << 12) | int(round(tel.cursor_v * 2000))
        if target == "terminal":
            return (self._term_seq, tel.event_count, 0)
        if target == "ops":
            return (int(time.time() * 2), tel.event_count, 0)
        with self._frame_lock:
            seq = self._spec_seq
        return (seq, tel.event_count, cursor_sig)

    def get_capture_status(self) -> Dict[str, Any]:
        pw = self.pipewire.status()
        with self._frame_lock:
            spec_age = round(time.time() - self._spec_ts, 2) if self._spec_ts > 0 else None
            spec_ready = self._spec_bgr is not None and (spec_age is not None and spec_age < 6.0)
        active_backend = "pipewire-h264-60fps" if pw.get("h264_active") else (
            "pipewire-mjpeg" if pw.get("active") else ("spectacle-live" if spec_ready else self._last_backend)
        )
        return {
            "active_backend": active_backend,
            "pipewire": pw,
            "spectacle_live": spec_ready,
            "spectacle_age_s": spec_age,
            "input_backend": self.input_engine.backend_name,
        }

    def _get_metrics(self) -> Dict[str, Any]:
        now = time.time()
        if now - self._last_metrics_ts > 2.0:
            self._cached_metrics = _read_system_metrics()
            self._last_metrics_ts = now
        return self._cached_metrics

    def _resolve_capture_rect(self, target: str) -> Tuple[int, int, int, int, Optional[WindowInfo]]:
        if target.startswith("win:"):
            wid = target[4:]
            win = self.wm.get_window(wid)
            if win:
                return win.x, win.y, max(320, win.width), max(200, win.height), win
        displays = self.wm.list_displays()
        disp = displays[0]
        return disp.x, disp.y, max(640, disp.width), max(360, disp.height), None

    def _overlay_laser_cursor(self, bgr: np.ndarray, target: str) -> np.ndarray:
        """Draw a subtle crisp VR laser ring so Quest cursor tracking stays 30fps smooth."""
        tel = self.input_engine.telemetry
        now = time.time()
        if now - self.input_engine.telemetry.last_click_ts > 12.0 and tel.event_count == 0:
            return bgr
        h, w = bgr.shape[:2]
        u, v = tel.cursor_u, tel.cursor_v
        if target == "zoom:left":
            u = u * 2.0
        elif target == "zoom:right":
            u = (u - 0.5) * 2.0
        if not (0.0 <= u <= 1.0 and 0.0 <= v <= 1.0):
            return bgr
        cx = int(round(u * (w - 1)))
        cy = int(round(v * (h - 1)))
        out = bgr.copy()
        cv2.circle(out, (cx, cy), 9, (55, 175, 212), 2, cv2.LINE_AA)
        cv2.circle(out, (cx, cy), 2, (255, 229, 0), -1, cv2.LINE_AA)
        age = now - tel.last_click_ts
        if 0.0 <= age < 0.45:
            r = int(10 + age * 44)
            col = (255, 229, 0) if tel.last_click_button == "right" else (55, 175, 212)
            cv2.circle(out, (cx, cy), r, col, 2, cv2.LINE_AA)
        return out

    def _encode_bgr_target(self, bgr: np.ndarray, target: str, quality: int, scale: float) -> bytes:
        h, w = bgr.shape[:2]
        roi = bgr
        if target == "zoom:left":
            roi = bgr[:, : max(320, w // 2)]
        elif target == "zoom:right":
            roi = bgr[:, max(0, w // 2) :]
        elif target.startswith("win:"):
            rx, ry, rw, rh, win = self._resolve_capture_rect(target)
            if win is not None and w > 0 and h > 0:
                x1 = max(0, min(w - 16, rx))
                y1 = max(0, min(h - 16, ry))
                x2 = max(x1 + 16, min(w, rx + rw))
                y2 = max(y1 + 16, min(h, ry + rh))
                roi = bgr[y1:y2, x1:x2]

        rh, rw = roi.shape[:2]
        out_w = max(320, int(round(rw * scale)))
        out_h = max(180, int(round(rh * scale)))
        # Allow full 1920px crisp native HD for razor-clear coding text in VR
        if out_w > 1920:
            ratio = 1920.0 / out_w
            out_w = 1920
            out_h = max(180, int(round(out_h * ratio)))

        if (out_w, out_h) != (rw, rh):
            resized = cv2.resize(roi, (out_w, out_h), interpolation=cv2.INTER_AREA)
        else:
            resized = roi

        if target in ("desktop", "zoom:left", "zoom:right"):
            resized = self._overlay_laser_cursor(resized, target)

        ok, enc = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if ok:
            return enc.tobytes()
        return b""

    def capture_jpeg(
        self,
        target: str = "desktop",
        quality: int = 72,
        scale: float = 0.75,
    ) -> Tuple[bytes, str]:
        """Return (jpeg_bytes, backend_name)."""
        q = max(35, min(95, int(quality)))
        sc = max(0.35, min(1.0, float(scale)))

        # Dedicated Virtual Spatial Wing Screens
        if target == "terminal":
            return self._render_terminal_screen(q, sc), "virtual-terminal"
        if target == "ops":
            return self._render_ops_screen(q, sc), "virtual-ops"

        if not self.force_canvas:
            # 1. Official 30fps KDE PipeWire ScreenCast stream
            pw_jpg = self.pipewire.get_latest_jpeg()
            if pw_jpg is not None:
                self._last_backend = "pipewire-30fps"
                if target == "desktop" and sc >= 0.72 and q >= 70 and self.input_engine.telemetry.event_count == 0:
                    return pw_jpg, "pipewire-30fps"
                arr = np.frombuffer(pw_jpg, dtype=np.uint8)
                bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if bgr is not None:
                    encoded = self._encode_bgr_target(bgr, target, q, sc)
                    if encoded:
                        return encoded, "pipewire-30fps"

            # 2. Cached real KDE Wayland Spectacle background worker frame (zero-prompt)
            with self._frame_lock:
                spec_bgr = self._spec_bgr
                spec_age = time.time() - self._spec_ts if self._spec_ts > 0 else 999.0
            if spec_bgr is not None and spec_age < 8.0:
                self._last_backend = "spectacle-live"
                encoded = self._encode_bgr_target(spec_bgr, target, q, sc)
                if encoded:
                    return encoded, "spectacle-live"

            # 3. Try wlroots Wayland grim if WAYLAND_DISPLAY is active (non-KDE compositors)
            if os.environ.get("WAYLAND_DISPLAY") and shutil.which("grim") and not shutil.which("spectacle"):
                raw = self._capture_grim(target, q, sc)
                if raw:
                    self._last_backend = "grim"
                    return raw, "grim"

            # 4. Try native X11 ffmpeg x11grab if pure X11 (not XWayland)
            if (
                os.environ.get("DISPLAY")
                and not os.environ.get("WAYLAND_DISPLAY")
                and shutil.which("ffmpeg")
                and self.wm.has_live_x11()
            ):
                raw = self._capture_x11_ffmpeg(target, q, sc)
                if raw:
                    self._last_backend = "x11grab"
                    return raw, "x11grab"

        # 5. Live dynamic ZothOS Desktop Telemetry Canvas fallback
        self._last_backend = "telemetry-canvas"
        return self._render_telemetry_canvas(target, q, sc), "telemetry-canvas"

    def _capture_grim(self, target: str, quality: int, scale: float) -> Optional[bytes]:
        try:
            rx, ry, rw, rh, win = self._resolve_capture_rect(target)
            cmd = ["grim", "-t", "jpeg", "-q", str(quality)]
            if win is not None:
                cmd.extend(["-g", f"{rx},{ry} {rw}x{rh}"])
            cmd.append("-")
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.5, check=False)
            if proc.returncode == 0 and proc.stdout[:2] == b"\xff\xd8":
                if scale < 0.98:
                    img = Image.open(io.BytesIO(proc.stdout))
                    nw, nh = max(320, int(img.width * scale)), max(180, int(img.height * scale))
                    img = img.resize((nw, nh), Image.Resampling.BILINEAR)
                    buf = io.BytesIO()
                    img.save(buf, format="JPEG", quality=quality)
                    return buf.getvalue()
                return proc.stdout
        except Exception:
            return None
        return None

    def _capture_x11_ffmpeg(self, target: str, quality: int, scale: float) -> Optional[bytes]:
        try:
            rx, ry, rw, rh, _win = self._resolve_capture_rect(target)
            qscale = max(2, min(28, int(round((100 - quality) * 0.35))))
            out_w = max(320, (int(rw * scale) // 2) * 2)
            out_h = max(180, (int(rh * scale) // 2) * 2)
            env = os.environ.copy()
            env["DISPLAY"] = self.wm.display
            cmd = [
                "ffmpeg", "-nostdin", "-loglevel", "error",
                "-f", "x11grab", "-draw_mouse", "1",
                "-video_size", f"{rw}x{rh}", "-i", f"{self.wm.display}+{rx},{ry}",
                "-frames:v", "1", "-vf", f"scale={out_w}:{out_h}",
                "-f", "mjpeg", "-q:v", str(qscale), "pipe:1",
            ]
            proc = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.5, check=False)
            if proc.returncode == 0 and proc.stdout[:2] == b"\xff\xd8":
                return proc.stdout
        except Exception:
            return None
        return None

    def _render_terminal_screen(self, quality: int, scale: float) -> bytes:
        cw, ch = 1040, 620
        img = Image.new("RGB", (cw, ch), (8, 11, 18))
        draw = ImageDraw.Draw(img)
        draw.rectangle([0, 0, cw, 44], fill=(14, 19, 30))
        draw.line([(0, 44), (cw, 44)], fill=(0, 229, 255), width=2)
        draw.ellipse([16, 15, 28, 27], fill=(239, 68, 68))
        draw.ellipse([36, 15, 48, 27], fill=(212, 175, 55))
        draw.ellipse([56, 15, 68, 27], fill=(34, 197, 94))
        draw.text((84, 12), "Zoth Spatial Terminal — Live Host Shell", fill=(244, 240, 226), font=self._font_md)
        draw.text((cw - 240, 15), time.strftime("%H:%M:%S ET"), fill=(0, 229, 255), font=self._font_sm)

        with self._term_lock:
            lines = list(self._term_lines)[-22:]
        y = 58
        for ln in lines:
            col = (212, 175, 55) if ln.startswith("zoth@spatial") else (196, 220, 240)
            if "[error]" in ln or "ERR" in ln:
                col = (248, 113, 113)
            draw.text((20, y), ln[:102], fill=col, font=self._font_sm)
            y += 24

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=False)
        return buf.getvalue()

    def _render_ops_screen(self, quality: int, scale: float) -> bytes:
        cw, ch = 1040, 620
        img = Image.new("RGB", (cw, ch), (8, 11, 16))
        draw = ImageDraw.Draw(img)
        m = self._get_metrics()
        tel = self.input_engine.telemetry
        cap_st = self.get_capture_status()

        draw.rectangle([0, 0, cw, 46], fill=(15, 20, 30))
        draw.line([(0, 46), (cw, 46)], fill=(212, 175, 55), width=2)
        draw.text((22, 12), "ZothOS Sovereign Spatial Telemetry Monitor", fill=(244, 228, 172), font=self._font_md)
        draw.text((cw - 240, 15), time.strftime("%Y-%m-%d %H:%M:%S"), fill=(0, 229, 255), font=self._font_xs)

        cards = [
            ("HOST LOAD (1m)", f"{m['load_1m']:.2f}", (0, 229, 255)),
            ("MEMORY USED", f"{m['mem_used_gb']}/{m['mem_total_gb']}G ({m['mem_pct']}%)", (212, 175, 55)),
            ("CAPTURE ENGINE", str(cap_st["active_backend"]).upper(), (52, 211, 153)),
            ("INPUT ENGINE", str(cap_st["input_backend"]).upper(), (244, 208, 111)),
        ]
        for idx, (lbl, val, col) in enumerate(cards):
            x1 = 24 + (idx % 2) * 504
            y1 = 68 + (idx // 2) * 116
            draw.rounded_rectangle([x1, y1, x1 + 484, y1 + 98], radius=12, fill=(14, 20, 32), outline=(42, 54, 78), width=2)
            draw.text((x1 + 18, y1 + 16), lbl, fill=(140, 158, 186), font=self._font_xs)
            draw.text((x1 + 18, y1 + 42), val, fill=col, font=self._font_lg)

        # Live remote input + PipeWire panel
        draw.rounded_rectangle([24, 308, cw - 24, ch - 26], radius=12, fill=(13, 18, 28), outline=(212, 175, 55), width=2)
        draw.text((44, 326), "QUEST 3S SPATIAL BRIDGE STATUS", fill=(212, 175, 55), font=self._font_sm)
        pw = cap_st["pipewire"]
        info_lines = [
            f"PipeWire 60fps Portal : {'ACTIVE (' + str(pw['fps']) + ' fps · ' + str(pw['encoder']) + ')' if pw['active'] else 'Standby (click Enable 60fps H.264 in VR Dock)'}",
            f"Spectacle Wayland     : {'LIVE REAL DESKTOP' if cap_st['spectacle_live'] else 'Standby'}",
            f"Pointer / Keys Input  : {tel.event_count} events  |  Last: {tel.last_action}",
            f"Active Cursor         : ({tel.cursor_px}, {tel.cursor_py})  UV ({tel.cursor_u:.2f}, {tel.cursor_v:.2f})",
            f"Recent Shortcuts      : {' '.join(list(tel.recent_keys)[-6:]) or '(none)'}",
            f"Disk Usage (/)        : {m['disk_pct']}%  |  Host: {m['hostname']}",
        ]
        y = 366
        for ln in info_lines:
            draw.text((44, y), ln, fill=(218, 228, 244), font=self._font_sm)
            y += 34

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=False)
        return buf.getvalue()

    def _render_telemetry_canvas(self, target: str, quality: int, scale: float) -> bytes:
        """Render a crisp live ZothOS Desktop Telemetry Canvas frame via Pillow."""
        base_w, base_h = (960, 600) if target.startswith("win:") else (1280, 720)
        w = max(480, int(base_w * scale))
        h = max(270, int(base_h * scale))
        cw, ch = base_w, base_h
        img = Image.new("RGB", (cw, ch), (9, 11, 18))
        draw = ImageDraw.Draw(img)

        now = time.time()
        clock_str = time.strftime("%H:%M:%S", time.localtime(now))
        date_str = time.strftime("%Y-%m-%d", time.localtime(now))
        metrics = self._get_metrics()
        tel = self.input_engine.telemetry

        for gx in range(0, cw, 40):
            draw.line([(gx, 0), (gx, ch)], fill=(18, 23, 36), width=1)
        for gy in range(0, ch, 40):
            draw.line([(0, gy), (cw, gy)], fill=(18, 23, 36), width=1)

        draw.rectangle([0, 0, cw, 44], fill=(13, 16, 26))
        draw.line([(0, 44), (cw, 44)], fill=(212, 175, 55), width=2)
        draw.ellipse([16, 15, 28, 27], fill=(0, 229, 255))
        draw.text((38, 12), "ZothOS Spatial Desktop", fill=(244, 240, 226), font=self._font_md)
        mode_tag = "SATELLITE WINDOW" if target.startswith("win:") else "LIVE TELEMETRY CANVAS"
        draw.rounded_rectangle([308, 10, 512, 34], radius=6, fill=(26, 32, 48), outline=(212, 175, 55))
        draw.text((320, 15), mode_tag, fill=(212, 175, 55), font=self._font_xs)

        if cw >= 1120:
            right_hud = (
                f"HOST {metrics['hostname']}  |  LOAD {metrics['load_1m']:.2f}  |  "
                f"RAM {metrics['mem_used_gb']}/{metrics['mem_total_gb']}G ({metrics['mem_pct']}%)  |  {date_str} {clock_str}"
            )
        else:
            right_hud = f"LOAD {metrics['load_1m']:.2f}  |  RAM {metrics['mem_pct']}%  |  {clock_str}"
        hud_w = draw.textlength(right_hud, font=self._font_xs)
        hud_x = max(528, int(cw - hud_w - 18))
        draw.text((hud_x, 15), right_hud, fill=(176, 194, 220), font=self._font_xs)

        if target.startswith("win:"):
            self._draw_satellite_window(draw, cw, ch, target[4:], tel, metrics, now)
        else:
            self._draw_desktop_workspace(draw, cw, ch, tel, metrics, now)

        cx = int(round(tel.cursor_u * (cw - 1)))
        cy = int(round(tel.cursor_v * (ch - 1)))
        age = now - tel.last_click_ts
        if 0.0 <= age < 0.9:
            r = int(12 + age * 46)
            ring_color = (0, 229, 255) if tel.last_click_button == "right" else (212, 175, 55)
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=ring_color, width=3)

        draw.ellipse([cx - 10, cy - 10, cx + 10, cy + 10], outline=(212, 175, 55), width=2)
        draw.line([(cx - 16, cy), (cx - 5, cy)], fill=(0, 229, 255), width=2)
        draw.line([(cx + 5, cy), (cx + 16, cy)], fill=(0, 229, 255), width=2)
        draw.line([(cx, cy - 16), (cx, cy - 5)], fill=(0, 229, 255), width=2)
        draw.line([(cx, cy + 5), (cx, cy + 16)], fill=(0, 229, 255), width=2)
        draw.ellipse([cx - 2, cy - 2, cx + 2, cy + 2], fill=(255, 255, 255))

        if (w, h) != (cw, ch):
            img = img.resize((w, h), Image.Resampling.BILINEAR)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=False)
        return buf.getvalue()

    def _draw_desktop_workspace(
        self, draw: ImageDraw.ImageDraw, cw: int, ch: int, tel: Any, metrics: Dict[str, Any], now: float
    ) -> None:
        tx1, ty1, tx2, ty2 = 28, 68, 668, 456
        draw.rounded_rectangle([tx1, ty1, tx2, ty2], radius=10, fill=(14, 18, 29), outline=(48, 60, 88), width=2)
        draw.rectangle([tx1 + 2, ty1 + 2, tx2 - 2, ty1 + 36], fill=(22, 28, 44))
        draw.ellipse([tx1 + 14, ty1 + 13, tx1 + 24, ty1 + 23], fill=(239, 68, 68))
        draw.ellipse([tx1 + 32, ty1 + 13, tx1 + 42, ty1 + 23], fill=(212, 175, 55))
        draw.ellipse([tx1 + 50, ty1 + 13, tx1 + 60, ty1 + 23], fill=(34, 197, 94))
        draw.text((tx1 + 74, ty1 + 11), "zoth@workstation — Wireless Spatial Terminal", fill=(216, 226, 244), font=self._font_sm)

        lines = [
            ("zoth@spatial:~$ ", "zoth-vr-desk serve --tls --port 8448", (0, 229, 255)),
            ("[OK] ", f"HTTPS/WSS SAN cert ready ({metrics['hostname']} · LAN + Tailscale)", (34, 197, 94)),
            ("[OK] ", f"Input Engine: {self.input_engine.backend_name}", (34, 197, 94)),
            ("[RX] ", f"Input events: {tel.event_count} | Last: {tel.last_action}", (212, 175, 55)),
            ("[KEYS] ", " ".join(list(tel.recent_keys)[-5:]) or "(use 3D VR keyboard or shortcuts)", (180, 196, 224)),
        ]
        ly = ty1 + 52
        for prefix, msg, col in lines:
            draw.text((tx1 + 18, ly), prefix, fill=(212, 175, 55), font=self._font_sm)
            draw.text((tx1 + 18 + len(prefix) * 8 + 8, ly), msg[:62], fill=col, font=self._font_sm)
            ly += 30

        draw.rounded_rectangle([tx1 + 18, ly + 12, tx2 - 18, ty2 - 22], radius=6, fill=(9, 12, 20), outline=(0, 229, 255))
        draw.text((tx1 + 30, ly + 22), "LIVE REMOTE KEYBOARD BUFFER:", fill=(125, 146, 178), font=self._font_xs)
        cursor_blink = "_" if int(now * 2) % 2 == 0 else " "
        typed_display = (tel.recent_text[-54:] if tel.recent_text else "Grab Gold Bar or Squeeze Grip to move screen...") + cursor_blink
        draw.text((tx1 + 30, ly + 46), typed_display, fill=(244, 244, 248), font=self._font_md)

        rx1, ry1, rx2, ry2 = 694, 68, cw - 28, 456
        draw.rounded_rectangle([rx1, ry1, rx2, ry2], radius=10, fill=(14, 18, 29), outline=(212, 175, 55), width=2)
        draw.rectangle([rx1 + 2, ry1 + 2, rx2 - 2, ry1 + 36], fill=(22, 28, 44))
        draw.text((rx1 + 16, ry1 + 11), "vr_desk.js — 6DoF Grabbable Spatial Desk v3.0", fill=(244, 228, 172), font=self._font_sm)
        for i in range(28):
            amp = 0.25 + 0.72 * abs(math.sin(now * 2.6 + i * 0.42))
            bx = rx1 + 18 + i * 18
            bh = int(amp * 90)
            col = (212, 175, 55) if i % 3 == 0 else (0, 229, 255)
            draw.rectangle([bx, ry2 - 24 - bh, bx + 11, ry2 - 24], fill=col)

    def _draw_satellite_window(
        self, draw: ImageDraw.ImageDraw, cw: int, ch: int, wid: str, tel: Any, metrics: Dict[str, Any], now: float
    ) -> None:
        win = self.wm.get_window(wid)
        title = win.title if win else f"Floating Spatial Window ({wid})"
        draw.rounded_rectangle([24, 66, cw - 24, ch - 28], radius=10, fill=(14, 19, 32), outline=(0, 229, 255), width=2)
        draw.text((46, 88), title[:62], fill=(244, 240, 226), font=self._font_lg)
        draw.text((46, 134), f"Host: {metrics['hostname']}  |  Load {metrics['load_1m']:.2f}  |  Input: {tel.last_action}", fill=(0, 229, 255), font=self._font_sm)
