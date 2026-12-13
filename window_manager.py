"""Host display, open window, window action, and clipboard manager."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import asdict, dataclass
from typing import Any, Dict, List, Optional, Tuple


@dataclass
class DisplayInfo:
    id: str
    name: str
    width: int
    height: int
    x: int
    y: int
    primary: bool = True
    simulated: bool = False


@dataclass
class WindowInfo:
    id: str
    title: str
    app: str
    desktop: int
    x: int
    y: int
    width: int
    height: int
    active: bool = False
    minimized: bool = False
    maximized: bool = False
    simulated: bool = False


SIMULATED_WINDOWS: List[WindowInfo] = [
    WindowInfo(
        id="sim-term",
        title="zoth@workstation: ~/NullAITech — Zsh",
        app="Terminal",
        desktop=0,
        x=60,
        y=72,
        width=920,
        height=560,
        active=True,
        simulated=True,
    ),
    WindowInfo(
        id="sim-code",
        title="vr_desk.js — Zoth Spatial Desk — Code",
        app="Code Editor",
        desktop=0,
        x=240,
        y=110,
        width=1180,
        height=720,
        active=False,
        simulated=True,
    ),
    WindowInfo(
        id="sim-browser",
        title="NullAI Platform & Telemetry Console — Chromium",
        app="Browser",
        desktop=0,
        x=180,
        y=96,
        width=1260,
        height=760,
        active=False,
        simulated=True,
    ),
    WindowInfo(
        id="sim-monitor",
        title="System Monitor — CPU / GPU / Tailscale Mesh",
        app="Monitor",
        desktop=0,
        x=880,
        y=140,
        width=820,
        height=540,
        active=False,
        simulated=True,
    ),
]


class WindowManager:
    """Enumerates displays/windows and executes window actions + clipboard sync."""

    VALID_ACTIONS = {"focus", "maximize", "minimize", "close", "snap-left", "snap-right"}

    def __init__(self, display: Optional[str] = None, dry_run: bool = False) -> None:
        self.display = display or os.environ.get("DISPLAY") or ":0"
        self.dry_run = dry_run
        self._sim_windows: List[WindowInfo] = [WindowInfo(**asdict(w)) for w in SIMULATED_WINDOWS]
        self._sim_clipboard: str = "https://nullai.tech — Zoth Spatial Desk wireless clipboard ready"
        self._cache_lock = threading.Lock()
        self._displays_cache: Optional[Tuple[float, List[DisplayInfo]]] = None
        self._live_x11_cache: Optional[Tuple[float, bool]] = None
        self._cache_ttl = 5.0

    def _x_env(self) -> Dict[str, str]:
        env = os.environ.copy()
        env["DISPLAY"] = self.display
        return env

    def has_live_x11(self, force_refresh: bool = False) -> bool:
        now = time.monotonic()
        with self._cache_lock:
            if not force_refresh and self._live_x11_cache is not None and (now - self._live_x11_cache[0]) < self._cache_ttl:
                return self._live_x11_cache[1]

        live = False
        if not (not os.environ.get("DISPLAY") and self.dry_run) and shutil.which("xrandr"):
            try:
                proc = subprocess.run(
                    ["xrandr", "--query"],
                    env=self._x_env(),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    timeout=1.5,
                    check=False,
                )
                live = proc.returncode == 0
            except Exception:
                live = False

        with self._cache_lock:
            self._live_x11_cache = (now, live)
        return live

    def list_displays(self, force_refresh: bool = False) -> List[DisplayInfo]:
        now = time.monotonic()
        with self._cache_lock:
            if not force_refresh and self._displays_cache is not None and (now - self._displays_cache[0]) < self._cache_ttl:
                return [DisplayInfo(**asdict(d)) for d in self._displays_cache[1]]

        result: Optional[List[DisplayInfo]] = None
        if shutil.which("xrandr") and not (self.dry_run and not os.environ.get("DISPLAY")):
            try:
                proc = subprocess.run(
                    ["xrandr", "--query"],
                    env=self._x_env(),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=2.0,
                    check=False,
                )
                if proc.returncode == 0:
                    displays = self._parse_xrandr(proc.stdout)
                    if displays:
                        result = displays
            except Exception:
                pass

        if result is None:
            result = [
                DisplayInfo(
                    id="disp-0",
                    name="Zoth-Virtual-Primary",
                    width=1920,
                    height=1080,
                    x=0,
                    y=0,
                    primary=True,
                    simulated=True,
                )
            ]

        with self._cache_lock:
            self._displays_cache = (now, result)
        return [DisplayInfo(**asdict(d)) for d in result]

    @staticmethod
    def _parse_xrandr(output: str) -> List[DisplayInfo]:
        displays: List[DisplayInfo] = []
        pattern = re.compile(
            r"^([A-Za-z0-9\-_]+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)"
        )
        for idx, line in enumerate(output.splitlines()):
            m = pattern.match(line.strip())
            if not m:
                continue
            name, prim, w, h, x, y = m.groups()
            displays.append(
                DisplayInfo(
                    id=f"disp-{idx}",
                    name=name,
                    width=int(w),
                    height=int(h),
                    x=int(x),
                    y=int(y),
                    primary=bool(prim) or idx == 0,
                    simulated=False,
                )
            )
        return displays

    def list_windows(self) -> List[WindowInfo]:
        if shutil.which("wmctrl") and not (self.dry_run and not os.environ.get("DISPLAY")):
            try:
                proc = subprocess.run(
                    ["wmctrl", "-lGp"],
                    env=self._x_env(),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=2.0,
                    check=False,
                )
                if proc.returncode == 0:
                    active_id = self._get_active_window_hex()
                    windows = self._parse_wmctrl(proc.stdout, active_id)
                    if windows:
                        return windows
            except Exception:
                pass
        return [WindowInfo(**asdict(w)) for w in self._sim_windows]

    def _get_active_window_hex(self) -> Optional[str]:
        if not shutil.which("xdotool"):
            return None
        try:
            out = subprocess.check_output(
                ["xdotool", "getactivewindow"],
                env=self._x_env(),
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=1.0,
            ).strip()
            return hex(int(out))
        except Exception:
            return None

    @staticmethod
    def _parse_wmctrl(output: str, active_hex: Optional[str]) -> List[WindowInfo]:
        windows: List[WindowInfo] = []
        for line in output.splitlines():
            parts = line.split(None, 8)
            if len(parts) < 9:
                continue
            wid, desk, _pid, x, y, w, h, _host, title = parts
            try:
                desk_i = int(desk)
                xi, yi, wi, hi = int(x), int(y), int(w), int(h)
            except ValueError:
                continue
            if desk_i < 0 or wi < 40 or hi < 30:
                continue
            norm_active = False
            if active_hex:
                try:
                    norm_active = int(wid, 16) == int(active_hex, 16)
                except ValueError:
                    pass
            app = title.split("—")[-1].split("-")[-1].strip() or "Window"
            windows.append(
                WindowInfo(
                    id=wid,
                    title=title.strip() or f"Window {wid}",
                    app=app[:28],
                    desktop=desk_i,
                    x=max(0, xi),
                    y=max(0, yi),
                    width=wi,
                    height=hi,
                    active=norm_active,
                    simulated=False,
                )
            )
        return windows

    def get_window(self, window_id: str) -> Optional[WindowInfo]:
        for w in self.list_windows():
            if w.id == window_id:
                return w
        return None

    def perform_window_action(self, window_id: str, action: str) -> Dict[str, Any]:
        if action not in self.VALID_ACTIONS:
            raise ValueError(f"Unsupported window action: {action}")
        if not re.fullmatch(r"[A-Za-z0-9_\-:]+", window_id):
            raise ValueError("Invalid window_id format")

        displays = self.list_displays()
        primary = displays[0]

        # Simulated or dry-run handling
        sim_target = next((w for w in self._sim_windows if w.id == window_id), None)
        if self.dry_run or sim_target is not None or window_id.startswith("sim-"):
            if sim_target is not None:
                if action == "focus":
                    for w in self._sim_windows:
                        w.active = w.id == window_id
                    sim_target.minimized = False
                elif action == "maximize":
                    sim_target.x, sim_target.y = 0, 32
                    sim_target.width, sim_target.height = primary.width, primary.height - 32
                    sim_target.maximized = True
                    sim_target.minimized = False
                elif action == "minimize":
                    sim_target.minimized = True
                    sim_target.active = False
                elif action == "snap-left":
                    sim_target.x, sim_target.y = 0, 32
                    sim_target.width, sim_target.height = primary.width // 2, primary.height - 32
                    sim_target.maximized = False
                elif action == "snap-right":
                    sim_target.x, sim_target.y = primary.width // 2, 32
                    sim_target.width, sim_target.height = primary.width // 2, primary.height - 32
                    sim_target.maximized = False
                elif action == "close":
                    self._sim_windows = [w for w in self._sim_windows if w.id != window_id]
            return {
                "ok": True,
                "window_id": window_id,
                "action": action,
                "dry_run": self.dry_run,
                "simulated": sim_target is not None,
            }

        # Live X11 window management via wmctrl / xdotool
        env = self._x_env()
        half_w = primary.width // 2
        if action == "focus":
            cmd = ["wmctrl", "-i", "-a", window_id]
        elif action == "maximize":
            cmd = ["wmctrl", "-i", "-r", window_id, "-b", "add,maximized_vert,maximized_horz"]
        elif action == "minimize":
            cmd = ["xdotool", "windowminimize", window_id]
        elif action == "close":
            cmd = ["wmctrl", "-i", "-c", window_id]
        elif action == "snap-left":
            subprocess.run(
                ["wmctrl", "-i", "-r", window_id, "-b", "remove,maximized_vert,maximized_horz"],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2.0,
                check=False,
            )
            cmd = ["wmctrl", "-i", "-r", window_id, "-e", f"0,{primary.x},{primary.y},{half_w},{primary.height}"]
        elif action == "snap-right":
            subprocess.run(
                ["wmctrl", "-i", "-r", window_id, "-b", "remove,maximized_vert,maximized_horz"],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2.0,
                check=False,
            )
            cmd = ["wmctrl", "-i", "-r", window_id, "-e", f"0,{primary.x + half_w},{primary.y},{half_w},{primary.height}"]
        else:
            raise ValueError(f"Unsupported action: {action}")

        if not shutil.which(cmd[0]):
            return {
                "ok": False,
                "window_id": window_id,
                "action": action,
                "dry_run": False,
                "simulated": False,
                "error": f"{cmd[0]} is not installed",
            }

        proc = subprocess.run(
            cmd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=3.0,
            check=False,
        )
        return {
            "ok": proc.returncode == 0,
            "window_id": window_id,
            "action": action,
            "dry_run": False,
            "simulated": False,
            "error": proc.stderr.strip() if proc.returncode != 0 else None,
        }

    def get_clipboard(self) -> Dict[str, Any]:
        if self.dry_run:
            return {"text": self._sim_clipboard, "source": "dry_run"}

        if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-paste"):
            try:
                out = subprocess.check_output(
                    ["wl-paste", "--no-newline"],
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=1.5,
                )
                return {"text": out[:16384], "source": "wl-paste"}
            except Exception:
                pass

        if shutil.which("xclip") and os.environ.get("DISPLAY"):
            try:
                out = subprocess.check_output(
                    ["xclip", "-o", "-selection", "clipboard"],
                    env=self._x_env(),
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=1.5,
                )
                return {"text": out[:16384], "source": "xclip"}
            except Exception:
                pass

        return {"text": self._sim_clipboard, "source": "memory"}

    def set_clipboard(self, text: str) -> Dict[str, Any]:
        cleaned = text[:16384]
        self._sim_clipboard = cleaned
        if self.dry_run:
            return {"ok": True, "length": len(cleaned), "target": "dry_run"}

        if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
            try:
                proc = subprocess.run(
                    ["wl-copy"],
                    input=cleaned,
                    text=True,
                    stderr=subprocess.DEVNULL,
                    timeout=1.5,
                    check=False,
                )
                if proc.returncode == 0:
                    return {"ok": True, "length": len(cleaned), "target": "wl-copy"}
            except Exception:
                pass

        if shutil.which("xclip") and os.environ.get("DISPLAY"):
            try:
                proc = subprocess.run(
                    ["xclip", "-selection", "clipboard"],
                    input=cleaned,
                    text=True,
                    env=self._x_env(),
                    stderr=subprocess.DEVNULL,
                    timeout=1.5,
                    check=False,
                )
                if proc.returncode == 0:
                    return {"ok": True, "length": len(cleaned), "target": "xclip"}
            except Exception:
                pass

        return {"ok": True, "length": len(cleaned), "target": "memory"}
