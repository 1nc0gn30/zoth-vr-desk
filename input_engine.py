"""Sanitized remote input engine (mouse, drag, scroll, UTF-8 typing, safe shortcuts)."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Deque, Dict, List, Optional, Tuple

from window_manager import WindowManager


ALLOWED_MODIFIERS = {"ctrl", "alt", "shift", "super"}

ALLOWED_KEYSYMS = {
    # Navigation & control
    "Return", "BackSpace", "Tab", "ISO_Left_Tab", "Escape", "space", "Delete", "Insert",
    "Up", "Down", "Left", "Right", "Home", "End", "Page_Up", "Page_Down",
    "Super_L", "Super_R", "Menu", "Print", "Pause", "Caps_Lock",
    # Function keys
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
    # Punctuation keysyms commonly used in combos
    "plus", "minus", "equal", "slash", "backslash", "bracketleft", "bracketright",
    "grave", "comma", "period", "semicolon", "apostrophe",
    # Single alphanumeric characters (a-z, A-Z, 0-9) handled via regex
}

BUTTON_MAP = {
    "left": "1",
    "middle": "2",
    "right": "3",
}


@dataclass
class InputTelemetry:
    cursor_u: float = 0.5
    cursor_v: float = 0.5
    cursor_px: int = 960
    cursor_py: int = 540
    mouse_down: bool = False
    last_click_ts: float = 0.0
    last_click_button: str = "left"
    last_action: str = "idle"
    recent_text: str = ""
    recent_keys: Deque[str] = field(default_factory=lambda: deque(maxlen=8))
    event_count: int = 0


class InputEngine:
    """Translates WebXR / remote UV coordinates and keyboard events into host xdotool calls."""

    def __init__(self, window_manager: WindowManager, dry_run: bool = False) -> None:
        self.wm = window_manager
        self.dry_run = dry_run
        self.telemetry = InputTelemetry()

    def _x_env(self) -> Dict[str, str]:
        env = os.environ.copy()
        env["DISPLAY"] = self.wm.display
        return env

    def _resolve_target_rect(self, target: str) -> Tuple[int, int, int, int]:
        if target and target.startswith("win:"):
            wid = target[4:]
            win = self.wm.get_window(wid)
            if win:
                return win.x, win.y, max(1, win.width), max(1, win.height)
        displays = self.wm.list_displays()
        disp = displays[0]
        return disp.x, disp.y, max(1, disp.width), max(1, disp.height)

    def map_uv_to_pixels(self, u: float, v: float, target: str = "desktop") -> Tuple[int, int]:
        u_clamped = max(0.0, min(1.0, float(u)))
        v_clamped = max(0.0, min(1.0, float(v)))
        rx, ry, rw, rh = self._resolve_target_rect(target)
        px = int(round(rx + u_clamped * (rw - 1)))
        py = int(round(ry + v_clamped * (rh - 1)))
        return px, py

    @classmethod
    def sanitize_key_combo(cls, combo: str) -> str:
        """Validate a key or modifier+key combo strictly against an allowlist."""
        if not isinstance(combo, str):
            raise ValueError("Key combo must be a string")
        raw = combo.strip()
        if not raw or len(raw) > 48:
            raise ValueError("Invalid key combo length")
        if any(c in raw for c in ";|&$`\\\n\r\t '\"<>"):
            raise ValueError("Disallowed character in key combo")

        parts = raw.split("+")
        if len(parts) > 4:
            raise ValueError("Too many modifiers in key combo")

        normalized: List[str] = []
        for idx, part in enumerate(parts):
            is_last = idx == len(parts) - 1
            low = part.lower()
            if not is_last:
                if low not in ALLOWED_MODIFIERS:
                    raise ValueError(f"Unsupported modifier: {part}")
                normalized.append(low)
            else:
                if part in ALLOWED_KEYSYMS:
                    normalized.append(part)
                elif re.fullmatch(r"[A-Za-z0-9]", part):
                    normalized.append(part)
                elif low in {"enter", "return"}:
                    normalized.append("Return")
                elif low in {"esc", "escape"}:
                    normalized.append("Escape")
                elif low in {"backspace", "bs"}:
                    normalized.append("BackSpace")
                elif low in {"tab"}:
                    normalized.append("Tab")
                elif low in {"space", "spacebar"}:
                    normalized.append("space")
                elif low in {"super", "meta", "win"}:
                    normalized.append("Super_L")
                else:
                    raise ValueError(f"Unsupported key: {part}")

        return "+".join(normalized)

    @staticmethod
    def sanitize_text(text: str) -> str:
        if not isinstance(text, str):
            raise ValueError("Text must be a string")
        # Strip null bytes and non-printable control chars except newline/tab
        cleaned = "".join(ch for ch in text if ch == "\n" or ch == "\t" or (ord(ch) >= 32 and ord(ch) != 127))
        return cleaned[:512]

    def _run_xdotool(self, args: List[str]) -> Dict[str, Any]:
        cmd = ["xdotool"] + args
        if self.dry_run:
            return {"executed": False, "dry_run": True, "cmd": cmd}
        if not shutil.which("xdotool"):
            return {"executed": False, "dry_run": False, "error": "xdotool not installed", "cmd": cmd}
        if not os.environ.get("DISPLAY"):
            return {"executed": False, "dry_run": False, "error": "DISPLAY unavailable", "cmd": cmd}
        proc = subprocess.run(
            cmd,
            env=self._x_env(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            timeout=2.0,
            check=False,
        )
        return {
            "executed": proc.returncode == 0,
            "dry_run": False,
            "error": proc.stderr.strip() if proc.returncode != 0 else None,
        }

    def handle_event(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        event_type = str(payload.get("type", "")).strip().lower()
        target = str(payload.get("target", "desktop"))
        now = time.time()
        self.telemetry.event_count += 1

        if event_type == "move":
            u = float(payload.get("u", 0.5))
            v = float(payload.get("v", 0.5))
            px, py = self.map_uv_to_pixels(u, v, target)
            self.telemetry.cursor_u = max(0.0, min(1.0, u))
            self.telemetry.cursor_v = max(0.0, min(1.0, v))
            self.telemetry.cursor_px = px
            self.telemetry.cursor_py = py
            self.telemetry.last_action = f"move({px},{py})"
            res = self._run_xdotool(["mousemove", "--sync", str(px), str(py)])
            return {"ok": True, "type": "move", "px": px, "py": py, "ts": now, **res}

        if event_type == "click":
            button = str(payload.get("button", "left")).lower()
            is_double = button == "double" or bool(payload.get("double", False))
            btn_code = "1" if is_double else BUTTON_MAP.get(button)
            if not btn_code:
                raise ValueError(f"Invalid mouse button: {button}")

            args: List[str] = []
            if "u" in payload and "v" in payload:
                u, v = float(payload["u"]), float(payload["v"])
                px, py = self.map_uv_to_pixels(u, v, target)
                self.telemetry.cursor_u = max(0.0, min(1.0, u))
                self.telemetry.cursor_v = max(0.0, min(1.0, v))
                self.telemetry.cursor_px = px
                self.telemetry.cursor_py = py
                args.extend(["mousemove", "--sync", str(px), str(py)])

            if is_double:
                args.extend(["click", "--repeat", "2", "--delay", "55", "1"])
            else:
                args.extend(["click", btn_code])

            self.telemetry.last_click_ts = now
            self.telemetry.last_click_button = "double" if is_double else button
            self.telemetry.last_action = f"click({self.telemetry.last_click_button})"
            res = self._run_xdotool(args)
            return {
                "ok": True,
                "type": "click",
                "button": self.telemetry.last_click_button,
                "px": self.telemetry.cursor_px,
                "py": self.telemetry.cursor_py,
                "ts": now,
                **res,
            }

        if event_type in ("mousedown", "mouseup"):
            button = str(payload.get("button", "left")).lower()
            btn_code = BUTTON_MAP.get(button)
            if not btn_code:
                raise ValueError(f"Invalid mouse button: {button}")
            args = []
            if "u" in payload and "v" in payload:
                u, v = float(payload["u"]), float(payload["v"])
                px, py = self.map_uv_to_pixels(u, v, target)
                self.telemetry.cursor_u = max(0.0, min(1.0, u))
                self.telemetry.cursor_v = max(0.0, min(1.0, v))
                self.telemetry.cursor_px = px
                self.telemetry.cursor_py = py
                args.extend(["mousemove", "--sync", str(px), str(py)])
            args.extend([event_type, btn_code])
            self.telemetry.mouse_down = event_type == "mousedown"
            if event_type == "mousedown":
                self.telemetry.last_click_ts = now
                self.telemetry.last_click_button = button
            self.telemetry.last_action = f"{event_type}({button})"
            res = self._run_xdotool(args)
            return {"ok": True, "type": event_type, "button": button, "ts": now, **res}

        if event_type == "scroll":
            dx = float(payload.get("dx", 0.0))
            dy = float(payload.get("dy", 0.0))
            steps_y = max(-10, min(10, int(round(dy))))
            steps_x = max(-10, min(10, int(round(dx))))
            args = []
            if steps_y != 0:
                btn = "5" if steps_y > 0 else "4"
                args.extend(["click", "--repeat", str(abs(steps_y)), btn])
            if steps_x != 0:
                btn = "7" if steps_x > 0 else "6"
                args.extend(["click", "--repeat", str(abs(steps_x)), btn])
            self.telemetry.last_action = f"scroll({steps_x},{steps_y})"
            res = self._run_xdotool(args) if args else {"executed": True, "dry_run": self.dry_run}
            return {"ok": True, "type": "scroll", "dx": steps_x, "dy": steps_y, "ts": now, **res}

        if event_type == "type":
            text = self.sanitize_text(str(payload.get("text", "")))
            if not text:
                return {"ok": True, "type": "type", "length": 0, "ts": now, "dry_run": self.dry_run}
            self.telemetry.recent_text = (self.telemetry.recent_text + text)[-96:]
            self.telemetry.last_action = f"type({len(text)} chars)"
            res = self._run_xdotool(["type", "--clearmodifiers", "--delay", "8", "--", text])
            return {"ok": True, "type": "type", "length": len(text), "text": text, "ts": now, **res}

        if event_type == "key":
            combo = self.sanitize_key_combo(str(payload.get("key", "")))
            self.telemetry.recent_keys.append(combo)
            if combo == "BackSpace" and self.telemetry.recent_text:
                self.telemetry.recent_text = self.telemetry.recent_text[:-1]
            elif combo == "Return":
                self.telemetry.recent_text = (self.telemetry.recent_text + " ↵ ")[-96:]
            self.telemetry.last_action = f"key({combo})"
            res = self._run_xdotool(["key", "--clearmodifiers", combo])
            return {"ok": True, "type": "key", "key": combo, "ts": now, **res}

        if event_type == "ping":
            return {"ok": True, "type": "pong", "client_ts": payload.get("client_ts"), "ts": now}

        raise ValueError(f"Unknown input event type: {event_type}")
