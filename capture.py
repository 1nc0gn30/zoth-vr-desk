"""Real-time adaptive screen & per-window capture engine with live Telemetry Canvas fallback."""

from __future__ import annotations

import io
import math
import os
import shutil
import socket
import subprocess
import time
from typing import Any, Dict, Optional, Tuple

from PIL import Image, ImageDraw, ImageFont

from input_engine import InputEngine
from window_manager import WindowInfo, WindowManager


def _read_system_metrics() -> Dict[str, Any]:
    """Read lightweight Linux CPU load & RAM telemetry from /proc."""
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
    return {
        "hostname": socket.gethostname(),
        "load_1m": round(load_1m, 2),
        "mem_used_gb": mem_used_gb,
        "mem_total_gb": mem_total_gb,
        "mem_pct": mem_pct,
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
    """Captures real X11/Wayland screen or per-window regions into JPEG frames.

    Falls back to a high-DPI dynamic ZothOS Desktop Live Telemetry Canvas when
    headless or X11 DISPLAY is locked/unavailable.
    """

    def __init__(
        self,
        window_manager: WindowManager,
        input_engine: InputEngine,
        force_canvas: bool = False,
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

    def capture_jpeg(
        self,
        target: str = "desktop",
        quality: int = 72,
        scale: float = 0.75,
    ) -> Tuple[bytes, str]:
        """Return (jpeg_bytes, backend_name)."""
        q = max(35, min(95, int(quality)))
        sc = max(0.35, min(1.0, float(scale)))

        if not self.force_canvas:
            # 1. Try Wayland grim if WAYLAND_DISPLAY is active
            if os.environ.get("WAYLAND_DISPLAY") and shutil.which("grim"):
                raw = self._capture_grim(target, q, sc)
                if raw:
                    return raw, "grim"

            # 2. Try X11 ffmpeg x11grab if DISPLAY is active
            if os.environ.get("DISPLAY") and shutil.which("ffmpeg") and self.wm.has_live_x11():
                raw = self._capture_x11_ffmpeg(target, q, sc)
                if raw:
                    return raw, "x11grab"

        # 3. Live dynamic ZothOS Desktop Telemetry Canvas fallback
        return self._render_telemetry_canvas(target, q, sc), "telemetry-canvas"

    def _capture_grim(self, target: str, quality: int, scale: float) -> Optional[bytes]:
        try:
            rx, ry, rw, rh, win = self._resolve_capture_rect(target)
            cmd = ["grim", "-t", "jpeg", "-q", str(quality)]
            if win is not None:
                cmd.extend(["-g", f"{rx},{ry} {rw}x{rh}"])
            cmd.append("-")
            proc = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=1.5,
                check=False,
            )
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
            # ffmpeg qscale:v maps roughly 2 (best) to 31 (lowest)
            qscale = max(2, min(28, int(round((100 - quality) * 0.35))))
            out_w = max(320, (int(rw * scale) // 2) * 2)
            out_h = max(180, (int(rh * scale) // 2) * 2)
            env = os.environ.copy()
            env["DISPLAY"] = self.wm.display
            cmd = [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "x11grab",
                "-draw_mouse",
                "1",
                "-video_size",
                f"{rw}x{rh}",
                "-i",
                f"{self.wm.display}+{rx},{ry}",
                "-frames:v",
                "1",
                "-vf",
                f"scale={out_w}:{out_h}",
                "-f",
                "mjpeg",
                "-q:v",
                str(qscale),
                "pipe:1",
            ]
            proc = subprocess.run(
                cmd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=1.5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout[:2] == b"\xff\xd8":
                return proc.stdout
        except Exception:
            return None
        return None

    def _render_telemetry_canvas(self, target: str, quality: int, scale: float) -> bytes:
        """Render a crisp live ZothOS Desktop Telemetry Canvas frame via Pillow."""
        base_w, base_h = (960, 600) if target.startswith("win:") else (1280, 720)
        w = max(480, int(base_w * scale))
        h = max(270, int(base_h * scale))
        # Render at native 1280x720 (or 960x600 for satellite) and scale cleanly if needed
        cw, ch = base_w, base_h
        img = Image.new("RGB", (cw, ch), (9, 11, 18))
        draw = ImageDraw.Draw(img)

        now = time.time()
        clock_str = time.strftime("%H:%M:%S", time.localtime(now))
        date_str = time.strftime("%Y-%m-%d", time.localtime(now))
        metrics = self._get_metrics()
        tel = self.input_engine.telemetry

        # Subtle engineering grid
        grid_step = 40
        for gx in range(0, cw, grid_step):
            draw.line([(gx, 0), (gx, ch)], fill=(18, 23, 36), width=1)
        for gy in range(0, ch, grid_step):
            draw.line([(0, gy), (cw, gy)], fill=(18, 23, 36), width=1)

        # Subtle radial horizon glow accents (drawn as soft concentric bands)
        draw.rectangle([0, 0, cw, 44], fill=(13, 16, 26))
        draw.line([(0, 44), (cw, 44)], fill=(212, 175, 55), width=2)

        # Top desktop bar
        draw.ellipse([16, 15, 28, 27], fill=(0, 229, 255))
        draw.text((38, 12), "ZothOS Spatial Desktop", fill=(244, 240, 226), font=self._font_md)
        mode_tag = "SATELLITE WINDOW" if target.startswith("win:") else "LIVE TELEMETRY CANVAS"
        draw.rounded_rectangle([308, 10, 512, 34], radius=6, fill=(26, 32, 48), outline=(212, 175, 55))
        draw.text((320, 15), mode_tag, fill=(212, 175, 55), font=self._font_xs)

        right_hud = (
            f"HOST {metrics['hostname']}  |  LOAD {metrics['load_1m']:.2f}  |  "
            f"RAM {metrics['mem_used_gb']}/{metrics['mem_total_gb']}G ({metrics['mem_pct']}%)  |  {date_str} {clock_str}"
        )
        draw.text((cw - 650, 15), right_hud, fill=(176, 194, 220), font=self._font_xs)

        if target.startswith("win:"):
            self._draw_satellite_window(draw, cw, ch, target[4:], tel, metrics, now)
        else:
            self._draw_desktop_workspace(draw, cw, ch, tel, metrics, now)

        # Render live remote cursor + click ripple on top of canvas
        cx = int(round(tel.cursor_u * (cw - 1)))
        cy = int(round(tel.cursor_v * (ch - 1)))

        age = now - tel.last_click_ts
        if 0.0 <= age < 0.9:
            r = int(12 + age * 46)
            ring_color = (0, 229, 255) if tel.last_click_button == "right" else (212, 175, 55)
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=ring_color, width=3)

        # Precision crosshair cursor
        draw.ellipse([cx - 10, cy - 10, cx + 10, cy + 10], outline=(212, 175, 55), width=2)
        draw.line([(cx - 16, cy), (cx - 5, cy)], fill=(0, 229, 255), width=2)
        draw.line([(cx + 5, cy), (cx + 16, cy)], fill=(0, 229, 255), width=2)
        draw.line([(cx, cy - 16), (cx, cy - 5)], fill=(0, 229, 255), width=2)
        draw.line([(cx, cy + 5), (cx, cy + 16)], fill=(0, 229, 255), width=2)
        draw.ellipse([cx - 2, cy - 2, cx + 2, cy + 2], fill=(255, 255, 255))

        # Cursor coordinate tag
        tag_x = min(cw - 170, max(12, cx + 16))
        tag_y = min(ch - 32, max(52, cy + 14))
        draw.rounded_rectangle([tag_x, tag_y, tag_x + 154, tag_y + 22], radius=4, fill=(10, 14, 24), outline=(212, 175, 55))
        draw.text((tag_x + 8, tag_y + 4), f"UV {tel.cursor_u:.2f},{tel.cursor_v:.2f}", fill=(244, 228, 172), font=self._font_xs)

        if (w, h) != (cw, ch):
            img = img.resize((w, h), Image.Resampling.BILINEAR)

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=False)
        return buf.getvalue()

    def _draw_desktop_workspace(
        self,
        draw: ImageDraw.ImageDraw,
        cw: int,
        ch: int,
        tel: Any,
        metrics: Dict[str, Any],
        now: float,
    ) -> None:
        # Left pane: Interactive Terminal Window
        tx1, ty1, tx2, ty2 = 28, 68, 668, 456
        draw.rounded_rectangle([tx1, ty1, tx2, ty2], radius=10, fill=(14, 18, 29), outline=(48, 60, 88), width=2)
        draw.rectangle([tx1 + 2, ty1 + 2, tx2 - 2, ty1 + 36], fill=(22, 28, 44))
        draw.ellipse([tx1 + 14, ty1 + 13, tx1 + 24, ty1 + 23], fill=(239, 68, 68))
        draw.ellipse([tx1 + 32, ty1 + 13, tx1 + 42, ty1 + 23], fill=(212, 175, 55))
        draw.ellipse([tx1 + 50, ty1 + 13, tx1 + 60, ty1 + 23], fill=(34, 197, 94))
        draw.text((tx1 + 74, ty1 + 11), "zoth@workstation — Wireless Spatial Terminal", fill=(216, 226, 244), font=self._font_sm)

        lines = [
            ("zoth@spatial:~$ ", "zoth-vr-desk serve --tls --port 8448", (0, 229, 255)),
            ("[OK] ", "HTTPS/WSS SAN cert ready (LAN + Tailscale 100.106.132.5)", (34, 197, 94)),
            ("[OK] ", "WebXR immersive-vr & Quest Passthrough AR enabled", (34, 197, 94)),
            ("[RX] ", f"Input events: {tel.event_count} | Last: {tel.last_action}", (212, 175, 55)),
            ("[KEYS] ", " ".join(list(tel.recent_keys)[-5:]) or "(press shortcut or type in VR)", (180, 196, 224)),
        ]
        ly = ty1 + 52
        for prefix, msg, col in lines:
            draw.text((tx1 + 18, ly), prefix, fill=(212, 175, 55), font=self._font_sm)
            draw.text((tx1 + 18 + len(prefix) * 8 + 8, ly), msg[:62], fill=col, font=self._font_sm)
            ly += 30

        # Live remote keyboard input echo box
        draw.rounded_rectangle([tx1 + 18, ly + 12, tx2 - 18, ty2 - 22], radius=6, fill=(9, 12, 20), outline=(0, 229, 255))
        draw.text((tx1 + 30, ly + 22), "LIVE REMOTE KEYBOARD BUFFER:", fill=(125, 146, 178), font=self._font_xs)
        cursor_blink = "_" if int(now * 2) % 2 == 0 else " "
        typed_display = (tel.recent_text[-54:] if tel.recent_text else "Point laser at screen or type via VR keyboard...") + cursor_blink
        draw.text((tx1 + 30, ly + 46), typed_display, fill=(244, 244, 248), font=self._font_md)

        # Right pane: Code & Spatial Telemetry Window
        rx1, ry1, rx2, ry2 = 694, 68, cw - 28, 456
        draw.rounded_rectangle([rx1, ry1, rx2, ry2], radius=10, fill=(14, 18, 29), outline=(212, 175, 55), width=2)
        draw.rectangle([rx1 + 2, ry1 + 2, rx2 - 2, ry1 + 36], fill=(22, 28, 44))
        draw.text((rx1 + 16, ry1 + 11), "vr_desk.js — Curved WebXR Workspace", fill=(244, 228, 172), font=self._font_sm)

        code_lines = [
            "const arc = new THREE.CylinderGeometry(",
            "  radius, radius, height, 64, 1, true,",
            "  Math.PI - theta / 2, theta",
            ");",
            "// 6DoF Quest laser -> normalized UV(0..1)",
            "wsInput.send(JSON.stringify({",
            "  type: 'move', u: uv.x, v: 1 - uv.y",
            "}));",
        ]
        cy_line = ry1 + 54
        for idx, cl in enumerate(code_lines, start=1):
            draw.text((rx1 + 16, cy_line), f"{idx:02d}", fill=(88, 102, 130), font=self._font_sm)
            color = (114, 210, 255) if "//" not in cl else (112, 168, 128)
            draw.text((rx1 + 48, cy_line), cl, fill=color, font=self._font_sm)
            cy_line += 26

        # Live animated waveform / frame pulse bar inside code pane
        wy = ry2 - 84
        draw.text((rx1 + 18, wy - 20), "LIVE STREAM FRAME TELEMETRY", fill=(212, 175, 55), font=self._font_xs)
        for i in range(38):
            amp = int(18 + 16 * math.sin(now * 4.5 + i * 0.35))
            bx = rx1 + 18 + i * 14
            bar_col = (0, 229, 255) if i % 3 else (212, 175, 55)
            draw.rectangle([bx, wy + 44 - amp, bx + 9, wy + 44], fill=bar_col)

        # Bottom Dock: Open Windows Overview Strip
        dy1, dy2 = 480, ch - 26
        draw.rounded_rectangle([28, dy1, cw - 28, dy2], radius=10, fill=(13, 17, 27), outline=(42, 54, 78), width=2)
        draw.text((48, dy1 + 14), "ACTIVE WORKSPACE WINDOWS (CLICK OR FLOAT ANY WINDOW IN 3D)", fill=(212, 175, 55), font=self._font_xs)

        windows = self.wm.list_windows()[:4]
        card_w = (cw - 116 - 36) // 4
        for idx, win in enumerate(windows):
            cx1 = 48 + idx * (card_w + 12)
            cy1 = dy1 + 42
            cx2 = cx1 + card_w
            cy2 = dy2 - 18
            outline = (0, 229, 255) if win.active else (54, 68, 96)
            draw.rounded_rectangle([cx1, cy1, cx2, cy2], radius=8, fill=(20, 26, 40), outline=outline, width=2)
            draw.text((cx1 + 14, cy1 + 14), win.app.upper(), fill=(212, 175, 55), font=self._font_xs)
            draw.text((cx1 + 14, cy1 + 36), win.title[:26], fill=(238, 242, 250), font=self._font_sm)
            draw.text((cx1 + 14, cy1 + 66), f"{win.width}x{win.height}  @ ({win.x},{win.y})", fill=(132, 152, 184), font=self._font_xs)
            status = "FOCUSED" if win.active else ("MINIMIZED" if win.minimized else "READY")
            draw.text((cx1 + 14, cy2 - 28), status, fill=(0, 229, 255) if win.active else (142, 162, 192), font=self._font_xs)

    def _draw_satellite_window(
        self,
        draw: ImageDraw.ImageDraw,
        cw: int,
        ch: int,
        window_id: str,
        tel: Any,
        metrics: Dict[str, Any],
        now: float,
    ) -> None:
        win = self.wm.get_window(window_id)
        title = win.title if win else f"Floating Window {window_id}"
        app = win.app if win else "Satellite"
        geom = f"{win.width}x{win.height} @ ({win.x},{win.y})" if win else "960x600"

        draw.rounded_rectangle([24, 64, cw - 24, ch - 24], radius=12, fill=(14, 18, 30), outline=(0, 229, 255), width=2)
        draw.text((48, 86), f"{app.upper()}  //  FLOATING SPATIAL PANEL", fill=(0, 229, 255), font=self._font_sm)
        draw.text((48, 118), title[:54], fill=(244, 240, 226), font=self._font_lg)
        draw.text((48, 158), f"Window ID: {window_id}   |   Geometry: {geom}", fill=(166, 184, 212), font=self._font_sm)

        # Live content preview inside floating satellite
        draw.rounded_rectangle([48, 196, cw - 48, ch - 60], radius=8, fill=(9, 12, 20), outline=(44, 58, 86))
        preview_lines = [
            f"Stream Target: win:{window_id}",
            f"Host Load: {metrics['load_1m']:.2f}  |  RAM: {metrics['mem_used_gb']}G / {metrics['mem_total_gb']}G",
            f"Remote Events Processed: {tel.event_count}",
            f"Last Remote Action: {tel.last_action}",
            f"Recent Input: {tel.recent_text[-48:] or '(interactive panel ready)'}",
            "Point Quest controller or mouse directly at this floating panel to click & scroll.",
        ]
        py = 222
        for line in preview_lines:
            draw.text((70, py), line, fill=(214, 226, 246), font=self._font_md)
            py += 44

        # Subtle live pulse indicator
        pulse_x = 70 + int(((math.sin(now * 3.0) + 1) / 2) * (cw - 240))
        draw.rounded_rectangle([70, ch - 94, cw - 70, ch - 82], radius=6, fill=(22, 30, 46))
        draw.rounded_rectangle([pulse_x, ch - 94, pulse_x + 96, ch - 82], radius=6, fill=(212, 175, 55))
