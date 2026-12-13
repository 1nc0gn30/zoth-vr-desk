"""Comprehensive pytest suite for Zoth Spatial Desk (zoth-vr-desk)."""

from __future__ import annotations

import io
import json
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from starlette.websockets import WebSocketDisconnect

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from pipewire_capture import H264AccessUnit, _parse_au_meta  # noqa: E402
from server import PAIR_MAX_FAILURES, VERSION, create_app  # noqa: E402
from tls_certs import ensure_tls_certificate  # noqa: E402


TEST_PIN = "482913"


@pytest.fixture()
def client() -> TestClient:
    app = create_app(
        pin=TEST_PIN,
        dry_run=True,
        tls_enabled=True,
        port=8448,
        default_fps=20,
        default_quality=68,
        force_canvas=True,
    )
    return TestClient(app)


def _pair_token(client: TestClient) -> str:
    res = client.post("/api/pair", json={"pin": TEST_PIN})
    assert res.status_code == 200
    data = res.json()
    assert data["token"]
    assert data["token_type"] == "Bearer"
    return data["token"]


def test_health_and_static_hygiene(client: TestClient) -> None:
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["service"] == "zoth-vr-desk"
    assert body["dry_run"] is True

    idx = client.get("/")
    assert idx.status_code == 200
    assert "Zoth Spatial Desk" in idx.text
    assert "application/ld+json" in idx.text
    assert "buy.stripe.com/3cIfZg27PdKo2D64Ocfw40X" in idx.text

    assert client.get("/robots.txt").status_code == 200
    assert "GPTBot" in client.get("/robots.txt").text
    assert client.get("/sitemap.xml").status_code == 200
    assert client.get("/static/vendor/three.module.js").status_code == 200
    assert client.get("/static/vendor/three.core.js").status_code == 200


def test_api_info_and_windows(client: TestClient) -> None:
    info_res = client.get("/api/info")
    assert info_res.status_code == 200
    info = info_res.json()
    assert info["tls_enabled"] is True
    assert info["webxr_https_ready"] is True
    assert len(info["displays"]) >= 1
    assert info["window_count"] >= 1
    assert "urls" in info
    assert "pairing" in info

    win_res = client.get("/api/windows")
    assert win_res.status_code == 200
    wdata = win_res.json()
    assert len(wdata["displays"]) >= 1
    assert len(wdata["windows"]) >= 1
    assert wdata["windows"][0]["id"]


def test_pairing_auth_and_unauthorized_rejection(client: TestClient) -> None:
    # Wrong PIN must fail with 401
    bad_pair = client.post("/api/pair", json={"pin": "000000"})
    assert bad_pair.status_code == 401

    # Protected endpoints must reject missing/invalid token with 401
    assert client.post("/api/input", json={"type": "move", "u": 0.5, "v": 0.5}).status_code == 401
    assert client.post("/api/window/action", json={"window_id": "sim-term", "action": "focus"}).status_code == 401
    assert client.get("/api/clipboard").status_code == 401
    assert client.post("/api/clipboard", json={"text": "blocked"}).status_code == 401
    assert client.get("/api/snapshot").status_code == 401

    # Invalid bearer token also rejected
    bad_headers = {"Authorization": "Bearer not-a-real-token"}
    assert client.post("/api/input", json={"type": "move", "u": 0.5, "v": 0.5}, headers=bad_headers).status_code == 401

    # WebSockets reject unauthorized connections
    with pytest.raises(WebSocketDisconnect) as exc_stream:
        with client.websocket_connect("/ws/stream?token=invalid"):
            pass
    assert exc_stream.value.code == 4401

    with pytest.raises(WebSocketDisconnect) as exc_input:
        with client.websocket_connect("/ws/input?token=invalid"):
            pass
    assert exc_input.value.code == 4401


def test_input_engine_dry_run_and_sanitization(client: TestClient) -> None:
    token = _pair_token(client)
    headers = {"Authorization": f"Bearer {token}"}

    # Move maps normalized UV to display coordinates
    r_move = client.post("/api/input", json={"type": "move", "u": 0.5, "v": 0.25}, headers=headers)
    assert r_move.status_code == 200
    mdata = r_move.json()
    assert mdata["ok"] is True
    assert mdata["dry_run"] is True
    assert mdata["px"] > 0 and mdata["py"] > 0

    # Click left, right, double, mousedown, mouseup, scroll
    for payload in [
        {"type": "click", "button": "left", "u": 0.3, "v": 0.4},
        {"type": "click", "button": "right"},
        {"type": "click", "button": "double", "u": 0.6, "v": 0.6},
        {"type": "mousedown", "button": "left", "u": 0.2, "v": 0.2},
        {"type": "mouseup", "button": "left", "u": 0.8, "v": 0.8},
        {"type": "scroll", "dx": 1, "dy": -3},
        {"type": "type", "text": "Hello VR Spatial Desk!"},
        {"type": "key", "key": "ctrl+c"},
        {"type": "key", "key": "alt+Tab"},
        {"type": "key", "key": "ctrl+shift+t"},
        {"type": "key", "key": "Return"},
    ]:
        res = client.post("/api/input", json=payload, headers=headers)
        assert res.status_code == 200, f"Failed for {payload}: {res.text}"
        assert res.json()["ok"] is True
        assert res.json()["dry_run"] is True

    # Injection / disallowed key payloads MUST be rejected with 400
    for bad_key in [
        "ctrl+c; rm -rf /",
        "$(whoami)",
        "alt+Tab && id",
        "badmod+a",
        "UnknownEvilKey",
        "",
    ]:
        bad_res = client.post("/api/input", json={"type": "key", "key": bad_key}, headers=headers)
        assert bad_res.status_code == 400, f"Should have rejected key: {bad_key}"

    assert client.post("/api/input", json={"type": "exec_shell"}, headers=headers).status_code == 400


def test_window_actions_and_clipboard(client: TestClient) -> None:
    token = _pair_token(client)
    headers = {"Authorization": f"Bearer {token}"}

    for action in ["focus", "snap-left", "snap-right", "maximize", "minimize"]:
        res = client.post(
            "/api/window/action",
            json={"window_id": "sim-term", "action": action},
            headers=headers,
        )
        assert res.status_code == 200
        assert res.json()["ok"] is True

    bad_act = client.post(
        "/api/window/action",
        json={"window_id": "sim-term", "action": "destroy-host"},
        headers=headers,
    )
    assert bad_act.status_code == 400

    # Clipboard round-trip
    set_r = client.post("/api/clipboard", json={"text": "zoth-spatial-clipboard-42"}, headers=headers)
    assert set_r.status_code == 200
    get_r = client.get("/api/clipboard", headers=headers)
    assert get_r.status_code == 200
    assert get_r.json()["text"] == "zoth-spatial-clipboard-42"


def test_websocket_jpeg_stream_and_input_channel(client: TestClient) -> None:
    token = _pair_token(client)

    # Desktop stream receives valid JPEG bytes
    with client.websocket_connect(f"/ws/stream?token={token}&target=desktop&fps=20&quality=70") as ws:
        frame = ws.receive_bytes()
        assert frame[:2] == b"\xff\xd8"
        img = Image.open(io.BytesIO(frame))
        assert img.width >= 320 and img.height >= 180

        # Send dynamic control update & verify next frame
        ws.send_text(json.dumps({"fps": 15, "quality": 60, "target": "win:sim-code"}))
        frame2 = ws.receive_bytes()
        assert frame2[:2] == b"\xff\xd8"

    # Input WS processes move, type, key, ping, and rejects invalid key gracefully
    with client.websocket_connect(f"/ws/input?token={token}") as ws_in:
        ws_in.send_text(json.dumps({"type": "move", "u": 0.42, "v": 0.58}))
        ack1 = json.loads(ws_in.receive_text())
        assert ack1["ok"] is True and ack1["type"] == "move"

        ws_in.send_text(json.dumps({"type": "ping", "client_ts": 1234.5}))
        pong = json.loads(ws_in.receive_text())
        assert pong["ok"] is True and pong["type"] == "pong" and pong["client_ts"] == 1234.5

        ws_in.send_text(json.dumps({"type": "key", "key": "ctrl+c;echo pwn"}))
        err = json.loads(ws_in.receive_text())
        assert err["ok"] is False and "error" in err


def test_tls_san_certificate_generation(tmp_path: Path) -> None:
    cert_dir = tmp_path / "certs"
    cert_path, key_path, sans = ensure_tls_certificate(
        cert_dir,
        extra_ips=["100.64.42.5"],
        force=True,
    )
    assert cert_path.exists()
    assert key_path.exists()
    assert "localhost" in sans["dns"]
    assert "127.0.0.1" in sans["ips"]
    assert "100.64.42.5" in sans["ips"]

    out = subprocess.check_output(
        ["openssl", "x509", "-in", str(cert_path), "-noout", "-text"],
        text=True,
        timeout=5,
    )
    assert "DNS:localhost" in out
    assert "IP Address:127.0.0.1" in out
    assert "IP Address:100.64.42.5" in out


def test_cli_commands() -> None:
    cli = str(ROOT_DIR / "bin" / "zoth-vr-desk")

    p_help = subprocess.run([cli, "--help"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_help.returncode == 0
    assert "zoth-vr-desk" in p_help.stdout

    p_json = subprocess.run([cli, "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_json.returncode == 0
    data = json.loads(p_json.stdout)
    assert data["service"] == "zoth-vr-desk"
    assert data["ready"] is True

    p_deps = subprocess.run([cli, "check-deps", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_deps.returncode == 0
    deps = json.loads(p_deps.stdout)
    assert deps["ok"] is True
    assert deps["offline_threejs"] is True

    p_pair = subprocess.run([cli, "pair", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_pair.returncode == 0
    pair = json.loads(p_pair.stdout)
    assert len(pair["suggested_pin"]) == 6

    p_win = subprocess.run([cli, "windows", "--dry-run", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_win.returncode == 0
    wdata = json.loads(p_win.stdout)
    assert len(wdata["windows"]) >= 1

    p_ver = subprocess.run([cli, "--version", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
    assert p_ver.returncode == 0
    assert json.loads(p_ver.stdout)["version"] == VERSION
    assert data["version"] == VERSION
    assert "v3_acceleration" in deps


def test_cors_security_headers_and_local_pair_guard(client: TestClient) -> None:
    # Public internet origin MUST NOT receive Access-Control-Allow-Origin
    r_evil = client.get("/health", headers={"Origin": "https://evil.example"})
    assert r_evil.status_code == 200
    assert "access-control-allow-origin" not in {k.lower() for k in r_evil.headers.keys()}
    assert r_evil.headers.get("X-Content-Type-Options") == "nosniff"
    assert r_evil.headers.get("X-Frame-Options") == "SAMEORIGIN"
    assert r_evil.headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"

    # Loopback / LAN / Tailscale origins ARE allowed
    for trusted_origin in [
        "https://127.0.0.1:8448",
        "http://localhost:8448",
        "https://192.168.1.42:8448",
        "https://100.64.42.5:8448",
    ]:
        r_ok = client.get("/health", headers={"Origin": trusted_origin})
        assert r_ok.status_code == 200
        assert r_ok.headers.get("access-control-allow-origin") == trusted_origin

    # Non-loopback or cross-site /api/pair/local MUST be rejected with 403
    assert client.post("/api/pair/local").status_code == 403
    loopback_client = TestClient(client.app, client=("127.0.0.1", 51234))
    assert loopback_client.post("/api/pair/local", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    assert loopback_client.post("/api/pair/local", headers={"Origin": "https://evil.example"}).status_code == 403
    ok_local = loopback_client.post(
        "/api/pair/local",
        headers={"Origin": "http://127.0.0.1:8448", "Sec-Fetch-Site": "same-origin"},
    )
    assert ok_local.status_code == 200
    assert ok_local.json()["paired_via"] == "loopback"


def test_pin_bruteforce_rate_limit(client: TestClient) -> None:
    for _ in range(PAIR_MAX_FAILURES):
        res = client.post("/api/pair", json={"pin": "000000"})
        assert res.status_code == 401
    blocked = client.post("/api/pair", json={"pin": TEST_PIN})
    assert blocked.status_code == 429


def test_non_finite_input_terminal_and_h264_packet(client: TestClient) -> None:
    token = _pair_token(client)
    headers = {"Authorization": f"Bearer {token}"}

    # NaN / Inf string coordinates must fail with 400
    assert client.post("/api/input", json={"type": "move", "u": "nan", "v": 0.5}, headers=headers).status_code == 400
    assert client.post("/api/input", json={"type": "scroll", "dx": "inf", "dy": 0}, headers=headers).status_code == 400

    # Terminal endpoint requires auth and works cleanly in dry-run mode
    assert client.post("/api/terminal/run", json={"command": "echo hi"}).status_code == 401
    term_res = client.post("/api/terminal/run", json={"command": "echo hi"}, headers=headers)
    assert term_res.status_code == 200
    assert term_res.json()["ok"] is True

    # Snapshot works for desktop, terminal, ops, and satellite windows
    for target in ["desktop", "terminal", "ops", "win:sim-code"]:
        snap = client.get(f"/api/snapshot?target={target}", headers=headers)
        assert snap.status_code == 200
        assert snap.content[:2] == b"\xff\xd8"

    # Capture status & H.264 ZH26 packet framing + Annex-B parser (4-byte & 3-byte start codes)
    st = client.get("/api/capture/status")
    assert st.status_code == 200
    assert "pipewire" in st.json()

    sample_au = b"\x00\x00\x00\x01\x09\x10\x00\x00\x00\x01\x67\x42\xc0\x2a\x00\x00\x01\x65\x88"
    is_key, codec = _parse_au_meta(sample_au, "avc1.42001f")
    assert is_key is True
    assert codec == "avc1.42c02a"

    unit = H264AccessUnit(
        seq=7,
        timestamp_ms=1234,
        is_keyframe=True,
        codec=codec,
        width=1920,
        height=1080,
        data=sample_au,
    )
    pkt = unit.to_packet()
    assert pkt[:4] == b"ZH26"
    assert pkt[4] == 1
    assert pkt[16:] == sample_au
