"""Official KDE/Wayland XDG Desktop Portal ScreenCast + PipeWire GStreamer live streamer.

Uses org.freedesktop.portal.ScreenCast (persist_mode=2 with saved restore_token) and
gst-launch-1.0 pipewiresrc -> jpegenc -> stdout to stream real 30fps Wayland video
with zero root hacks and zero permission bypasses.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

try:
    from jeepney import DBusAddress, MatchRule, message_bus, new_method_call  # type: ignore
    from jeepney.io.blocking import open_dbus_connection  # type: ignore

    HAS_JEEPNEY = True
except Exception:
    HAS_JEEPNEY = False


PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
REQUEST_IFACE = "org.freedesktop.portal.Request"


class PipeWireScreenCaster:
    """Manages a persistent KDE Wayland PipeWire screen capture pipeline."""

    def __init__(self, token_path: Path) -> None:
        self.token_path = token_path
        self._lock = threading.Lock()
        self._latest_jpeg: Optional[bytes] = None
        self._latest_ts: float = 0.0
        self._frame_count: int = 0
        self._fps: float = 0.0
        self._running = False
        self._starting = False
        self._last_error: str = ""
        self._node_id: Optional[int] = None
        self._gst_proc: Optional[subprocess.Popen[bytes]] = None
        self._dbus_conn: Any = None
        self._pw_fd_obj: Any = None
        self._reader_thread: Optional[threading.Thread] = None

    def has_saved_token(self) -> bool:
        return bool(self._load_restore_token())

    def _load_restore_token(self) -> str:
        try:
            if self.token_path.exists():
                data = json.loads(self.token_path.read_text(encoding="utf-8"))
                return str(data.get("restore_token") or "").strip()
        except Exception:
            pass
        return ""

    def _save_restore_token(self, token: str) -> None:
        if not token:
            return
        try:
            self.token_path.parent.mkdir(parents=True, exist_ok=True)
            self.token_path.write_text(
                json.dumps({"restore_token": token, "updated_at": int(time.time())}, indent=2),
                encoding="utf-8",
            )
            os.chmod(self.token_path, 0o600)
        except Exception:
            pass

    def status(self) -> Dict[str, Any]:
        with self._lock:
            age = round(time.time() - self._latest_ts, 2) if self._latest_ts > 0 else None
            active = self._running and self._latest_jpeg is not None and (age is not None and age < 3.0)
            return {
                "available": HAS_JEEPNEY and bool(shutil.which("gst-launch-1.0")),
                "running": self._running,
                "starting": self._starting,
                "active": active,
                "node_id": self._node_id,
                "fps": round(self._fps, 1),
                "frame_count": self._frame_count,
                "last_frame_age_s": age,
                "has_restore_token": self.has_saved_token(),
                "error": self._last_error,
            }

    def get_latest_jpeg(self) -> Optional[bytes]:
        with self._lock:
            if not self._running or self._latest_jpeg is None:
                return None
            if time.time() - self._latest_ts > 3.0:
                return None
            return self._latest_jpeg

    def start_async(self, interactive: bool = True) -> Dict[str, Any]:
        with self._lock:
            if self._running:
                return {"ok": True, "already_running": True, **self.status()}
            if self._starting:
                return {"ok": True, "starting": True, **self.status()}
            if not HAS_JEEPNEY or not shutil.which("gst-launch-1.0"):
                self._last_error = "jeepney or gst-launch-1.0 unavailable"
                return {"ok": False, "error": self._last_error}
            if not interactive and not self.has_saved_token():
                return {"ok": False, "needs_consent": True, "error": "No saved ScreenCast restore token yet"}
            self._starting = True
            self._last_error = ""

        t = threading.Thread(
            target=self._bootstrap_portal,
            args=(interactive,),
            name="zoth-pipewire-portal",
            daemon=True,
        )
        t.start()
        return {"ok": True, "starting": True, "interactive": interactive}

    def stop(self) -> None:
        with self._lock:
            self._running = False
            self._starting = False
            proc = self._gst_proc
            self._gst_proc = None
            conn = self._dbus_conn
            self._dbus_conn = None
            fd_obj = self._pw_fd_obj
            self._pw_fd_obj = None
        if proc is not None:
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if fd_obj is not None:
            try:
                fd_obj.close()
            except Exception:
                pass
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def _call_portal_request(
        self,
        conn: Any,
        sender_name: str,
        method: str,
        signature: str,
        body: tuple,
        handle_token: str,
        timeout: float = 45.0,
    ) -> Dict[str, Any]:
        req_path = f"/org/freedesktop/portal/desktop/request/{sender_name}/{handle_token}"
        rule = MatchRule(type="signal", interface=REQUEST_IFACE, member="Response", path=req_path)
        conn.send_and_get_reply(message_bus.AddMatch(rule))

        addr = DBusAddress(PORTAL_PATH, bus_name=PORTAL_BUS, interface=SCREENCAST_IFACE)
        conn.send_and_get_reply(new_method_call(addr, method, signature, body))

        deadline = time.time() + timeout
        while time.time() < deadline:
            remaining = max(0.1, deadline - time.time())
            msg = conn.receive(timeout=remaining)
            if msg.header.fields.get(1) == req_path and msg.header.fields.get(3) == "Response":
                code, results = msg.body
                if code != 0:
                    raise RuntimeError(f"Portal {method} declined/cancelled (code={code})")
                return results
        raise TimeoutError(f"Portal {method} timed out after {timeout}s")

    def _bootstrap_portal(self, interactive: bool) -> None:
        conn = None
        try:
            conn = open_dbus_connection("SESSION", enable_fds=True)
            sender_name = conn.unique_name.lstrip(":").replace(".", "_")

            # 1. CreateSession
            tok1 = f"zoth_cs_{secrets.token_hex(4)}"
            sess_tok = f"zoth_sess_{secrets.token_hex(4)}"
            res1 = self._call_portal_request(
                conn,
                sender_name,
                "CreateSession",
                "a{sv}",
                ({"handle_token": ("s", tok1), "session_handle_token": ("s", sess_tok)},),
                tok1,
                timeout=10.0,
            )
            session_handle = res1["session_handle"][1]

            # 2. SelectSources (MONITOR=1, cursor embedded=2, persist_mode=2)
            tok2 = f"zoth_ss_{secrets.token_hex(4)}"
            opts: Dict[str, Any] = {
                "handle_token": ("s", tok2),
                "types": ("u", 1),
                "multiple": ("b", False),
                "cursor_mode": ("u", 2),
                "persist_mode": ("u", 2),
            }
            saved_token = self._load_restore_token()
            if saved_token:
                opts["restore_token"] = ("s", saved_token)
            self._call_portal_request(
                conn,
                sender_name,
                "SelectSources",
                "oa{sv}",
                (session_handle, opts),
                tok2,
                timeout=10.0,
            )

            # 3. Start (may show KDE Share Screen dialog once if no saved token)
            tok3 = f"zoth_st_{secrets.token_hex(4)}"
            res3 = self._call_portal_request(
                conn,
                sender_name,
                "Start",
                "osa{sv}",
                (session_handle, "", {"handle_token": ("s", tok3)}),
                tok3,
                timeout=60.0 if interactive else 8.0,
            )
            if "restore_token" in res3:
                self._save_restore_token(str(res3["restore_token"][1]))

            streams = res3.get("streams", (None, []))[1]
            if not streams:
                raise RuntimeError("No PipeWire stream returned by KDE ScreenCast portal")
            node_id = int(streams[0][0])

            # 4. OpenPipeWireRemote -> returns UNIX FD for gst-launch pipewiresrc
            addr = DBusAddress(PORTAL_PATH, bus_name=PORTAL_BUS, interface=SCREENCAST_IFACE)
            rep4 = conn.send_and_get_reply(
                new_method_call(addr, "OpenPipeWireRemote", "oa{sv}", (session_handle, {}))
            )
            pw_fd_obj = rep4.body[0]
            pw_fd_num = pw_fd_obj.fileno()
            os.set_inheritable(pw_fd_num, True)

            cmd = [
                "gst-launch-1.0",
                "-q",
                "pipewiresrc",
                f"fd={pw_fd_num}",
                f"path={node_id}",
                "do-timestamp=true",
                "keepalive-time=1000",
                "!",
                "videoconvert",
                "!",
                "videoscale",
                "!",
                "video/x-raw,width=1280,height=720,framerate=30/1",
                "!",
                "jpegenc",
                "quality=78",
                "!",
                "fdsink",
                "fd=1",
            ]
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                pass_fds=(pw_fd_num,),
            )

            with self._lock:
                self._dbus_conn = conn
                self._pw_fd_obj = pw_fd_obj
                self._node_id = node_id
                self._gst_proc = proc
                self._running = True
                self._starting = False
                self._last_error = ""

            self._reader_thread = threading.Thread(
                target=self._read_mjpeg_loop,
                args=(proc,),
                name="zoth-pipewire-mjpeg",
                daemon=True,
            )
            self._reader_thread.start()
        except Exception as exc:
            with self._lock:
                self._starting = False
                self._running = False
                self._last_error = str(exc)
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _read_mjpeg_loop(self, proc: subprocess.Popen[bytes]) -> None:
        buf = bytearray()
        fps_frames = 0
        fps_t0 = time.time()
        stdout = proc.stdout
        if stdout is None:
            return
        try:
            while self._running and proc.poll() is None:
                chunk = stdout.read(32768)
                if not chunk:
                    break
                buf.extend(chunk)
                # Extract all complete JPEG frames (SOI 0xFFD8 .. EOI 0xFFD9)
                while True:
                    soi = buf.find(b"\xff\xd8")
                    if soi == -1:
                        buf.clear()
                        break
                    if soi > 0:
                        del buf[:soi]
                    eoi = buf.find(b"\xff\xd9", 2)
                    if eoi == -1:
                        if len(buf) > 2_000_000:
                            buf.clear()
                        break
                    frame = bytes(buf[: eoi + 2])
                    del buf[: eoi + 2]
                    now = time.time()
                    fps_frames += 1
                    with self._lock:
                        self._latest_jpeg = frame
                        self._latest_ts = now
                        self._frame_count += 1
                        if now - fps_t0 >= 1.0:
                            self._fps = fps_frames / (now - fps_t0)
                            fps_frames = 0
                            fps_t0 = now
        except Exception as exc:
            with self._lock:
                self._last_error = str(exc)
        finally:
            with self._lock:
                self._running = False
