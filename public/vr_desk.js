/**
 * Zoth Spatial Desk v3.0 — 60fps Hardware H.264 WebXR Virtual Desktop with Hand Tracking & Touchable 3D Keyboards.
 *
 * - 60fps native 1920x1080 Hardware H.264 WebCodecs stream (Intel VA-API / NVENC over PipeWire) + 1.4x Quest XR supersampling
 * - Zero-bufferbloat change-gated Spectacle live fallback until 1-click KDE ScreenCast approval (saved forever via persist_mode=2)
 * - 25-joint Articulated WebXR Bare-Hand Tracking + Visible 3D Cyber-Hands for Touch Controllers + Pinch-to-Click / Pinch-to-Grab
 * - Direct Physical Finger-Poke 3D Mechanical Keyboard with 4 live-switchable types (MECH 65%, SPLIT ERGO, HOLO GLASS, DEV DECK),
 *   physical Z-travel spring physics, synthesized mechanical switch audio, and anti-bounce hysteresis
 * - Sub-millisecond native Linux kernel uinput mouse, drag, scroll & keyboard
 * - Zero-error 2.5D curved-screen spatial canvas fallback in headless environments.
 */

import * as THREE from '/static/vendor/three.module.js';
import { H264StreamDecoder, isWebCodecsH264Supported, isZH26Packet } from '/static/h264_decoder.js?v=3';
import { SpatialHandRig } from '/static/xr_hands.js?v=3';
import { SpatialKeyboard3D } from '/static/xr_keyboard.js?v=3';

const TOKEN_STORAGE_KEY = 'zoth_vr_desk_token_v2';

const PRESETS = {
  'low-latency': { fps: 60, quality: 82, scale: 1.0 },
  'crisp': { fps: 60, quality: 88, scale: 1.0 },
  'saver': { fps: 24, quality: 72, scale: 0.75 },
};

const state = {
  token: null,
  info: null,
  captureStatus: null,
  windows: [],
  activeDrawer: null,
  orbitMode: false,
  curveDeg: 38,
  screenInches: 96,
  distanceM: 1.8,
  preset: 'crisp',
  fpsCount: 0,
  fpsLastTs: performance.now(),
  measuredFps: 0,
  rttMs: null,
  streamWs: null,
  inputWs: null,
  reconnectTimer: null,
  h264Decoder: null,
  h264Active: false,
  mainFrameCanvas: document.createElement('canvas'),
  mainFrameReady: false,
  reticleUV: { u: 0.5, v: 0.5, active: false },
  panels: new Map(), // id -> SpatialPanel (includes 'main' + wings)
  satellites: new Map(),
  orbitYaw: 0,
  orbitPitch: 0.04,
  isDraggingOrbit: false,
  desktopGrab: null,
  lastDragX: 0,
  lastDragY: 0,
  lastMoveSentTs: 0,
  useWebGL: false,
  xrSession: null,
  xrMode: null,
};

// Native Full-HD 1920x1080 canvas for razor-clear coding text in Quest 3S!
state.mainFrameCanvas.width = 1920;
state.mainFrameCanvas.height = 1080;
const mainCtx2d = state.mainFrameCanvas.getContext('2d', { alpha: false });

// DOM References
const canvasEl = document.getElementById('vr-canvas');
const connDot = document.getElementById('conn-dot');
const connLabel = document.getElementById('conn-label');
const statFps = document.getElementById('stat-fps');
const statRtt = document.getElementById('stat-rtt');
const statScale = document.getElementById('stat-scale');
const statEngine = document.getElementById('stat-engine');
const stageHintText = document.getElementById('stage-hint-text');
const drawerEl = document.getElementById('drawer');
const drawerTitleEl = document.getElementById('drawer-title');
const toastEl = document.getElementById('toast');

let toastTimer = null;
function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2800);
}

function setConnectionStatus(label, mode) {
  if (connLabel) connLabel.textContent = label;
  if (connDot) {
    connDot.classList.remove('live', 'error');
    if (mode === 'live') connDot.classList.add('live');
    if (mode === 'error') connDot.classList.add('error');
  }
}

function drawBootstrapPlaceholder() {
  if (!mainCtx2d) return;
  const w = state.mainFrameCanvas.width;
  const h = state.mainFrameCanvas.height;
  mainCtx2d.fillStyle = '#090C14';
  mainCtx2d.fillRect(0, 0, w, h);
  mainCtx2d.strokeStyle = 'rgba(212, 175, 55, 0.22)';
  mainCtx2d.lineWidth = 2;
  for (let x = 0; x < w; x += 96) {
    mainCtx2d.beginPath();
    mainCtx2d.moveTo(x, 0);
    mainCtx2d.lineTo(x, h);
    mainCtx2d.stroke();
  }
  mainCtx2d.fillStyle = '#F3F1EA';
  mainCtx2d.font = 'bold 48px sans-serif';
  mainCtx2d.textAlign = 'center';
  mainCtx2d.fillText('Zoth Spatial Desk v3.0 — 60fps Hardware H.264 Ready', w / 2, h / 2 - 20);
  mainCtx2d.fillStyle = '#D4AF37';
  mainCtx2d.font = '26px monospace';
  mainCtx2d.fillText('Unlock with 6-digit PIN • Bare Hands + Touchable 3D Keyboards', w / 2, h / 2 + 34);
}
drawBootstrapPlaceholder();

async function decodeBinaryFrameToCanvas(rawData, targetCanvas, targetCtx) {
  const blob = rawData instanceof Blob ? rawData : new Blob([rawData], { type: 'image/jpeg' });
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      targetCtx.drawImage(bmp, 0, 0, targetCanvas.width, targetCanvas.height);
      bmp.close();
      return true;
    } catch {
      // Fallback to HTMLImageElement decoder
    }
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        targetCtx.drawImage(img, 0, 0, targetCanvas.width, targetCanvas.height);
        resolve(true);
      } catch {
        resolve(false);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(false);
    };
    img.src = url;
  });
}

function mirrorH264ToSplitWings() {
  for (const panel of state.panels.values()) {
    if (panel.target === 'zoom:left') {
      panel.ctx.drawImage(
        state.mainFrameCanvas,
        0, 0, state.mainFrameCanvas.width / 2, state.mainFrameCanvas.height,
        0, 0, panel.canvas.width, panel.canvas.height
      );
      panel.frameReady = true;
    } else if (panel.target === 'zoom:right') {
      panel.ctx.drawImage(
        state.mainFrameCanvas,
        state.mainFrameCanvas.width / 2, 0, state.mainFrameCanvas.width / 2, state.mainFrameCanvas.height,
        0, 0, panel.canvas.width, panel.canvas.height
      );
      panel.frameReady = true;
    }
  }
}

function countRenderedFrame() {
  state.fpsCount++;
  const now = performance.now();
  if (now - state.fpsLastTs >= 1000) {
    state.measuredFps = Math.round((state.fpsCount * 1000) / (now - state.fpsLastTs));
    if (statFps) statFps.textContent = String(state.measuredFps);
    state.fpsCount = 0;
    state.fpsLastTs = now;
  }
}

/* ============================================================================
 * 1. THREE.JS WEBGL / WEBXR ENGINE + 6DOF GRABBABLE SPATIAL PANELS
 * ============================================================================ */

let renderer = null;
let scene = null;
let camera = null;
let reticleMesh = null;
let studioFloor = null;
let studioRing = null;
let raycaster = null;
let controllers = [];
let ctxFallback = null;
let spatialDock3D = null;
let spatialKeyboard3D = null;
let handRig = null;

// Active per-source 6DoF grab state (key = 'ctrl:0', 'ctrl:1', 'hand:0', 'hand:1')
const xrGrabs = new Map();
let twoHandGrab = null; // { panel, keyA, keyB, startDist, startScale }
const prevButtonStates = new Map();
const handScreenDrag = new Map(); // handIdx -> target

function pulseHaptic(handIdx, intensity = 0.32, durationMs = 22) {
  if (!renderer || !renderer.xr.isPresenting || handIdx < 0) return;
  const session = renderer.xr.getSession();
  if (!session) return;
  let idx = 0;
  for (const src of session.inputSources) {
    if (idx === handIdx && src.gamepad && src.gamepad.hapticActuators && src.gamepad.hapticActuators[0]) {
      try {
        src.gamepad.hapticActuators[0].pulse(intensity, durationMs);
      } catch {}
      break;
    }
    idx++;
  }
}

function createCurvedScreenGeometry(widthM, heightM, curveDeg) {
  const segX = 64;
  const segY = 1;
  if (curveDeg < 2) {
    return new THREE.PlaneGeometry(widthM, heightM, segX, segY);
  }
  const theta = THREE.MathUtils.degToRad(curveDeg);
  const radius = widthM / theta;
  const geom = new THREE.CylinderGeometry(
    radius,
    radius,
    heightM,
    segX,
    segY,
    true,
    Math.PI - theta / 2,
    theta
  );
  geom.scale(-1, 1, 1);
  geom.translate(0, 0, radius);
  geom.computeVertexNormals();
  return geom;
}

function makePillButtonTexture(text, bg, fg, border, widthPx = 256, heightPx = 76) {
  const c = document.createElement('canvas');
  c.width = widthPx;
  c.height = heightPx;
  const ctx = c.getContext('2d');
  const r = 18;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(3, 3, widthPx - 6, heightPx - 6, r);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.font = 'bold 26px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, widthPx / 2, heightPx / 2 + 1);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

class SpatialPanel {
  constructor({
    id,
    target,
    title,
    canvas,
    ctx,
    widthM,
    heightM,
    curveDeg = 0,
    position = new THREE.Vector3(0, 1.48, -1.8),
    closable = true,
    accentHex = 0x00e5ff,
  }) {
    this.id = id;
    this.target = target;
    this.title = title;
    this.canvas = canvas;
    this.ctx = ctx;
    this.baseWidthM = widthM;
    this.baseHeightM = heightM;
    this.scaleFactor = 1.0;
    this.curveDeg = curveDeg;
    this.closable = closable;
    this.accentHex = accentHex;
    this.frameReady = true;
    this.ws = null;
    this.isGrabbed = false;

    this.group = new THREE.Group();
    this.group.position.copy(position);
    this.group.userData = { panelId: id };

    // Disable mipmaps + max anisotropic filtering so small code fonts stay razor sharp in Quest 3S!
    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    if (renderer) {
      this.texture.anisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    }

    this.screenMesh = null;
    this.bezelMesh = null;
    this.handleGroup = new THREE.Group();
    this.grabBarMesh = null;
    this.barButtons = [];

    this.group.add(this.handleGroup);
    this.rebuildGeometry();
    this.buildGrabBar();

    if (scene) scene.add(this.group);
  }

  get widthM() {
    return this.baseWidthM * this.scaleFactor;
  }
  get heightM() {
    return this.baseHeightM * this.scaleFactor;
  }

  rebuildGeometry() {
    if (this.screenMesh) {
      this.screenMesh.geometry.dispose();
      this.group.remove(this.screenMesh);
    }
    if (this.bezelMesh) {
      this.bezelMesh.geometry.dispose();
      this.group.remove(this.bezelMesh);
    }

    const w = this.widthM;
    const h = this.heightM;
    const geom = createCurvedScreenGeometry(w, h, this.curveDeg);
    const mat = new THREE.MeshBasicMaterial({ map: this.texture, side: THREE.DoubleSide });
    this.screenMesh = new THREE.Mesh(geom, mat);
    this.screenMesh.userData = { kind: 'screen', panel: this, target: this.target };
    this.group.add(this.screenMesh);

    const bezelGeom = createCurvedScreenGeometry(w + 0.048, h + 0.048, this.curveDeg);
    const bezelMat = new THREE.MeshBasicMaterial({
      color: this.isGrabbed ? 0xf4d06f : this.accentHex,
      transparent: true,
      opacity: this.isGrabbed ? 0.72 : 0.36,
      side: THREE.DoubleSide,
    });
    this.bezelMesh = new THREE.Mesh(bezelGeom, bezelMat);
    this.bezelMesh.position.z = -0.018;
    this.group.add(this.bezelMesh);

    this.handleGroup.position.set(0, -h * 0.5 - 0.095, 0.04);
  }

  buildGrabBar() {
    while (this.handleGroup.children.length > 0) {
      this.handleGroup.remove(this.handleGroup.children[0]);
    }
    this.barButtons = [];

    const barW = Math.min(0.62, Math.max(0.36, this.baseWidthM * 0.32));
    const barH = 0.068;
    const barTexW = Math.round((barW / barH) * 72);
    const barTex = makePillButtonTexture(`✥  ${this.title.slice(0, 16)}`, '#151923', '#F4D06F', '#D4AF37', barTexW, 72);
    const barGeo = new THREE.PlaneGeometry(barW, barH);
    const barMat = new THREE.MeshBasicMaterial({ map: barTex, transparent: true, side: THREE.DoubleSide });
    this.grabBarMesh = new THREE.Mesh(barGeo, barMat);
    this.grabBarMesh.userData = { kind: 'grabbar', panel: this };
    this.handleGroup.add(this.grabBarMesh);

    const btnSpec = [
      { label: '−', action: 'shrink', x: -barW / 2 - 0.065, bg: '#101521', fg: '#E2E8F0', bd: '#334155', w: 0.085 },
      { label: '+', action: 'grow', x: barW / 2 + 0.065, bg: '#101521', fg: '#E2E8F0', bd: '#334155', w: 0.085 },
      { label: '◠', action: 'curve', x: barW / 2 + 0.165, bg: '#101521', fg: '#00E5FF', bd: '#0E7490', w: 0.085 },
    ];
    if (this.closable) {
      btnSpec.push({
        label: '✕',
        action: 'close',
        x: barW / 2 + 0.265,
        bg: '#241115',
        fg: '#F87171',
        bd: '#991B1B',
        w: 0.085,
      });
    }

    for (const sp of btnSpec) {
      const tex = makePillButtonTexture(sp.label, sp.bg, sp.fg, sp.bd, 96, 72);
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(sp.w, barH),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
      );
      mesh.position.set(sp.x, 0, 0.002);
      mesh.userData = { kind: 'panel-btn', panel: this, action: sp.action };
      this.handleGroup.add(mesh);
      this.barButtons.push(mesh);
    }
  }

  setGrabHighlight(grabbed) {
    this.isGrabbed = grabbed;
    if (this.bezelMesh && this.bezelMesh.material) {
      this.bezelMesh.material.color.setHex(grabbed ? 0xf4d06f : this.accentHex);
      this.bezelMesh.material.opacity = grabbed ? 0.82 : 0.36;
    }
  }

  setScale(factor) {
    this.scaleFactor = Math.max(0.5, Math.min(2.1, factor));
    this.rebuildGeometry();
    if (this.id === 'main') {
      state.screenInches = Math.round(96 * this.scaleFactor);
      if (statScale) statScale.textContent = `${state.screenInches}"`;
      const sl = document.getElementById('slider-scale');
      const vl = document.getElementById('val-scale');
      if (sl) sl.value = String(Math.max(40, Math.min(140, state.screenInches)));
      if (vl) vl.textContent = `${state.screenInches}"`;
    }
  }

  cycleCurve() {
    const next = this.curveDeg < 10 ? 38 : this.curveDeg < 55 ? 65 : 0;
    this.curveDeg = next;
    this.rebuildGeometry();
    if (this.id === 'main') {
      state.curveDeg = next;
      const sl = document.getElementById('slider-curve');
      const vl = document.getElementById('val-curve');
      if (sl) sl.value = String(next);
      if (vl) vl.textContent = `${next}°`;
    }
    showToast(`${this.title}: ${next}° curve`);
  }

  faceViewerUpright(viewerPos) {
    const dx = viewerPos.x - this.group.position.x;
    const dz = viewerPos.z - this.group.position.z;
    const yaw = Math.atan2(dx, dz);
    const horizDist = Math.max(0.4, Math.hypot(dx, dz));
    const dy = viewerPos.y - this.group.position.y;
    const pitch = Math.max(-0.45, Math.min(0.45, Math.atan2(dy, horizDist)));
    this.group.rotation.set(0, 0, 0);
    this.group.rotation.order = 'YXZ';
    this.group.rotation.y = yaw;
    this.group.rotation.x = -pitch * 0.55;
  }

  getInteractiveMeshes() {
    const out = [];
    if (this.screenMesh) out.push(this.screenMesh);
    if (this.grabBarMesh) out.push(this.grabBarMesh);
    for (const b of this.barButtons) out.push(b);
    return out;
  }

  dispose() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.screenMesh) this.screenMesh.geometry.dispose();
    if (this.bezelMesh) this.bezelMesh.geometry.dispose();
    if (this.texture) this.texture.dispose();
    if (scene) scene.remove(this.group);
  }
}

/* ============================================================================
 * 1B. FLOATING IN-VR 3D DIEGETIC SPATIAL DOCK (LASER & DIRECT POKE READY)
 * ============================================================================ */

class SpatialDock3D {
  constructor() {
    this.group = new THREE.Group();
    this.group.position.set(0, 0.86, -1.25);
    this.group.rotation.x = -0.32;
    this.buttons = [];
    this.pwBtn = null;
    this.pwLive = false;
    this.grabBar = null;
    this.lastPokeTs = 0;
    this._tmpLocal = new THREE.Vector3();
    this.build();
    if (scene) scene.add(this.group);
  }

  build() {
    const items = [
      { id: 'pipewire', label: '⚡ 60fps H.264', bg: '#211909', fg: '#FBBF24', bd: '#F59E0B' },
      { id: 'keyboard', label: '⌨ 3D Keys', bg: '#102721', fg: '#34D399', bd: '#059669' },
      { id: 'kbdstyle', label: '✦ Key Style', bg: '#141B2D', fg: '#00E5FF', bd: '#0284C7' },
      { id: 'terminal', label: '+ Terminal', bg: '#131D2E', fg: '#F4D06F', bd: '#D4AF37' },
      { id: 'ops', label: '+ Ops HUD', bg: '#0E202B', fg: '#38BDF8', bd: '#0284C7' },
      { id: 'split', label: '+ Split L/R', bg: '#131D2E', fg: '#E2E8F0', bd: '#475569' },
      { id: 'recenter', label: '⌖ Recenter', bg: '#1A1C26', fg: '#F5F5F2', bd: '#64748B' },
      { id: 'exit', label: '✕ Exit XR', bg: '#261216', fg: '#F87171', bd: '#991B1B' },
    ];

    const btnW = 0.195;
    const btnH = 0.068;
    const gap = 0.014;
    const totalW = items.length * btnW + (items.length - 1) * gap;

    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(totalW + 0.07, btnH + 0.055),
      new THREE.MeshBasicMaterial({ color: 0x090c14, transparent: true, opacity: 0.88, side: THREE.DoubleSide })
    );
    plate.position.z = -0.008;
    this.group.add(plate);

    items.forEach((it, idx) => {
      const tex = makePillButtonTexture(it.label, it.bg, it.fg, it.bd, 212, 74);
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(btnW, btnH),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
      );
      const x = -totalW / 2 + btnW / 2 + idx * (btnW + gap);
      mesh.position.set(x, 0, 0);
      mesh.userData = { kind: 'dock-btn', action: it.id, dock: this, halfW: btnW * 0.5, halfH: btnH * 0.5 };
      this.group.add(mesh);
      this.buttons.push(mesh);
      if (it.id === 'pipewire') this.pwBtn = mesh;
    });

    const gTex = makePillButtonTexture('✥ Move Dock', '#121620', '#D4AF37', '#665218', 306, 56);
    this.grabBar = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.044),
      new THREE.MeshBasicMaterial({ map: gTex, transparent: true, side: THREE.DoubleSide })
    );
    this.grabBar.position.set(0, -btnH / 2 - 0.042, 0);
    this.grabBar.userData = { kind: 'grab-group', targetGroup: this.group, label: 'Spatial Dock' };
    this.group.add(this.grabBar);
  }

  setPipeWireActive(active) {
    if (this.pwLive === active || !this.pwBtn) return;
    this.pwLive = active;
    const tex = active
      ? makePillButtonTexture('⚡ 60fps LIVE', '#0C2A1E', '#34D399', '#10B981', 212, 74)
      : makePillButtonTexture('⚡ 60fps H.264', '#211909', '#FBBF24', '#F59E0B', 212, 74);
    this.pwBtn.material.map?.dispose();
    this.pwBtn.material.map = tex;
    this.pwBtn.material.needsUpdate = true;
  }

  checkDirectPoke(pokeTips) {
    if (!this.group.visible || !pokeTips || pokeTips.length === 0) return;
    const now = performance.now();
    if (now - this.lastPokeTs < 380) return;
    this.group.updateWorldMatrix(true, false);
    for (const tip of pokeTips) {
      this._tmpLocal.copy(tip.pos);
      this.group.worldToLocal(this._tmpLocal);
      if (Math.abs(this._tmpLocal.z) > 0.025) continue;
      for (const btn of this.buttons) {
        const dx = Math.abs(this._tmpLocal.x - btn.position.x);
        const dy = Math.abs(this._tmpLocal.y - btn.position.y);
        if (dx <= btn.userData.halfW && dy <= btn.userData.halfH) {
          this.lastPokeTs = now;
          pulseHaptic(tip.handIndex, 0.4, 24);
          handleDockAction(btn.userData.action);
          return;
        }
      }
    }
  }

  getInteractiveMeshes() {
    return this.group.visible ? [...this.buttons, this.grabBar] : [];
  }
}

/* ============================================================================
 * 1C. WEBGL / WEBXR BOOTSTRAP, HANDS, 6DOF GRAB & RAYCASTING LOOP
 * ============================================================================ */

function getCurrentHeadTransform() {
  if (renderer && renderer.xr.isPresenting && camera) {
    const xrCam = renderer.xr.getCamera(camera);
    const pos = new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld);
    const quat = new THREE.Quaternion().setFromRotationMatrix(xrCam.matrixWorld);
    return { pos, quat };
  }
  return {
    pos: camera ? camera.position.clone() : new THREE.Vector3(0, 1.48, 0.35),
    quat: camera ? camera.quaternion.clone() : new THREE.Quaternion(),
  };
}

function tryInitWebGL() {
  let gl = null;
  try {
    gl =
      canvasEl.getContext('webgl2', { antialias: true, alpha: true, powerPreference: 'high-performance' }) ||
      canvasEl.getContext('webgl', { antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch {
    gl = null;
  }
  if (!gl) return false;

  try {
    renderer = new THREE.WebGLRenderer({ canvas: canvasEl, context: gl, antialias: true, alpha: true });
  } catch {
    return false;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.xr.enabled = true;
  renderer.setClearColor(0x07080d, 1);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x07080d);

  camera = new THREE.PerspectiveCamera(54, window.innerWidth / window.innerHeight, 0.05, 60);
  camera.position.set(0, 1.48, 0.35);

  scene.add(new THREE.HemisphereLight(0xeef6ff, 0x1a1e2e, 1.1));
  const rim = new THREE.DirectionalLight(0xd4af37, 0.95);
  rim.position.set(2.5, 4.0, 2.0);
  scene.add(rim);

  studioFloor = new THREE.GridHelper(18, 36, 0xd4af37, 0x162033);
  studioFloor.position.y = 0;
  scene.add(studioFloor);

  studioRing = new THREE.Mesh(
    new THREE.RingGeometry(1.55, 1.59, 96),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, side: THREE.DoubleSide, transparent: true, opacity: 0.32 })
  );
  studioRing.rotation.x = -Math.PI / 2;
  studioRing.position.y = 0.005;
  scene.add(studioRing);

  const diagM = state.screenInches * 0.0254;
  const aspect = 16 / 9;
  const heightM = diagM / Math.sqrt(aspect * aspect + 1);
  const widthM = heightM * aspect;

  const mainPanel = new SpatialPanel({
    id: 'main',
    target: 'desktop',
    title: 'Main Display',
    canvas: state.mainFrameCanvas,
    ctx: mainCtx2d,
    widthM,
    heightM,
    curveDeg: state.curveDeg,
    position: new THREE.Vector3(0, 1.48, -state.distanceM),
    closable: false,
    accentHex: 0xd4af37,
  });
  state.panels.set('main', mainPanel);

  spatialDock3D = new SpatialDock3D();
  spatialDock3D.group.visible = false;

  spatialKeyboard3D = new SpatialKeyboard3D(scene, {
    onType: (text, handIdx) => {
      pulseHaptic(handIdx, 0.28, 18);
      sendInput({ type: 'type', text });
    },
    onKey: (key, handIdx) => {
      pulseHaptic(handIdx, 0.38, 24);
      sendInput({ type: 'key', key });
    },
    onStyleChange: (meta) => {
      showToast(`3D Keyboard: ${meta.label}`);
    },
    onClose: () => {
      showToast('3D Keyboard hidden');
    },
  });

  reticleMesh = new THREE.Mesh(
    new THREE.RingGeometry(0.011, 0.02, 32),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, side: THREE.DoubleSide, transparent: true, opacity: 0.95, depthTest: false })
  );
  reticleMesh.visible = false;
  reticleMesh.renderOrder = 15;
  scene.add(reticleMesh);

  raycaster = new THREE.Raycaster();
  setupXRControllers();

  // Initialize 25-Joint WebXR Hand Tracking + Visible Controller Cyber-Hands
  handRig = new SpatialHandRig(renderer, scene, controllers, {
    onPinchStart: handleHandPinchStart,
    onPinchEnd: handleHandPinchEnd,
    onRightPinch: () => sendInput({ type: 'click', button: 'right' }),
  });

  state.useWebGL = true;
  updateCameraFovForViewport();
  if (statEngine) statEngine.textContent = isWebCodecsH264Supported() ? 'XR · H.264' : 'WebGL / XR';
  renderer.setAnimationLoop(renderWebGLFrame);
  return true;
}

function updateCameraFovForViewport() {
  if (!camera) return;
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  camera.fov = aspect < 0.75 ? 76 : aspect < 1.1 ? 64 : 52;
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}

function getAllInteractiveMeshes() {
  const list = [];
  for (const panel of state.panels.values()) {
    list.push(...panel.getInteractiveMeshes());
  }
  if (spatialDock3D) list.push(...spatialDock3D.getInteractiveMeshes());
  if (spatialKeyboard3D) list.push(...spatialKeyboard3D.getInteractiveMeshes());
  return list;
}

function getControllerRay(ctrl) {
  const rot = new THREE.Matrix4().identity().extractRotation(ctrl.matrixWorld);
  const origin = new THREE.Vector3().setFromMatrixPosition(ctrl.matrixWorld);
  const dir = new THREE.Vector3(0, 0, -1).applyMatrix4(rot).normalize();
  return { origin, dir };
}

function raycastRay(origin, dir) {
  raycaster.ray.origin.copy(origin);
  raycaster.ray.direction.copy(dir);
  const hits = raycaster.intersectObjects(getAllInteractiveMeshes(), false);
  return hits.length > 0 ? hits[0] : null;
}

function raycastController(ctrl) {
  const { origin, dir } = getControllerRay(ctrl);
  return raycastRay(origin, dir);
}

function getGrabSourceRay(source) {
  if (source.isHand) {
    return { origin: source.hand.aimOrigin.clone(), dir: source.hand.aimDir.clone() };
  }
  return getControllerRay(source.ctrl);
}

function getGrabSourceWorldPos(source) {
  if (source.isHand) return source.hand.pinchMidPos.clone();
  return new THREE.Vector3().setFromMatrixPosition(source.ctrl.matrixWorld);
}

function beginXRGrab(grabKey, source, panelOrGroup, hitPoint) {
  const { origin, dir } = getGrabSourceRay(source);
  const targetObj = panelOrGroup instanceof SpatialPanel ? panelOrGroup.group : panelOrGroup;
  const grabDist = Math.max(0.42, Math.min(3.8, origin.distanceTo(hitPoint)));
  const rayTip = origin.clone().addScaledVector(dir, grabDist);
  const localOffset = targetObj.position.clone().sub(rayTip);

  if (panelOrGroup instanceof SpatialPanel) {
    panelOrGroup.setGrabHighlight(true);
  }
  xrGrabs.set(grabKey, {
    source,
    panel: panelOrGroup instanceof SpatialPanel ? panelOrGroup : null,
    targetGroup: targetObj,
    grabDist,
    localOffset,
  });

  // Detect two-hand pinch/grip scaling on the same SpatialPanel
  if (panelOrGroup instanceof SpatialPanel) {
    const matching = Array.from(xrGrabs.entries()).filter(([, g]) => g.panel === panelOrGroup);
    if (matching.length === 2) {
      const [keyA, gA] = matching[0];
      const [keyB, gB] = matching[1];
      const pA = getGrabSourceWorldPos(gA.source);
      const pB = getGrabSourceWorldPos(gB.source);
      twoHandGrab = {
        panel: panelOrGroup,
        keyA,
        keyB,
        startDist: Math.max(0.08, pA.distanceTo(pB)),
        startScale: panelOrGroup.scaleFactor,
      };
    }
  }
}

function endXRGrab(grabKey) {
  const g = xrGrabs.get(grabKey);
  if (!g) return;
  xrGrabs.delete(grabKey);
  if (twoHandGrab && (twoHandGrab.keyA === grabKey || twoHandGrab.keyB === grabKey)) {
    twoHandGrab = null;
  }
  if (g.panel) {
    const stillHeld = Array.from(xrGrabs.values()).some((x) => x.panel === g.panel);
    if (!stillHeld) g.panel.setGrabHighlight(false);
  }
}

function handleHandPinchStart(hand) {
  const hit = raycastRay(hand.aimOrigin, hand.aimDir);
  if (!hit) return;
  const ud = hit.object.userData || {};
  const grabKey = `hand:${hand.index}`;
  if (ud.kind === 'grabbar' && ud.panel) {
    beginXRGrab(grabKey, { isHand: true, hand }, ud.panel, hit.point);
    return;
  }
  if (ud.kind === 'grab-group' && ud.targetGroup) {
    beginXRGrab(grabKey, { isHand: true, hand }, ud.targetGroup, hit.point);
    return;
  }
  if (ud.kind === 'panel-btn' && ud.panel) {
    handlePanelBarAction(ud.panel, ud.action);
    return;
  }
  if (ud.kind === 'dock-btn') {
    handleDockAction(ud.action);
    return;
  }
  if ((ud.kind === 'kbd-key' || ud.kind === 'kbd-style') && spatialKeyboard3D) {
    spatialKeyboard3D.triggerByLaser(hit.object, hand.index);
    return;
  }
  if (ud.kind === 'screen' && hit.uv) {
    const target = ud.target || 'desktop';
    handScreenDrag.set(hand.index, target);
    sendInput({ type: 'mousedown', button: 'left', u: hit.uv.x, v: 1 - hit.uv.y, target });
  }
}

function handleHandPinchEnd(hand) {
  const grabKey = `hand:${hand.index}`;
  if (xrGrabs.has(grabKey)) {
    endXRGrab(grabKey);
    return;
  }
  if (handScreenDrag.has(hand.index)) {
    const target = handScreenDrag.get(hand.index);
    handScreenDrag.delete(hand.index);
    const hit = raycastRay(hand.aimOrigin, hand.aimDir);
    if (hit && hit.uv && hit.object.userData?.kind === 'screen') {
      sendInput({ type: 'mouseup', button: 'left', u: hit.uv.x, v: 1 - hit.uv.y, target });
    } else {
      sendInput({ type: 'mouseup', button: 'left', target });
    }
  }
}

function toggleKeyboardWithHead(forceState) {
  if (!spatialKeyboard3D) return;
  const opened = spatialKeyboard3D.toggle(forceState, getCurrentHeadTransform());
  showToast(opened ? `3D ${spatialKeyboard3D.getStyleMeta().label} ready — poke keys with fingers!` : '3D Keyboard hidden');
}

function handleDockAction(action) {
  if (action === 'terminal') {
    toggleWingScreen('terminal', 'Live Terminal', 0x00e5ff, new THREE.Vector3(-1.45, 1.46, -1.42));
  } else if (action === 'ops') {
    toggleWingScreen('ops', 'Ops Monitor', 0x34d399, new THREE.Vector3(1.45, 1.46, -1.42));
  } else if (action === 'split') {
    toggleWingScreen('zoom:left', 'Left Wing', 0x38bdf8, new THREE.Vector3(-1.5, 1.48, -1.35));
    toggleWingScreen('zoom:right', 'Right Wing', 0xf4d06f, new THREE.Vector3(1.5, 1.48, -1.35));
  } else if (action === 'keyboard') {
    toggleKeyboardWithHead();
  } else if (action === 'kbdstyle') {
    if (spatialKeyboard3D) {
      if (!spatialKeyboard3D.group.visible) toggleKeyboardWithHead(true);
      spatialKeyboard3D.cycleStyle();
    }
  } else if (action === 'recenter') {
    recenterWorkspaceToHead();
  } else if (action === 'pipewire') {
    triggerPipeWireUpgrade();
  } else if (action === 'exit') {
    if (state.xrSession) state.xrSession.end().catch(() => {});
  }
}

function handlePanelBarAction(panel, action) {
  if (action === 'grow') panel.setScale(panel.scaleFactor + 0.14);
  else if (action === 'shrink') panel.setScale(panel.scaleFactor - 0.14);
  else if (action === 'curve') panel.cycleCurve();
  else if (action === 'close' && panel.closable) removeWingScreen(panel.id);
}

function setupXRControllers() {
  if (!renderer || !scene) return;
  controllers = [0, 1].map((index) => {
    const ctrl = renderer.xr.getController(index);
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, -0.095),
      new THREE.Vector3(0, 0, -3.5),
    ]);
    const lineMat = new THREE.LineBasicMaterial({
      color: index === 0 ? 0x00e5ff : 0xd4af37,
      transparent: true,
      opacity: 0.78,
    });
    const laser = new THREE.Line(lineGeo, lineMat);
    ctrl.userData = { index, laser, activeScreenHit: null };
    ctrl.add(laser);

    const grabKey = `ctrl:${index}`;

    ctrl.addEventListener('selectstart', () => {
      // Ignore synthetic controller selectstart when bare-hand pinch already handles this hand
      if (handRig && handRig.hands[index] && handRig.hands[index].bareActive) return;
      const hit = raycastController(ctrl);
      if (!hit) return;
      const ud = hit.object.userData || {};
      if (ud.kind === 'grabbar' && ud.panel) {
        beginXRGrab(grabKey, { isHand: false, ctrl }, ud.panel, hit.point);
        return;
      }
      if (ud.kind === 'grab-group' && ud.targetGroup) {
        beginXRGrab(grabKey, { isHand: false, ctrl }, ud.targetGroup, hit.point);
        return;
      }
      if (ud.kind === 'panel-btn' && ud.panel) {
        pulseHaptic(index, 0.35, 20);
        handlePanelBarAction(ud.panel, ud.action);
        return;
      }
      if (ud.kind === 'dock-btn') {
        pulseHaptic(index, 0.35, 20);
        handleDockAction(ud.action);
        return;
      }
      if ((ud.kind === 'kbd-key' || ud.kind === 'kbd-style') && spatialKeyboard3D) {
        spatialKeyboard3D.triggerByLaser(hit.object, index);
        return;
      }
      if (ud.kind === 'screen' && hit.uv) {
        ctrl.userData.activeScreenHit = ud.target || 'desktop';
        sendInput({
          type: 'mousedown',
          button: 'left',
          u: hit.uv.x,
          v: 1 - hit.uv.y,
          target: ud.target || 'desktop',
        });
      }
    });

    ctrl.addEventListener('selectend', () => {
      if (xrGrabs.has(grabKey)) {
        endXRGrab(grabKey);
        return;
      }
      if (ctrl.userData.activeScreenHit) {
        const hit = raycastController(ctrl);
        const target = ctrl.userData.activeScreenHit;
        ctrl.userData.activeScreenHit = null;
        if (hit && hit.uv && hit.object.userData?.kind === 'screen') {
          sendInput({ type: 'mouseup', button: 'left', u: hit.uv.x, v: 1 - hit.uv.y, target });
        } else {
          sendInput({ type: 'mouseup', button: 'left', target });
        }
      }
    });

    ctrl.addEventListener('squeezestart', () => {
      const hit = raycastController(ctrl);
      if (!hit) return;
      const ud = hit.object.userData || {};
      if (ud.panel) {
        beginXRGrab(grabKey, { isHand: false, ctrl }, ud.panel, hit.point);
      } else if (ud.targetGroup) {
        beginXRGrab(grabKey, { isHand: false, ctrl }, ud.targetGroup, hit.point);
      }
    });

    ctrl.addEventListener('squeezeend', () => {
      endXRGrab(grabKey);
    });

    scene.add(ctrl);
    return ctrl;
  });
}

let lastXRScrollTs = 0;
function pollXRInputs() {
  if (!renderer || !renderer.xr.isPresenting) return;
  const session = renderer.xr.getSession();
  const now = performance.now();
  const { pos: headPos } = getCurrentHeadTransform();

  // 1. Update 25-Joint WebXR Bare Hands + Controller Cyber-Hands + Direct Finger-Poke Tips
  const pokeTips = handRig ? handRig.update(headPos) : [];
  if (spatialKeyboard3D) spatialKeyboard3D.updatePokeAndSprings(pokeTips);
  if (spatialDock3D) spatialDock3D.checkDirectPoke(pokeTips);

  // 2. Two-Hand Pinch / Grip Resize
  if (twoHandGrab) {
    const gA = xrGrabs.get(twoHandGrab.keyA);
    const gB = xrGrabs.get(twoHandGrab.keyB);
    if (gA && gB) {
      const pA = getGrabSourceWorldPos(gA.source);
      const pB = getGrabSourceWorldPos(gB.source);
      const curDist = Math.max(0.08, pA.distanceTo(pB));
      twoHandGrab.panel.setScale(twoHandGrab.startScale * (curDist / twoHandGrab.startDist));
    }
  }

  // 3. Single-Hand 6DoF Screen/Keyboard/Dock Repositioning (works for BOTH Bare Hand Pinch & Controller Grip!)
  for (const [, grab] of xrGrabs.entries()) {
    const { origin, dir } = getGrabSourceRay(grab.source);
    const desired = origin.clone().addScaledVector(dir, grab.grabDist).add(grab.localOffset);
    grab.targetGroup.position.lerp(desired, 0.34);
    if (grab.panel) {
      grab.panel.faceViewerUpright(headPos);
    } else if (spatialKeyboard3D && grab.targetGroup === spatialKeyboard3D.group) {
      const dx = headPos.x - grab.targetGroup.position.x;
      const dz = headPos.z - grab.targetGroup.position.z;
      grab.targetGroup.rotation.order = 'YXZ';
      grab.targetGroup.rotation.y = Math.atan2(dx, dz);
      grab.targetGroup.rotation.x = -0.50;
    } else {
      grab.targetGroup.lookAt(headPos.x, headPos.y, headPos.z);
    }
  }

  // 4. Bare-Hand Aim Rays + Laser Raycasting + 90fps Reticle + Cursor Movement
  let reticlePlaced = false;

  if (handRig) {
    for (const h of handRig.getActiveBareHands()) {
      const grabKey = `hand:${h.index}`;
      if (xrGrabs.has(grabKey)) {
        handRig.updateHandRayVisual(h, xrGrabs.get(grabKey).grabDist, 0xf4d06f);
        continue;
      }
      const hit = raycastRay(h.aimOrigin, h.aimDir);
      if (hit) {
        const kind = hit.object.userData?.kind || 'screen';
        const col = kind === 'grabbar' || kind === 'grab-group'
          ? 0xf4d06f
          : kind === 'dock-btn' || kind === 'kbd-key' || kind === 'kbd-style' || kind === 'panel-btn'
            ? 0x34d399
            : 0x00e5ff;
        handRig.updateHandRayVisual(h, hit.distance, col);
        if (!reticlePlaced) {
          reticlePlaced = true;
          reticleMesh.visible = true;
          reticleMesh.position.copy(hit.point);
          reticleMesh.material.color.setHex(col);
          reticleMesh.lookAt(headPos);
        }
        if (kind === 'screen' && hit.uv && now - state.lastMoveSentTs > 16) {
          state.lastMoveSentTs = now;
          sendInput({ type: 'move', u: hit.uv.x, v: 1 - hit.uv.y, target: hit.object.userData.target || 'desktop' });
        }
      } else {
        handRig.updateHandRayVisual(h, 1.8, h.accentHex);
      }
    }
  }

  for (const ctrl of controllers) {
    const idx = ctrl.userData.index;
    const laser = ctrl.userData.laser;
    // Hide controller laser when bare hand tracking is active on this side
    if (handRig && handRig.hands[idx] && handRig.hands[idx].bareActive) {
      laser.visible = false;
      continue;
    }
    laser.visible = true;

    const grabKey = `ctrl:${idx}`;
    const isGrabbing = xrGrabs.has(grabKey);
    const hit = isGrabbing ? null : raycastController(ctrl);

    if (isGrabbing) {
      const g = xrGrabs.get(grabKey);
      laser.scale.set(1, 1, Math.max(0.18, g.grabDist / 3.5));
      laser.material.color.setHex(0xf4d06f);
      continue;
    }

    if (hit) {
      laser.scale.set(1, 1, Math.max(0.06, hit.distance / 3.5));
      const kind = hit.object.userData?.kind || 'screen';
      const col = kind === 'grabbar' || kind === 'grab-group'
        ? 0xf4d06f
        : kind === 'dock-btn' || kind === 'kbd-key' || kind === 'kbd-style' || kind === 'panel-btn'
          ? 0x34d399
          : 0x00e5ff;
      laser.material.color.setHex(col);

      if (!reticlePlaced) {
        reticlePlaced = true;
        reticleMesh.visible = true;
        reticleMesh.position.copy(hit.point);
        reticleMesh.material.color.setHex(col);
        reticleMesh.lookAt(headPos);
      }

      if (kind === 'screen' && hit.uv && now - state.lastMoveSentTs > 16) {
        state.lastMoveSentTs = now;
        sendInput({
          type: 'move',
          u: hit.uv.x,
          v: 1 - hit.uv.y,
          target: hit.object.userData.target || 'desktop',
        });
      }
    } else {
      laser.scale.set(1, 1, 1);
      laser.material.color.setHex(idx === 0 ? 0x00e5ff : 0xd4af37);
    }
  }
  if (!reticlePlaced && reticleMesh) reticleMesh.visible = false;

  // 5. Quest Gamepad Buttons & Thumbsticks
  if (session) {
    let srcIdx = 0;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      if (!gp) {
        srcIdx++;
        continue;
      }
      const grab = xrGrabs.get(`ctrl:${srcIdx}`);
      const axes = gp.axes || [];
      const stickX = axes.length >= 4 ? axes[2] : (axes[0] || 0);
      const stickY = axes.length >= 4 ? axes[3] : (axes[1] || 0);

      if (grab) {
        if (Math.abs(stickY) > 0.2) {
          grab.grabDist = Math.max(0.45, Math.min(3.6, grab.grabDist - stickY * 0.032));
        }
        if (grab.panel && Math.abs(stickX) > 0.25 && !twoHandGrab) {
          grab.panel.setScale(grab.panel.scaleFactor + stickX * 0.016);
        }
      } else if (now - lastXRScrollTs > 60 && (Math.abs(stickX) > 0.25 || Math.abs(stickY) > 0.25)) {
        lastXRScrollTs = now;
        sendInput({ type: 'scroll', dx: Math.abs(stickX) > 0.25 ? stickX * 2 : 0, dy: Math.abs(stickY) > 0.25 ? stickY * 3 : 0 });
      }

      const checkEdge = (bIdx) => {
        const key = `${srcIdx}:${bIdx}`;
        const pressed = Boolean(gp.buttons && gp.buttons[bIdx] && gp.buttons[bIdx].pressed);
        const was = Boolean(prevButtonStates.get(key));
        prevButtonStates.set(key, pressed);
        return pressed && !was;
      };
      if (checkEdge(4)) toggleKeyboardWithHead();
      if (checkEdge(5)) sendInput({ type: 'click', button: 'right' });
      if (checkEdge(3)) recenterWorkspaceToHead();
      srcIdx++;
    }
  }
}

function recenterWorkspaceToHead() {
  const mainPanel = state.panels.get('main');
  if (!mainPanel || !camera) return;

  if (renderer && renderer.xr.isPresenting) {
    const { pos: headPos, quat } = getCurrentHeadTransform();
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(quat);
    fwd.y = 0;
    if (fwd.lengthSq() < 0.001) fwd.set(0, 0, -1);
    fwd.normalize();

    mainPanel.group.position.copy(headPos).addScaledVector(fwd, state.distanceM);
    mainPanel.group.position.y = Math.max(1.0, headPos.y - 0.02);
    mainPanel.faceViewerUpright(headPos);

    if (spatialDock3D) {
      spatialDock3D.group.position.copy(headPos).addScaledVector(fwd, 1.15);
      spatialDock3D.group.position.y = Math.max(0.65, headPos.y - 0.52);
      spatialDock3D.group.lookAt(headPos.x, headPos.y, headPos.z);
    }
  } else {
    state.orbitYaw = 0;
    state.orbitPitch = 0.04;
    mainPanel.group.position.set(0, 1.48, -state.distanceM);
    mainPanel.group.rotation.set(0, 0, 0);
  }
  showToast('Workspace recentered');
}

function renderWebGLFrame() {
  if (!renderer || !scene || !camera) return;

  if (!renderer.xr.isPresenting) {
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    const orbitR = aspect < 0.75 ? 1.55 : aspect < 1.1 ? 1.08 : 0.65;
    camera.position.x = Math.sin(state.orbitYaw) * orbitR;
    camera.position.y = 1.48 + Math.sin(state.orbitPitch) * 0.45;
    camera.position.z = Math.cos(state.orbitYaw) * orbitR;
    camera.lookAt(0, 1.44, -state.distanceM);
    if (spatialKeyboard3D) spatialKeyboard3D.updatePokeAndSprings([]);
  } else {
    pollXRInputs();
  }

  for (const panel of state.panels.values()) {
    if (panel.texture && panel.frameReady) {
      panel.texture.needsUpdate = true;
      panel.frameReady = false;
    }
  }
  const mainPanel = state.panels.get('main');
  if (mainPanel && state.mainFrameReady) {
    mainPanel.texture.needsUpdate = true;
    state.mainFrameReady = false;
  }

  renderer.render(scene, camera);
}

/* ============================================================================
 * 1D. 2.5D CURVED SPATIAL CANVAS FALLBACK (Headless / No-WebGL Environments)
 * ============================================================================ */

let fallbackScreenRect = { x: 160, y: 110, w: 960, h: 540 };

function init2DFallback() {
  ctxFallback = canvasEl.getContext('2d');
  state.useWebGL = false;
  if (statEngine) statEngine.textContent = '2.5D Spatial';
  resizeCanvas();
  requestAnimationFrame(render2DFallbackFrame);
}

function render2DFallbackFrame() {
  if (!ctxFallback) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (canvasEl.width !== Math.round(vw * dpr) || canvasEl.height !== Math.round(vh * dpr)) {
    canvasEl.width = Math.round(vw * dpr);
    canvasEl.height = Math.round(vh * dpr);
  }

  const ctx = ctxFallback;
  ctx.save();
  ctx.scale(dpr, dpr);

  const bgGrad = ctx.createRadialGradient(vw * 0.5, vh * 0.44, 20, vw * 0.5, vh * 0.5, Math.max(vw, vh) * 0.72);
  bgGrad.addColorStop(0, '#101829');
  bgGrad.addColorStop(0.55, '#080B13');
  bgGrad.addColorStop(1, '#05060A');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, vw, vh);

  const scaleFactor = (state.screenInches / 96) * (1.8 / state.distanceM);
  const maxW = vw * (vw < 720 ? 0.92 : 0.74);
  const maxH = (vh - 190) * 0.82;
  let sw = Math.min(maxW, Math.max(300, maxW * Math.min(1.18, scaleFactor)));
  let sh = sw * (9 / 16);
  if (sh > maxH) {
    sh = maxH;
    sw = sh * (16 / 9);
  }
  const sx = (vw - sw) / 2 + state.orbitYaw * 70;
  const sy = Math.max(76, (vh - sh) / 2 - 18 + state.orbitPitch * 50);
  fallbackScreenRect = { x: sx, y: sy, w: sw, h: sh };

  const strips = 36;
  const curveAmp = (state.curveDeg / 85) * Math.min(26, sh * 0.08);
  const srcW = state.mainFrameCanvas.width;
  const srcH = state.mainFrameCanvas.height;
  for (let i = 0; i < strips; i++) {
    const t0 = i / strips;
    const tm = (i + 0.5) / strips;
    const arch = Math.cos((tm - 0.5) * Math.PI);
    const insetY = arch * curveAmp;
    ctx.drawImage(
      state.mainFrameCanvas,
      t0 * srcW, 0, srcW / strips, srcH,
      sx + t0 * sw, sy + insetY, sw / strips + 0.7, sh - insetY * 2
    );
  }

  ctx.strokeStyle = 'rgba(212, 175, 55, 0.85)';
  ctx.lineWidth = 2.2;
  ctx.strokeRect(sx, sy, sw, sh);

  const barW = Math.min(220, sw * 0.36);
  const barX = sx + (sw - barW) / 2;
  const barY = sy + sh + 12;
  ctx.fillStyle = '#141923';
  ctx.strokeStyle = '#D4AF37';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.roundRect(barX, barY, barW, 24, 12);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#F4D06F';
  ctx.font = 'bold 11px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('✥  GRAB & MOVE  •  −  +  ◠', barX + barW / 2, barY + 15);

  ctx.restore();
  requestAnimationFrame(render2DFallbackFrame);
}

/* ============================================================================
 * 2. MULTI-SCREEN FLOATING WINGS (TERMINAL, OPS, ZERO-BANDWIDTH SPLIT WINGS)
 * ============================================================================ */

function toggleWingScreen(target, title, accentHex, defaultPos) {
  const id = `wing:${target}`;
  if (state.panels.has(id)) {
    removeWingScreen(id);
    showToast(`Closed ${title}`);
    return;
  }

  const wCanvas = document.createElement('canvas');
  wCanvas.width = 1080;
  wCanvas.height = 720;
  const wCtx = wCanvas.getContext('2d');
  wCtx.fillStyle = '#0B0F1A';
  wCtx.fillRect(0, 0, wCanvas.width, wCanvas.height);
  wCtx.fillStyle = '#F4D06F';
  wCtx.font = 'bold 28px sans-serif';
  wCtx.fillText(`Connecting ${title}…`, 42, 74);

  const pos = defaultPos ? defaultPos.clone() : new THREE.Vector3(-1.45, 1.48, -1.45);
  if (renderer && renderer.xr.isPresenting && camera) {
    const { pos: head, quat } = getCurrentHeadTransform();
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(quat);
    fwd.y = 0;
    if (fwd.lengthSq() < 0.001) fwd.set(0, 0, -1);
    fwd.normalize();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const side = pos.x < 0 ? -1.15 : 1.15;
    pos.copy(head).addScaledVector(fwd, 1.45).addScaledVector(right, side);
    pos.y = Math.max(1.0, head.y);
  }

  let panel = null;
  if (state.useWebGL) {
    panel = new SpatialPanel({
      id,
      target,
      title,
      canvas: wCanvas,
      ctx: wCtx,
      widthM: 1.18,
      heightM: 0.72,
      curveDeg: 14,
      position: pos,
      closable: true,
      accentHex,
    });
    if (camera) panel.faceViewerUpright(getCurrentHeadTransform().pos);
    state.panels.set(id, panel);
  }

  // Split wings mirror the main 60fps H.264 stream with ZERO extra server bandwidth when H.264 is live!
  if (!(state.h264Active && (target === 'zoom:left' || target === 'zoom:right'))) {
    connectPanelStream(id, panel || { target, canvas: wCanvas, ctx: wCtx, frameReady: false });
  } else {
    mirrorH264ToSplitWings();
  }
  showToast(`Spawned 3D ${title} — Pinch or Grip to move!`);
}

function removeWingScreen(id) {
  const panel = state.panels.get(id);
  if (!panel) return;
  panel.dispose();
  state.panels.delete(id);
  if (id.startsWith('win:')) {
    state.satellites.delete(id.slice(4));
    renderWindowsList();
  }
}

function toggleSatelliteWindow(win) {
  const id = `win:${win.id}`;
  if (state.panels.has(id)) {
    removeWingScreen(id);
    state.satellites.delete(win.id);
    showToast(`Closed floating panel: ${win.app}`);
    renderWindowsList();
    return;
  }
  const side = state.satellites.size % 2 === 0 ? -1.45 : 1.45;
  const wCanvas = document.createElement('canvas');
  wCanvas.width = 1024;
  wCanvas.height = 640;
  const wCtx = wCanvas.getContext('2d');
  wCtx.fillStyle = '#0E1322';
  wCtx.fillRect(0, 0, wCanvas.width, wCanvas.height);
  wCtx.fillStyle = '#00E5FF';
  wCtx.font = 'bold 26px sans-serif';
  wCtx.fillText(win.title, 32, 64);

  const sat = { win, canvas: wCanvas, ctx: wCtx, ws: null, panel: null };
  if (state.useWebGL) {
    const panel = new SpatialPanel({
      id,
      target: `win:${win.id}`,
      title: win.app || 'Window',
      canvas: wCanvas,
      ctx: wCtx,
      widthM: 1.05,
      heightM: 0.65,
      curveDeg: 10,
      position: new THREE.Vector3(side, 1.48, -1.45),
      closable: true,
      accentHex: 0x00e5ff,
    });
    if (camera) panel.faceViewerUpright(getCurrentHeadTransform().pos);
    state.panels.set(id, panel);
    sat.panel = panel;
  }
  state.satellites.set(win.id, sat);
  connectPanelStream(id, sat.panel || { target: `win:${win.id}`, canvas: wCanvas, ctx: wCtx, frameReady: false });
  showToast(`Floating in 3D: ${win.app}`);
  renderWindowsList();
}

function connectPanelStream(panelId, panelObj) {
  if (!state.token || !panelObj) return;
  if (panelObj.ws) {
    try {
      panelObj.ws.close();
    } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const fps = panelObj.target === 'ops' || panelObj.target === 'terminal' ? 5 : 18;
  const url = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=${encodeURIComponent(panelObj.target)}&fps=${fps}&quality=82&scale=0.85&codec=jpeg`;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = async (ev) => {
    if (typeof ev.data === 'string') return;
    const ok = await decodeBinaryFrameToCanvas(ev.data, panelObj.canvas, panelObj.ctx);
    if (ok) panelObj.frameReady = true;
  };
  panelObj.ws = ws;
}

/* ============================================================================
 * 3. MAIN WEBSOCKET STREAM (60FPS H.264 WEBCODECS AUTO-UPGRADE + SNAPSHOT)
 * ============================================================================ */

async function fetchBootstrapSnapshot() {
  if (!state.token) return;
  try {
    const res = await fetch(`/api/snapshot?target=desktop&quality=86&scale=1.0&token=${encodeURIComponent(state.token)}`);
    if (!res.ok) return;
    const backend = res.headers.get('X-Capture-Backend') || '';
    const buf = await res.arrayBuffer();
    const ok = await decodeBinaryFrameToCanvas(buf, state.mainFrameCanvas, mainCtx2d);
    if (ok) {
      state.mainFrameReady = true;
      if (backend && !state.h264Active) setConnectionStatus(`Live · ${backend}`, 'live');
    }
  } catch {}
}

function ensureH264Decoder() {
  if (!state.h264Decoder && isWebCodecsH264Supported()) {
    state.h264Decoder = new H264StreamDecoder({
      canvas: state.mainFrameCanvas,
      ctx: mainCtx2d,
      onFrame: () => {
        state.h264Active = true;
        state.mainFrameReady = true;
        mirrorH264ToSplitWings();
        countRenderedFrame();
      },
      onStatus: (label) => {
        if (statEngine && state.useWebGL) statEngine.textContent = label.slice(0, 14);
      },
    });
  }
  return state.h264Decoder;
}

function connectStreams() {
  if (!state.token) return;
  disconnectStreams();
  fetchBootstrapSnapshot();
  ensureH264Decoder();

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const p = PRESETS[state.preset] || PRESETS.crisp;
  const codecParam = isWebCodecsH264Supported() ? 'auto' : 'jpeg';

  const streamUrl = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=desktop&fps=${p.fps}&quality=${p.quality}&scale=${p.scale}&codec=${codecParam}`;
  const sws = new WebSocket(streamUrl);
  sws.binaryType = 'arraybuffer';

  sws.onopen = () => {
    setConnectionStatus('Paired · Live Stream', 'live');
    pollCaptureStatus();
  };

  sws.onmessage = async (ev) => {
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'h264_config') {
          const dec = ensureH264Decoder();
          if (dec && dec.configure(msg)) {
            state.h264Active = true;
            setConnectionStatus(`60fps H.264 · ${msg.width}×${msg.height}`, 'live');
            if (spatialDock3D) spatialDock3D.setPipeWireActive(true);
            showToast(`60fps Hardware H.264 Active (${msg.width}×${msg.height})!`);
          }
        } else if (msg.type === 'mode_switch' && msg.codec === 'jpeg') {
          state.h264Active = false;
          if (state.h264Decoder) state.h264Decoder.reset();
          if (spatialDock3D) spatialDock3D.setPipeWireActive(false);
        }
      } catch {}
      return;
    }

    if (isZH26Packet(ev.data)) {
      const dec = ensureH264Decoder();
      if (dec) dec.feedPacket(ev.data);
      return;
    }

    const ok = await decodeBinaryFrameToCanvas(ev.data, state.mainFrameCanvas, mainCtx2d);
    if (!ok) return;
    state.mainFrameReady = true;
    countRenderedFrame();
  };

  sws.onclose = (ev) => {
    state.h264Active = false;
    if (state.h264Decoder) state.h264Decoder.reset();
    if (ev.code === 4401) {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      state.token = null;
      setConnectionStatus('PIN Required', 'error');
      openDrawer('wireless');
      return;
    }
    setConnectionStatus('Reconnecting…', 'error');
    if (state.token) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connectStreams, 2000);
    }
  };
  state.streamWs = sws;

  const inputUrl = `${proto}//${location.host}/ws/input?token=${encodeURIComponent(state.token)}`;
  const iws = new WebSocket(inputUrl);
  iws.onopen = () => sendPing();
  iws.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.type === 'pong' && typeof data.client_ts === 'number') {
        state.rttMs = Math.max(1, Math.round(performance.now() - data.client_ts));
        if (statRtt) statRtt.textContent = `${state.rttMs} ms`;
      }
    } catch {}
  };
  state.inputWs = iws;

  for (const [pid, panel] of state.panels.entries()) {
    if (pid !== 'main') connectPanelStream(pid, panel);
  }
}

function disconnectStreams() {
  clearTimeout(state.reconnectTimer);
  state.h264Active = false;
  if (state.h264Decoder) state.h264Decoder.reset();
  if (state.streamWs) {
    try {
      state.streamWs.onclose = null;
      state.streamWs.close();
    } catch {}
    state.streamWs = null;
  }
  if (state.inputWs) {
    try {
      state.inputWs.close();
    } catch {}
    state.inputWs = null;
  }
}

function sendPing() {
  if (state.inputWs && state.inputWs.readyState === WebSocket.OPEN) {
    state.inputWs.send(JSON.stringify({ type: 'ping', client_ts: performance.now() }));
  }
}
setInterval(sendPing, 3500);

function sendInput(payload) {
  if (!state.token) return;
  if (state.inputWs && state.inputWs.readyState === WebSocket.OPEN) {
    state.inputWs.send(JSON.stringify(payload));
    return;
  }
  fetch('/api/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

async function pollCaptureStatus() {
  try {
    const res = await fetch('/api/capture/status');
    if (!res.ok) return;
    const st = await res.json();
    state.captureStatus = st;
    const pw = st.pipewire || {};
    const note = document.getElementById('capture-backend-note');
    if (note) {
      note.textContent = `Capture: ${st.active_backend} | Encoder: ${pw.encoder || 'auto'} | Input: ${st.input_backend}${pw.active ? ` | ${pw.fps} fps` : ''}`;
    }
    if (spatialDock3D) spatialDock3D.setPipeWireActive(Boolean(pw.h264_active || pw.active));
    if (state.token && st.active_backend && !state.h264Active) {
      setConnectionStatus(`Live · ${st.active_backend}`, 'live');
    }
  } catch {}
}
setInterval(pollCaptureStatus, 5000);

async function triggerPipeWireUpgrade() {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch('/api/capture/pipewire/start', { method: 'POST', headers });
    const data = await res.json();
    if (data.ok) {
      showToast('Click "Share" ONCE on your desktop ScreenCast prompt → unlocks 60fps 1080p H.264 forever!');
      setTimeout(pollCaptureStatus, 2500);
      setTimeout(pollCaptureStatus, 6000);
    } else {
      showToast(data.error || 'PipeWire unavailable');
    }
  } catch {
    showToast('Could not trigger PipeWire portal');
  }
}

/* ============================================================================
 * 4. DESKTOP MOUSE RAYCASTING, GRAB-BAR DRAGGING & ORBIT CONTROL
 * ============================================================================ */

function getMouseRayHit(clientX, clientY) {
  if (state.useWebGL && raycaster && camera) {
    const rect = canvasEl.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(getAllInteractiveMeshes(), false);
    if (hits.length > 0) return hits[0];
    return null;
  }
  const r = fallbackScreenRect;
  if (clientX >= r.x && clientX <= r.x + r.w && clientY >= r.y && clientY <= r.y + r.h) {
    return {
      uv: { x: (clientX - r.x) / r.w, y: 1 - (clientY - r.y) / r.h },
      object: { userData: { kind: 'screen', target: 'desktop' } },
    };
  }
  return null;
}

canvasEl.addEventListener('pointerdown', (e) => {
  const hit = getMouseRayHit(e.clientX, e.clientY);
  if (!hit || state.orbitMode) {
    state.isDraggingOrbit = true;
    state.lastDragX = e.clientX;
    state.lastDragY = e.clientY;
    return;
  }
  const ud = hit.object.userData || {};
  if ((ud.kind === 'grabbar' || ud.kind === 'grab-group') && camera) {
    const targetGroup = ud.panel ? ud.panel.group : ud.targetGroup;
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion),
      hit.point
    );
    if (ud.panel) ud.panel.setGrabHighlight(true);
    state.desktopGrab = {
      panel: ud.panel || null,
      targetGroup,
      plane,
      offset: targetGroup.position.clone().sub(hit.point),
    };
    return;
  }
  if (ud.kind === 'panel-btn' && ud.panel) {
    handlePanelBarAction(ud.panel, ud.action);
    return;
  }
  if (ud.kind === 'dock-btn') {
    handleDockAction(ud.action);
    return;
  }
  if ((ud.kind === 'kbd-key' || ud.kind === 'kbd-style') && spatialKeyboard3D) {
    spatialKeyboard3D.triggerByLaser(hit.object, -1);
    return;
  }
  if (ud.kind === 'screen' && hit.uv) {
    const btn = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    sendInput({ type: 'click', button: btn, u: hit.uv.x, v: 1 - hit.uv.y, target: ud.target || 'desktop' });
  }
});

canvasEl.addEventListener('dblclick', (e) => {
  if (state.orbitMode) return;
  const hit = getMouseRayHit(e.clientX, e.clientY);
  if (hit && hit.uv && hit.object.userData?.kind === 'screen') {
    sendInput({ type: 'click', button: 'double', u: hit.uv.x, v: 1 - hit.uv.y, target: hit.object.userData.target || 'desktop' });
  }
});

canvasEl.addEventListener('contextmenu', (e) => e.preventDefault());

canvasEl.addEventListener('pointermove', (e) => {
  if (state.desktopGrab && raycaster && camera) {
    const rect = canvasEl.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, camera);
    const pt = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(state.desktopGrab.plane, pt)) {
      state.desktopGrab.targetGroup.position.copy(pt.add(state.desktopGrab.offset));
      if (state.desktopGrab.panel) state.desktopGrab.panel.faceViewerUpright(camera.position);
    }
    return;
  }

  if (state.isDraggingOrbit) {
    const dx = e.clientX - state.lastDragX;
    const dy = e.clientY - state.lastDragY;
    state.lastDragX = e.clientX;
    state.lastDragY = e.clientY;
    state.orbitYaw = Math.max(-0.9, Math.min(0.9, state.orbitYaw + dx * 0.0045));
    state.orbitPitch = Math.max(-0.45, Math.min(0.45, state.orbitPitch + dy * 0.0035));
    return;
  }

  if (state.orbitMode) return;
  const hit = getMouseRayHit(e.clientX, e.clientY);
  if (hit && hit.object.userData?.kind === 'screen' && hit.uv) {
    state.reticleUV = { u: hit.uv.x, v: 1 - hit.uv.y, active: true };
    if (reticleMesh && hit.point) {
      reticleMesh.visible = true;
      reticleMesh.position.copy(hit.point);
      reticleMesh.lookAt(camera.position);
    }
    const now = performance.now();
    if (now - state.lastMoveSentTs > 20) {
      state.lastMoveSentTs = now;
      sendInput({ type: 'move', u: hit.uv.x, v: 1 - hit.uv.y, target: hit.object.userData.target || 'desktop' });
    }
  } else {
    state.reticleUV.active = false;
    if (reticleMesh) reticleMesh.visible = false;
  }
});

window.addEventListener('pointerup', () => {
  state.isDraggingOrbit = false;
  if (state.desktopGrab) {
    if (state.desktopGrab.panel) state.desktopGrab.panel.setGrabHighlight(false);
    state.desktopGrab = null;
  }
});

canvasEl.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (state.orbitMode) {
      state.distanceM = Math.max(1.0, Math.min(3.2, state.distanceM + Math.sign(e.deltaY) * 0.1));
      const mainPanel = state.panels.get('main');
      if (mainPanel) mainPanel.group.position.z = -state.distanceM;
      return;
    }
    const dy = Math.sign(e.deltaY) * 2;
    const dx = Math.abs(e.deltaX) > 4 ? Math.sign(e.deltaX) * 2 : 0;
    sendInput({ type: 'scroll', dx, dy });
  },
  { passive: false }
);

/* ============================================================================
 * 5. WEBXR SESSION MANAGEMENT (1.4x SUPERSAMPLING + HAND TRACKING + MR/VR)
 * ============================================================================ */

async function startXRSession(mode) {
  if (!navigator.xr) {
    showToast('WebXR requires Meta Quest Browser over HTTPS — 3D preview active here.');
    openDrawer('wireless');
    return;
  }
  if (!state.useWebGL || !renderer) {
    showToast('WebGL hardware renderer required for immersive XR.');
    return;
  }
  try {
    const supported = await navigator.xr.isSessionSupported(mode);
    if (!supported) {
      showToast(mode === 'immersive-ar' ? 'Passthrough MR requires Meta Quest 3/3S Browser over HTTPS.' : 'Immersive VR headset not detected.');
      openDrawer('wireless');
      return;
    }

    const session = await navigator.xr.requestSession(mode, {
      optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'],
    });
    state.xrSession = session;
    state.xrMode = mode;

    // Supersample Quest 3S WebXR framebuffer for razor-sharp coding text!
    if (typeof renderer.xr.setFramebufferScaleFactor === 'function') {
      try {
        renderer.xr.setFramebufferScaleFactor(1.4);
      } catch {}
    }

    if (mode === 'immersive-ar') {
      scene.background = null;
      renderer.setClearAlpha(0);
      if (studioFloor) studioFloor.visible = false;
      if (studioRing) studioRing.visible = false;
    } else {
      scene.background = new THREE.Color(0x07080d);
      renderer.setClearAlpha(1);
      if (studioFloor) studioFloor.visible = true;
      if (studioRing) studioRing.visible = true;
    }

    if (spatialDock3D) spatialDock3D.group.visible = true;

    session.addEventListener('end', () => {
      state.xrSession = null;
      state.xrMode = null;
      xrGrabs.clear();
      twoHandGrab = null;
      handScreenDrag.clear();
      scene.background = new THREE.Color(0x07080d);
      renderer.setClearAlpha(1);
      if (studioFloor) studioFloor.visible = true;
      if (studioRing) studioRing.visible = true;
      if (spatialDock3D) spatialDock3D.group.visible = false;
      if (spatialKeyboard3D) spatialKeyboard3D.group.visible = false;
      showToast('Exited XR session');
    });

    await renderer.xr.setSession(session);
    setTimeout(recenterWorkspaceToHead, 350);
    showToast(mode === 'immersive-ar' ? 'Passthrough MR Active — Hands & 60fps ready!' : 'Immersive VR Active — Hands & 60fps ready!');
  } catch (err) {
    showToast(`XR start blocked: ${err.message || 'HTTPS headset required'}`);
  }
}

/* ============================================================================
 * 6. PAIRING (SAVED TOKEN), WINDOWS, TERMINAL & DRAWER CONTROLS
 * ============================================================================ */

async function loadInfoAndPair() {
  try {
    const res = await fetch('/api/info');
    state.info = await res.json();
    renderWirelessUrls();
    pollCaptureStatus();

    const savedToken = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (savedToken) {
      const check = await fetch(`/api/snapshot?target=desktop&scale=0.5&token=${encodeURIComponent(savedToken)}`);
      if (check.ok) {
        state.token = savedToken;
        try {
          const buf = await check.arrayBuffer();
          const ok = await decodeBinaryFrameToCanvas(buf, state.mainFrameCanvas, mainCtx2d);
          if (ok) state.mainFrameReady = true;
        } catch {}
        document.getElementById('pair-status').textContent = 'Resumed paired Quest session cleanly!';
        connectStreams();
        loadWindows();
        return;
      }
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }

    if (state.info?.pairing?.auto_local_available) {
      const pairRes = await fetch('/api/pair/local', { method: 'POST' });
      if (pairRes.ok) {
        const data = await pairRes.json();
        state.token = data.token;
        document.getElementById('pair-status').textContent = 'Paired via local loopback session.';
        connectStreams();
        loadWindows();
        return;
      }
    }

    setConnectionStatus('PIN Required', '');
    openDrawer('wireless');
  } catch {
    setConnectionStatus('Bridge Offline', 'error');
  }
}

function renderWirelessUrls() {
  const container = document.getElementById('url-list');
  if (!container) return;
  container.innerHTML = '';
  const urls = state.info?.urls || {};
  const entries = [];
  for (const u of urls.tailscale || []) entries.push({ label: 'Tailscale', url: u });
  for (const u of urls.lan || []) entries.push({ label: 'Wi-Fi', url: u });
  if (entries.length === 0 && urls.local) entries.push({ label: 'Local', url: urls.local });

  for (const item of entries) {
    const row = document.createElement('div');
    row.className = 'url-item';
    const span = document.createElement('span');
    span.textContent = `${item.label}: ${item.url}`;
    const btn = document.createElement('button');
    btn.className = 'btn btn-ghost btn-sm';
    btn.type = 'button';
    btn.textContent = 'Copy';
    btn.addEventListener('click', () => {
      navigator.clipboard?.writeText(item.url).catch(() => {});
      showToast(`Copied ${item.label} URL`);
    });
    row.append(span, btn);
    container.appendChild(row);
  }
}

async function pairWithPin() {
  const pin = document.getElementById('pin-input').value.trim();
  if (pin.length < 4) {
    showToast('Enter the 6-digit PIN from your host terminal');
    return;
  }
  const res = await fetch('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin }),
  });
  if (!res.ok) {
    setConnectionStatus('Invalid PIN', 'error');
    document.getElementById('pair-status').textContent = 'PIN rejected. Check host terminal.';
    showToast('Invalid 6-digit pairing PIN');
    return;
  }
  const data = await res.json();
  state.token = data.token;
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
  } catch {}
  document.getElementById('pair-status').textContent = 'Paired! Tap Passthrough MR or Enter VR.';
  showToast('Unlocked — tap Passthrough MR or Enter VR!');
  closeDrawer();
  connectStreams();
  loadWindows();
}

async function loadWindows() {
  try {
    const res = await fetch('/api/windows');
    const data = await res.json();
    state.windows = data.windows || [];
    const lbl = document.getElementById('win-count-label');
    if (lbl) lbl.textContent = `${state.windows.length} host windows (${data.live_x11 ? 'Live X11/XWayland' : 'Wayland Session'})`;
    renderWindowsList();
  } catch {}
}

function renderWindowsList() {
  const list = document.getElementById('windows-list');
  if (!list) return;
  list.innerHTML = '';
  for (const win of state.windows) {
    const card = document.createElement('div');
    card.className = `win-card${win.active ? ' active' : ''}`;
    const head = document.createElement('div');
    head.className = 'win-head';
    head.innerHTML = `<span class="win-app"></span><span class="win-geom"></span>`;
    head.querySelector('.win-app').textContent = win.app;
    head.querySelector('.win-geom').textContent = `${win.width}×${win.height}`;
    const title = document.createElement('div');
    title.className = 'win-title';
    title.textContent = win.title;
    const actions = document.createElement('div');
    actions.className = 'win-actions';
    const floatBtn = document.createElement('button');
    floatBtn.type = 'button';
    const isFloated = state.satellites.has(win.id);
    floatBtn.className = `btn btn-sm ${isFloated ? 'btn-cyan' : 'btn-gold'}`;
    floatBtn.textContent = isFloated ? 'Unfloat' : '+ Float in 3D';
    floatBtn.addEventListener('click', () => toggleSatelliteWindow(win));
    actions.appendChild(floatBtn);
    for (const [act, label] of [['focus', 'Focus'], ['snap-left', 'Snap L'], ['snap-right', 'Snap R'], ['maximize', 'Max']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-ghost btn-sm';
      b.textContent = label;
      b.addEventListener('click', () => runWindowAction(win.id, act));
      actions.appendChild(b);
    }
    card.append(head, title, actions);
    list.appendChild(card);
  }
}

async function runWindowAction(windowId, action) {
  if (!state.token) return showToast('Unlock session PIN first');
  const res = await fetch('/api/window/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ window_id: windowId, action }),
  });
  if (res.ok) {
    showToast(`Window: ${action}`);
    loadWindows();
  }
}

async function runHostTerminalCmd() {
  const input = document.getElementById('term-cmd-input');
  const cmd = (input?.value || '').trim();
  if (!cmd) return;
  if (!state.token) return showToast('Unlock session PIN first');
  if (!state.panels.has('wing:terminal')) {
    toggleWingScreen('terminal', 'Live Terminal', 0x00e5ff, new THREE.Vector3(-1.45, 1.46, -1.42));
  }
  input.value = '';
  const res = await fetch('/api/terminal/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ command: cmd }),
  });
  if (res.ok) showToast(`Ran: ${cmd}`);
}

function buildVirtualKeyboard() {
  const kbd = document.getElementById('virtual-kbd');
  if (!kbd) return;
  const rows = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '/'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', '.', '-', '_'],
  ];
  for (const row of rows) {
    const rEl = document.createElement('div');
    rEl.className = 'kbd-row';
    for (const ch of row) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kbd-key';
      btn.textContent = ch;
      btn.addEventListener('click', () => sendInput({ type: 'type', text: ch }));
      rEl.appendChild(btn);
    }
    kbd.appendChild(rEl);
  }
  const bottom = document.createElement('div');
  bottom.className = 'kbd-row';
  const spaceBtn = document.createElement('button');
  spaceBtn.type = 'button';
  spaceBtn.className = 'kbd-key wide';
  spaceBtn.textContent = 'SPACE';
  spaceBtn.addEventListener('click', () => sendInput({ type: 'key', key: 'space' }));
  const enterBtn = document.createElement('button');
  enterBtn.type = 'button';
  enterBtn.className = 'kbd-key';
  enterBtn.textContent = 'ENTER';
  enterBtn.addEventListener('click', () => sendInput({ type: 'key', key: 'Return' }));
  const bkspBtn = document.createElement('button');
  bkspBtn.type = 'button';
  bkspBtn.className = 'kbd-key';
  bkspBtn.textContent = '⌫';
  bkspBtn.addEventListener('click', () => sendInput({ type: 'key', key: 'BackSpace' }));
  bottom.append(spaceBtn, bkspBtn, enterBtn);
  kbd.appendChild(bottom);
}

/* ============================================================================
 * 7. DRAWERS & UI EVENT WIRING
 * ============================================================================ */

const DRAWER_TITLES = {
  windows: '3D Wing Screens & Host Windows',
  spatial: '60fps H.264 Capture, Ergonomics & Clipboard',
  keyboard: '3D Touchable Keyboard & Shortcuts',
  wireless: 'Wireless Quest Pairing',
};

function openDrawer(name) {
  if (state.activeDrawer === name && !drawerEl.hidden) {
    closeDrawer();
    return;
  }
  state.activeDrawer = name;
  drawerEl.hidden = false;
  drawerTitleEl.textContent = DRAWER_TITLES[name] || 'Controls';
  document.querySelectorAll('.drawer-panel').forEach((p) => {
    p.hidden = p.id !== `panel-${name}`;
  });
  document.querySelectorAll('.dock-btn[data-drawer]').forEach((b) => {
    b.classList.toggle('active', b.dataset.drawer === name);
  });
  if (name === 'windows') loadWindows();
  if (name === 'spatial') pollCaptureStatus();
}

function closeDrawer() {
  state.activeDrawer = null;
  drawerEl.hidden = true;
  document.querySelectorAll('.dock-btn[data-drawer]').forEach((b) => b.classList.remove('active'));
}

function resizeCanvas() {
  if (state.useWebGL && renderer && camera) {
    updateCameraFovForViewport();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
}
window.addEventListener('resize', resizeCanvas);

document.querySelectorAll('.dock-btn[data-drawer]').forEach((btn) => {
  btn.addEventListener('click', () => openDrawer(btn.dataset.drawer));
});
document.getElementById('drawer-close')?.addEventListener('click', closeDrawer);
document.getElementById('btn-pair')?.addEventListener('click', pairWithPin);
document.getElementById('pin-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') pairWithPin();
});
document.getElementById('btn-refresh-windows')?.addEventListener('click', loadWindows);
document.getElementById('btn-enter-vr')?.addEventListener('click', () => startXRSession('immersive-vr'));
document.getElementById('btn-enter-ar')?.addEventListener('click', () => startXRSession('immersive-ar'));

document.getElementById('btn-spawn-terminal')?.addEventListener('click', () =>
  toggleWingScreen('terminal', 'Live Terminal', 0x00e5ff, new THREE.Vector3(-1.45, 1.46, -1.42))
);
document.getElementById('btn-spawn-ops')?.addEventListener('click', () =>
  toggleWingScreen('ops', 'Ops Monitor', 0x34d399, new THREE.Vector3(1.45, 1.46, -1.42))
);
document.getElementById('btn-spawn-left')?.addEventListener('click', () =>
  toggleWingScreen('zoom:left', 'Left Wing', 0x38bdf8, new THREE.Vector3(-1.5, 1.48, -1.35))
);
document.getElementById('btn-spawn-right')?.addEventListener('click', () =>
  toggleWingScreen('zoom:right', 'Right Wing', 0xf4d06f, new THREE.Vector3(1.5, 1.48, -1.35))
);
document.getElementById('btn-toggle-vrkbd')?.addEventListener('click', () => toggleKeyboardWithHead());
document.getElementById('btn-toggle-vrkbd-2')?.addEventListener('click', () => toggleKeyboardWithHead());
document.getElementById('btn-pipewire-start')?.addEventListener('click', triggerPipeWireUpgrade);
document.getElementById('btn-term-run')?.addEventListener('click', runHostTerminalCmd);
document.getElementById('term-cmd-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runHostTerminalCmd();
});

document.getElementById('btn-mode-toggle')?.addEventListener('click', () => {
  state.orbitMode = !state.orbitMode;
  canvasEl.classList.toggle('orbit-mode', state.orbitMode);
  document.getElementById('mode-label').textContent = state.orbitMode ? 'Orbit View' : 'Ray Control';
  stageHintText.textContent = state.orbitMode
    ? 'Drag anywhere to orbit 3D view • Scroll wheel adjusts distance'
    : '60fps H.264 • Bare Hands & 3D Touch Keys • Grip/Pinch: Move';
});

document.getElementById('slider-curve')?.addEventListener('input', (e) => {
  state.curveDeg = Number(e.target.value);
  document.getElementById('val-curve').textContent = `${state.curveDeg}°`;
  const mainPanel = state.panels.get('main');
  if (mainPanel) {
    mainPanel.curveDeg = state.curveDeg;
    mainPanel.rebuildGeometry();
  }
});

document.getElementById('slider-scale')?.addEventListener('input', (e) => {
  state.screenInches = Number(e.target.value);
  document.getElementById('val-scale').textContent = `${state.screenInches}"`;
  if (statScale) statScale.textContent = `${state.screenInches}"`;
  const mainPanel = state.panels.get('main');
  if (mainPanel) mainPanel.setScale(state.screenInches / 96);
});

document.getElementById('slider-dist')?.addEventListener('input', (e) => {
  state.distanceM = Number(e.target.value) / 100;
  document.getElementById('val-dist').textContent = `${state.distanceM.toFixed(1)}m`;
  const mainPanel = state.panels.get('main');
  if (mainPanel) mainPanel.group.position.z = -state.distanceM;
});

document.getElementById('btn-recenter')?.addEventListener('click', recenterWorkspaceToHead);

document.getElementById('btn-clear-floats')?.addEventListener('click', () => {
  for (const pid of Array.from(state.panels.keys())) {
    if (pid !== 'main') removeWingScreen(pid);
  }
  showToast('Closed all extra 3D wing screens');
});

document.querySelectorAll('.btn-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.preset;
    state.preset = key;
    document.querySelectorAll('.btn-preset').forEach((b) => b.classList.toggle('active', b === btn));
    const cfg = PRESETS[key];
    if (state.streamWs && state.streamWs.readyState === WebSocket.OPEN) {
      state.streamWs.send(JSON.stringify(cfg));
    }
    showToast(`Stream preset: ${btn.textContent}`);
  });
});

document.getElementById('btn-clip-pull')?.addEventListener('click', async () => {
  if (!state.token) return showToast('Unlock session PIN first');
  const res = await fetch('/api/clipboard', { headers: { Authorization: `Bearer ${state.token}` } });
  if (res.ok) {
    const data = await res.json();
    document.getElementById('clip-text').value = data.text || '';
    showToast('Pulled host clipboard');
  }
});

document.getElementById('btn-clip-push')?.addEventListener('click', async () => {
  if (!state.token) return showToast('Unlock session PIN first');
  const text = document.getElementById('clip-text').value;
  const res = await fetch('/api/clipboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ text }),
  });
  if (res.ok) showToast('Pushed text to host clipboard');
});

document.getElementById('btn-send-text')?.addEventListener('click', () => {
  const input = document.getElementById('type-input');
  const txt = input.value;
  if (!txt) return;
  sendInput({ type: 'type', text: txt });
  input.value = '';
  showToast('Sent text to laptop');
});

document.getElementById('type-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('btn-send-text')?.click();
});

document.querySelectorAll('.key-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    sendInput({ type: 'key', key: btn.dataset.key });
    showToast(`Sent ${btn.textContent}`);
  });
});

document.getElementById('btn-sol-tip')?.addEventListener('click', (e) => {
  const addr = e.currentTarget.dataset.sol;
  navigator.clipboard?.writeText(addr).catch(() => {});
  showToast('Copied Solana tip address');
});

// Boot sequence: start pairing/info fetch immediately so network overlaps with WebGL init
buildVirtualKeyboard();
loadInfoAndPair();
if (!tryInitWebGL()) {
  init2DFallback();
}
const initialDrawer = new URLSearchParams(window.location.search).get('drawer');
if (initialDrawer && Object.prototype.hasOwnProperty.call(DRAWER_TITLES, initialDrawer)) {
  openDrawer(initialDrawer);
}
