# Zoth Spatial Desk (`zoth-vr-desk`)

Zero-cable WebXR Virtual Desktop and multi-window remote workstation for Meta Quest 3/3S, Quest 2, Pico, Apple Vision Pro, and desktop/mobile browsers over local Wi-Fi or Tailscale.

No USB cables, no sideloaded APKs, and no external cloud relays.

## What It Does

- **Curved 3D Ultrawide Laptop Screen**: Streams your Linux host desktop (`ffmpeg` x11grab / Wayland `grim`, with automatic live ZothOS Telemetry Canvas fallback when `DISPLAY` is headless or locked) over binary WebSockets onto a configurable curved `CylinderGeometry` display (`40"`–`140"`, `0°`–`85°` arc, `1.1m`–`3.0m` distance).
- **Floating Multi-Window Satellites**: Enumerates open host windows (`wmctrl -lGp` + `xrandr`) and lets you spawn individual windows as independent floating 3D panels orbiting left/right of your primary display.
- **Mixed-Reality Passthrough & Studio Void**: Supports native WebXR `immersive-ar` (Quest 3/3S Passthrough so you see your real desk and physical keyboard) and `immersive-vr` (Obsidian Studio Void).
- **6DoF Laser Pointer & Full Remote Control**: Translates Quest controller laser rays (or desktop mouse rays in 3D preview) into normalized UV coordinates mapped to exact display/window pixels via `xdotool` (`move`, `click`, `double`, `mousedown`/`mouseup` drag, thumbstick `scroll`, UTF-8 `type`, and allowlisted dev shortcuts).
- **100% Offline LAN Asset Delivery**: Vendors Three.js (`three.module.js` + `three.core.js`) locally in `public/vendor/` so Quest headsets load cleanly on isolated Wi-Fi with zero CDN requests.
- **6-Digit Session PIN Auth**: Protects all streaming WebSockets, input endpoints, window actions, and clipboard routes behind an ephemeral Bearer token issued via `POST /api/pair`.

## Zero-Cable Meta Quest 3 / 3S Setup (Wi-Fi & Tailscale)

Meta Quest Browser requires **HTTPS** to expose `navigator.xr`. Start the bridge with `--tls` to auto-generate a local SAN certificate covering `localhost`, `127.0.0.1`, your LAN IP, and your Tailscale IP (e.g. `100.106.132.5`):

```bash
cd /mnt/zoth-dev/zoth-vr-desk
./bin/zoth-vr-desk serve --tls --port 8448
```

1. Note the **6-digit Pairing PIN** and HTTPS URL printed in your terminal:
   - **Local Wi-Fi**: `https://<YOUR-LAN-IP>:8448`
   - **Tailscale Mesh**: `https://100.106.132.5:8448`
2. Put on your Quest 3/3S, open **Meta Quest Browser**, and navigate to the HTTPS URL.
3. Accept the local self-signed SAN certificate warning once (**Advanced → Proceed**).
4. Open the **Wireless** drawer, enter the **6-digit PIN**, and tap **Unlock**.
5. Tap **Passthrough MR** (to float screens over your physical desk) or **Enter VR** (Obsidian Studio Void).

## VR Controller & Desktop Bindings

| Control | Meta Quest 6DoF Controller | Desktop / Tablet 3D Preview |
| :--- | :--- | :--- |
| **Move Cursor** | Point laser at curved screen or satellite window | Hover over curved screen in **Ray Control** mode |
| **Left Click / Drag** | Trigger (`selectstart` / `selectend`) | Left click / double-click on curved screen |
| **Right Click** | Grip button (`squeeze`) | Right-click on curved screen |
| **Scroll** | Thumbstick Up/Down/Left/Right | Mouse wheel over curved screen |
| **Orbit View / Zoom** | Move head naturally in 6DoF | Drag outside screen (or toggle **Orbit View**) |
| **Typing & Dev Shortcuts** | Open **Keyboard** drawer (`Esc`, `Tab`, `Ctrl+C`, `Ctrl+V`, `Alt+Tab`, `Super`, arrows, QWERTY) | Same Keyboard drawer + direct text input bar |

## Architecture & API Endpoints

| File | Role |
| :--- | :--- |
| `server.py` | FastAPI + WebSocket bridge, 6-digit PIN + Bearer auth, static & SEO routes |
| `capture.py` | Adaptive JPEG screen/window grab (`ffmpeg` x11grab / `grim`) + live Telemetry Canvas fallback |
| `input_engine.py` | UV-to-pixel coordinate mapper, strict allowlisted key combo sanitizer, `xdotool` executor + `--dry-run-input` mode |
| `window_manager.py` | `xrandr` display enumeration, `wmctrl` window listing & actions (`focus`, `maximize`, `minimize`, `close`, `snap-left`, `snap-right`), clipboard sync (`xclip`/`wl-copy`) |
| `tls_certs.py` | OpenSSL X.509 SAN certificate generator for `localhost`, LAN IPs, and Tailscale IPs |
| `public/` | Offline Three.js WebXR curved-screen frontend (`index.html`, `style.css`, `vr_desk.js`, `vendor/three.*.js`) |
| `bin/zoth-vr-desk` | Executable CLI (`serve`, `pair`, `windows`, `check-deps`, `--json`) |

### Key Endpoints

- `GET /health` — Bridge health, TLS state, dry-run mode, uptime, active sessions
- `GET /api/info` — Displays, LAN/Tailscale URLs, WebXR HTTPS readiness, pairing instructions
- `POST /api/pair` — Exchange `{"pin": "123456"}` for a 12-hour Bearer session token
- `GET /api/windows` — Enumerate host displays and open workspace windows
- `POST /api/window/action` *(Bearer auth)* — `focus`, `maximize`, `minimize`, `close`, `snap-left`, `snap-right`
- `GET /api/clipboard` & `POST /api/clipboard` *(Bearer auth)* — Bidirectional wireless clipboard sync
- `POST /api/input` *(Bearer auth)* — HTTP input dispatch (`move`, `click`, `mousedown`, `mouseup`, `scroll`, `type`, `key`)
- `WS /ws/stream?token=...&target=desktop|win:<id>&fps=30&quality=72` — Binary JPEG video stream + dynamic JSON quality control
- `WS /ws/input?token=...` — Low-latency JSON input events + RTT `ping`/`pong` telemetry

## CLI Commands

```bash
./bin/zoth-vr-desk --help
./bin/zoth-vr-desk --json
./bin/zoth-vr-desk check-deps --json
./bin/zoth-vr-desk pair --port 8448 --json
./bin/zoth-vr-desk windows --json
./bin/zoth-vr-desk serve --tls --port 8448 --fps 30
./bin/zoth-vr-desk serve --port 19085 --dry-run-input   # Safe test mode (no host cursor/key injection)
```

## Testing

```bash
export TMPDIR=/mnt/zoth-dev/.sandbox/tmp
/opt/zothos-ai-env/bin/python3 -m pytest -v
```

---

Engineered by Neal Frazier Tech ([@1nc0gn30](https://github.com/1nc0gn30/zoth-vr-desk)) • [NullAI Platform](https://nullai.tech)  
100% open-access (zero paywalls). Support development: [☕ Buy Us a Coffee](https://buy.stripe.com/3cIfZg27PdKo2D64Ocfw40X) • Solana: `GG2eQbVh8ut1BK6j1A2tz7pSySdLpD38BgyEhGcxdXoK`
