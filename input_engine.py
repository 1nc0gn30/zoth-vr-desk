"""Sanitized native Linux Wayland/X11 remote input engine.

Primary backend: kernel uinput via python-evdev (sub-millisecond absolute pointer,
scroll wheel, and full keyboard — works natively on KDE Plasma 6 Wayland, GNOME,
wlroots, and X11 with zero subprocess latency or xdotool hangs).
Fallback backend: xdotool (without --sync) for X11-only hosts.
"""

from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Deque, Dict, List, Optional, Tuple

from window_manager import WindowManager

try:
    from evdev import AbsInfo, UInput, ecodes as e  # type: ignore

    HAS_EVDEV = True
except Exception:
    HAS_EVDEV = False
    AbsInfo = None  # type: ignore
    UInput = None  # type: ignore
    e = None  # type: ignore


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
}

BUTTON_MAP = {
    "left": "1",
    "middle": "2",
    "right": "3",
}


def _build_evdev_key_maps() -> Tuple[Dict[str, int], Dict[str, Tuple[int, bool]]]:
    if not HAS_EVDEV or e is None:
        return {}, {}

    keysym_to_code: Dict[str, int] = {
        "ctrl": e.KEY_LEFTCTRL,
        "alt": e.KEY_LEFTALT,
        "shift": e.KEY_LEFTSHIFT,
        "super": e.KEY_LEFTMETA,
        "Return": e.KEY_ENTER,
        "BackSpace": e.KEY_BACKSPACE,
        "Tab": e.KEY_TAB,
        "ISO_Left_Tab": e.KEY_TAB,
        "Escape": e.KEY_ESC,
        "space": e.KEY_SPACE,
        "Delete": e.KEY_DELETE,
        "Insert": e.KEY_INSERT,
        "Up": e.KEY_UP,
        "Down": e.KEY_DOWN,
        "Left": e.KEY_LEFT,
        "Right": e.KEY_RIGHT,
        "Home": e.KEY_HOME,
        "End": e.KEY_END,
        "Page_Up": e.KEY_PAGEUP,
        "Page_Down": e.KEY_PAGEDOWN,
        "Super_L": e.KEY_LEFTMETA,
        "Super_R": e.KEY_RIGHTMETA,
        "Menu": e.KEY_COMPOSE,
        "Print": e.KEY_SYSRQ,
        "Pause": e.KEY_PAUSE,
        "Caps_Lock": e.KEY_CAPSLOCK,
        "F1": e.KEY_F1,
        "F2": e.KEY_F2,
        "F3": e.KEY_F3,
        "F4": e.KEY_F4,
        "F5": e.KEY_F5,
        "F6": e.KEY_F6,
        "F7": e.KEY_F7,
        "F8": e.KEY_F8,
        "F9": e.KEY_F9,
        "F10": e.KEY_F10,
        "F11": e.KEY_F11,
        "F12": e.KEY_F12,
        "plus": e.KEY_EQUAL,
        "minus": e.KEY_MINUS,
        "equal": e.KEY_EQUAL,
        "slash": e.KEY_SLASH,
        "backslash": e.KEY_BACKSLASH,
        "bracketleft": e.KEY_LEFTBRACE,
        "bracketright": e.KEY_RIGHTBRACE,
        "grave": e.KEY_GRAVE,
        "comma": e.KEY_COMMA,
        "period": e.KEY_DOT,
        "semicolon": e.KEY_SEMICOLON,
        "apostrophe": e.KEY_APOSTROPHE,
    }
    for ch in "abcdefghijklmnopqrstuvwxyz":
        code = getattr(e, f"KEY_{ch.upper()}")
        keysym_to_code[ch] = code
        keysym_to_code[ch.upper()] = code
    for d in "0123456789":
        keysym_to_code[d] = getattr(e, f"KEY_{d}")

    char_to_key: Dict[str, Tuple[int, bool]] = {
        " ": (e.KEY_SPACE, False),
        "\n": (e.KEY_ENTER, False),
        "\t": (e.KEY_TAB, False),
        "-": (e.KEY_MINUS, False),
        "_": (e.KEY_MINUS, True),
        "=": (e.KEY_EQUAL, False),
        "+": (e.KEY_EQUAL, True),
        "[": (e.KEY_LEFTBRACE, False),
        "{": (e.KEY_LEFTBRACE, True),
        "]": (e.KEY_RIGHTBRACE, False),
        "}": (e.KEY_RIGHTBRACE, True),
        "\\": (e.KEY_BACKSLASH, False),
        "|": (e.KEY_BACKSLASH, True),
        ";": (e.KEY_SEMICOLON, False),
        ":": (e.KEY_SEMICOLON, True),
        "'": (e.KEY_APOSTROPHE, False),
        '"': (e.KEY_APOSTROPHE, True),
        "`": (e.KEY_GRAVE, False),
        "~": (e.KEY_GRAVE, True),
        ",": (e.KEY_COMMA, False),
        "<": (e.KEY_COMMA, True),
        ".": (e.KEY_DOT, False),
        ">": (e.KEY_DOT, True),
        "/": (e.KEY_SLASH, False),
        "?": (e.KEY_SLASH, True),
        "!": (e.KEY_1, True),
        "@": (e.KEY_2, True),
        "#": (e.KEY_3, True),
        "$": (e.KEY_4, True),
        "%": (e.KEY_5, True),
        "^": (e.KEY_6, True),
        "&": (e.KEY_7, True),
        "*": (e.KEY_8, True),
        "(": (e.KEY_9, True),
        ")": (e.KEY_0, True),
    }
    for ch in "abcdefghijklmnopqrstuvwxyz":
        code = getattr(e, f"KEY_{ch.upper()}")
        char_to_key[ch] = (code, False)
        char_to_key[ch.upper()] = (code, True)
    for d in "0123456789":
        char_to_key[d] = (getattr(e, f"KEY_{d}"), False)

    return keysym_to_code, char_to_key


KEYSYM_TO_EVDEV, CHAR_TO_EVDEV = _build_evdev_key_maps()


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


class UInputDeviceBridge:
    """Zero-latency kernel uinput virtual pointer + keyboard for KDE/Wayland & X11."""

    ABS_MAX = 32767

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.pointer: Any = None
        self.keyboard: Any = None
        self.ready = False

        if not HAS_EVDEV or e is None or not os.access("/dev/uinput", os.R_OK | os.W_OK):
            return

        try:
            ptr_cap = {
                e.EV_KEY: [e.BTN_LEFT, e.BTN_RIGHT, e.BTN_MIDDLE],
                e.EV_ABS: [
                    (e.ABS_X, AbsInfo(value=16384, min=0, max=self.ABS_MAX, fuzz=0, flat=0, resolution=0)),
                    (e.ABS_Y, AbsInfo(value=16384, min=0, max=self.ABS_MAX, fuzz=0, flat=0, resolution=0)),
                ],
                e.EV_REL: [e.REL_WHEEL, e.REL_HWHEEL],
            }
            self.pointer = UInput(
                ptr_cap,
                name="Zoth Spatial Desk Pointer",
                input_props=[e.INPUT_PROP_DIRECT],
            )
            all_keys = sorted(set(KEYSYM_TO_EVDEV.values()) | {k for k, _ in CHAR_TO_EVDEV.values()})
            self.keyboard = UInput({e.EV_KEY: all_keys}, name="Zoth Spatial Desk Keyboard")
            self.ready = True
        except Exception:
            self.close()

    def close(self) -> None:
        with self._lock:
            for dev in (self.pointer, self.keyboard):
                if dev is not None:
                    try:
                        dev.close()
                    except Exception:
                        pass
            self.pointer = None
            self.keyboard = None
            self.ready = False

    def move_abs(self, u: float, v: float) -> bool:
        if not self.ready or self.pointer is None or e is None:
            return False
        ax = max(0, min(self.ABS_MAX, int(round(u * self.ABS_MAX))))
        ay = max(0, min(self.ABS_MAX, int(round(v * self.ABS_MAX))))
        with self._lock:
            self.pointer.write(e.EV_ABS, e.ABS_X, ax)
            self.pointer.write(e.EV_ABS, e.ABS_Y, ay)
            self.pointer.syn()
        return True

    def button_event(self, button: str, down: bool) -> bool:
        if not self.ready or self.pointer is None or e is None:
            return False
        btn_code = {"left": e.BTN_LEFT, "right": e.BTN_RIGHT, "middle": e.BTN_MIDDLE}.get(button, e.BTN_LEFT)
        with self._lock:
            self.pointer.write(e.EV_KEY, btn_code, 1 if down else 0)
            self.pointer.syn()
        return True

    def click(self, button: str, double: bool = False) -> bool:
        if not self.ready:
            return False
        reps = 2 if double else 1
        for i in range(reps):
            self.button_event(button, True)
            time.sleep(0.018)
            self.button_event(button, False)
            if i == 0 and reps == 2:
                time.sleep(0.045)
        return True

    def scroll(self, dx: int, dy: int) -> bool:
        if not self.ready or self.pointer is None or e is None:
            return False
        with self._lock:
            if dy != 0:
                # Positive dy from browser wheel means scroll down -> negative REL_WHEEL on Linux
                self.pointer.write(e.EV_REL, e.REL_WHEEL, -dy)
            if dx != 0:
                self.pointer.write(e.EV_REL, e.REL_HWHEEL, dx)
            self.pointer.syn()
        return True

    def press_combo(self, combo: str) -> bool:
        if not self.ready or self.keyboard is None or e is None:
            return False
        parts = combo.split("+")
        codes: List[int] = []
        shift_needed = False
        for idx, part in enumerate(parts):
            is_last = idx == len(parts) - 1
            if not is_last:
                code = KEYSYM_TO_EVDEV.get(part.lower())
            else:
                if part == "plus":
                    shift_needed = True
                if part == "ISO_Left_Tab":
                    shift_needed = True
                if len(part) == 1 and part.isupper():
                    shift_needed = True
                code = KEYSYM_TO_EVDEV.get(part) or KEYSYM_TO_EVDEV.get(part.lower())
            if code is None:
                return False
            codes.append(code)

        if shift_needed and e.KEY_LEFTSHIFT not in codes:
            codes.insert(0, e.KEY_LEFTSHIFT)

        with self._lock:
            for c in codes:
                self.keyboard.write(e.EV_KEY, c, 1)
            self.keyboard.syn()
            time.sleep(0.015)
            for c in reversed(codes):
                self.keyboard.write(e.EV_KEY, c, 0)
            self.keyboard.syn()
        return True

    def type_text(self, text: str) -> bool:
        if not self.ready or self.keyboard is None or e is None:
            return False
        with self._lock:
            for ch in text:
                spec = CHAR_TO_EVDEV.get(ch)
                if not spec:
                    continue
                code, need_shift = spec
                if need_shift:
                    self.keyboard.write(e.EV_KEY, e.KEY_LEFTSHIFT, 1)
                self.keyboard.write(e.EV_KEY, code, 1)
                self.keyboard.syn()
                self.keyboard.write(e.EV_KEY, code, 0)
                if need_shift:
                    self.keyboard.write(e.EV_KEY, e.KEY_LEFTSHIFT, 0)
                self.keyboard.syn()
                time.sleep(0.004)
        return True


class InputEngine:
    """Translates WebXR / remote UV coordinates and keyboard events into host input."""

    def __init__(self, window_manager: WindowManager, dry_run: bool = False) -> None:
        self.wm = window_manager
        self.dry_run = dry_run
        self.telemetry = InputTelemetry()
        self._uinput: Optional[UInputDeviceBridge] = None
        if not dry_run:
            bridge = UInputDeviceBridge()
            if bridge.ready:
                self._uinput = bridge

    @property
    def backend_name(self) -> str:
        if self.dry_run:
            return "dry-run"
        if self._uinput and self._uinput.ready:
            return "uinput-wayland"
        if shutil.which("xdotool") and os.environ.get("DISPLAY"):
            return "xdotool"
        return "telemetry-only"

    def close(self) -> None:
        if self._uinput:
            self._uinput.close()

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

    def _resolve_desktop_uv(self, u: float, v: float, target: str) -> Tuple[float, float, int, int]:
        u_f = float(u)
        v_f = float(v)
        if not (math.isfinite(u_f) and math.isfinite(v_f)):
            raise ValueError("Coordinates u and v must be finite numbers")
        u_c = max(0.0, min(1.0, u_f))
        v_c = max(0.0, min(1.0, v_f))
        displays = self.wm.list_displays()
        disp = displays[0]
        if target and target.startswith("win:"):
            wid = target[4:]
            win = self.wm.get_window(wid)
            if win:
                rx, ry, rw, rh = win.x, win.y, max(1, win.width), max(1, win.height)
            else:
                rx, ry, rw, rh = disp.x, disp.y, max(1, disp.width), max(1, disp.height)
        else:
            rx, ry, rw, rh = disp.x, disp.y, max(1, disp.width), max(1, disp.height)
        px = int(round(rx + u_c * (rw - 1)))
        py = int(round(ry + v_c * (rh - 1)))
        dw = max(1, disp.width - 1)
        dh = max(1, disp.height - 1)
        abs_u = max(0.0, min(1.0, (px - disp.x) / dw))
        abs_v = max(0.0, min(1.0, (py - disp.y) / dh))
        return abs_u, abs_v, px, py

    def map_uv_to_pixels(self, u: float, v: float, target: str = "desktop") -> Tuple[int, int]:
        _, _, px, py = self._resolve_desktop_uv(u, v, target)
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
        cleaned = "".join(ch for ch in text if ch == "\n" or ch == "\t" or (ord(ch) >= 32 and ord(ch) != 127))
        return cleaned[:512]

    def _run_xdotool(self, args: List[str]) -> Dict[str, Any]:
        cmd = ["xdotool"] + args
        if self.dry_run:
            return {"executed": False, "dry_run": True, "backend": "dry-run", "cmd": cmd}
        if not shutil.which("xdotool"):
            return {"executed": False, "dry_run": False, "backend": "none", "error": "xdotool not installed"}
        if not os.environ.get("DISPLAY"):
            return {"executed": False, "dry_run": False, "backend": "none", "error": "DISPLAY unavailable"}
        try:
            proc = subprocess.run(
                cmd,
                env=self._x_env(),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                timeout=1.2,
                check=False,
            )
            return {
                "executed": proc.returncode == 0,
                "dry_run": False,
                "backend": "xdotool",
                "error": proc.stderr.strip() if proc.returncode != 0 else None,
            }
        except subprocess.TimeoutExpired:
            return {"executed": False, "dry_run": False, "backend": "xdotool", "error": "xdotool timeout"}

    def handle_event(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        event_type = str(payload.get("type", "")).strip().lower()
        target = str(payload.get("target", "desktop"))
        now = time.time()
        self.telemetry.event_count += 1

        if event_type == "move":
            u = float(payload.get("u", 0.5))
            v = float(payload.get("v", 0.5))
            abs_u, abs_v, px, py = self._resolve_desktop_uv(u, v, target)
            self.telemetry.cursor_u = max(0.0, min(1.0, u))
            self.telemetry.cursor_v = max(0.0, min(1.0, v))
            self.telemetry.cursor_px = px
            self.telemetry.cursor_py = py
            self.telemetry.last_action = f"move({px},{py})"
            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                ok = self._uinput.move_abs(abs_u, abs_v)
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
                res = self._run_xdotool(["mousemove", str(px), str(py)])
            return {"ok": True, "type": "move", "px": px, "py": py, "ts": now, **res}

        if event_type == "click":
            button = str(payload.get("button", "left")).lower()
            is_double = button == "double" or bool(payload.get("double", False))
            btn_name = "left" if is_double else button
            btn_code = BUTTON_MAP.get(btn_name)
            if not btn_code:
                raise ValueError(f"Invalid mouse button: {button}")

            moved = False
            abs_u, abs_v = self.telemetry.cursor_u, self.telemetry.cursor_v
            if "u" in payload and "v" in payload:
                u, v = float(payload["u"]), float(payload["v"])
                abs_u, abs_v, px, py = self._resolve_desktop_uv(u, v, target)
                self.telemetry.cursor_u = max(0.0, min(1.0, u))
                self.telemetry.cursor_v = max(0.0, min(1.0, v))
                self.telemetry.cursor_px = px
                self.telemetry.cursor_py = py
                moved = True

            self.telemetry.last_click_ts = now
            self.telemetry.last_click_button = "double" if is_double else btn_name
            self.telemetry.last_action = f"click({self.telemetry.last_click_button})"

            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                if moved:
                    self._uinput.move_abs(abs_u, abs_v)
                    time.sleep(0.008)
                ok = self._uinput.click(btn_name, double=is_double)
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
                args: List[str] = []
                if moved:
                    args.extend(["mousemove", str(self.telemetry.cursor_px), str(self.telemetry.cursor_py)])
                if is_double:
                    args.extend(["click", "--repeat", "2", "--delay", "55", "1"])
                else:
                    args.extend(["click", btn_code])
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
            moved = False
            abs_u, abs_v = self.telemetry.cursor_u, self.telemetry.cursor_v
            if "u" in payload and "v" in payload:
                u, v = float(payload["u"]), float(payload["v"])
                abs_u, abs_v, px, py = self._resolve_desktop_uv(u, v, target)
                self.telemetry.cursor_u = max(0.0, min(1.0, u))
                self.telemetry.cursor_v = max(0.0, min(1.0, v))
                self.telemetry.cursor_px = px
                self.telemetry.cursor_py = py
                moved = True

            self.telemetry.mouse_down = event_type == "mousedown"
            if event_type == "mousedown":
                self.telemetry.last_click_ts = now
                self.telemetry.last_click_button = button
            self.telemetry.last_action = f"{event_type}({button})"

            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                if moved:
                    self._uinput.move_abs(abs_u, abs_v)
                    time.sleep(0.005)
                ok = self._uinput.button_event(button, down=(event_type == "mousedown"))
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
                args = []
                if moved:
                    args.extend(["mousemove", str(self.telemetry.cursor_px), str(self.telemetry.cursor_py)])
                args.extend([event_type, btn_code])
                res = self._run_xdotool(args)
            return {"ok": True, "type": event_type, "button": button, "ts": now, **res}

        if event_type == "scroll":
            dx = float(payload.get("dx", 0.0))
            dy = float(payload.get("dy", 0.0))
            if not (math.isfinite(dx) and math.isfinite(dy)):
                raise ValueError("Scroll deltas dx and dy must be finite numbers")
            steps_y = max(-10, min(10, int(round(dy))))
            steps_x = max(-10, min(10, int(round(dx))))
            self.telemetry.last_action = f"scroll({steps_x},{steps_y})"
            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                ok = self._uinput.scroll(steps_x, steps_y)
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
                args = []
                if steps_y != 0:
                    btn = "5" if steps_y > 0 else "4"
                    args.extend(["click", "--repeat", str(abs(steps_y)), btn])
                if steps_x != 0:
                    btn = "7" if steps_x > 0 else "6"
                    args.extend(["click", "--repeat", str(abs(steps_x)), btn])
                res = self._run_xdotool(args) if args else {"executed": True, "dry_run": False}
            return {"ok": True, "type": "scroll", "dx": steps_x, "dy": steps_y, "ts": now, **res}

        if event_type == "type":
            text = self.sanitize_text(str(payload.get("text", "")))
            if not text:
                return {"ok": True, "type": "type", "length": 0, "ts": now, "dry_run": self.dry_run}
            self.telemetry.recent_text = (self.telemetry.recent_text + text)[-96:]
            self.telemetry.last_action = f"type({len(text)} chars)"
            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                ok = self._uinput.type_text(text)
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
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
            if self.dry_run:
                res = {"executed": False, "dry_run": True, "backend": "dry-run"}
            elif self._uinput and self._uinput.ready:
                ok = self._uinput.press_combo(combo)
                res = {"executed": ok, "dry_run": False, "backend": "uinput-wayland"}
            else:
                res = self._run_xdotool(["key", "--clearmodifiers", combo])
            return {"ok": True, "type": "key", "key": combo, "ts": now, **res}

        if event_type == "ping":
            return {"ok": True, "type": "pong", "client_ts": payload.get("client_ts"), "ts": now}

        raise ValueError(f"Unknown input event type: {event_type}")
