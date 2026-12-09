/**
 * Zoth Spatial Desk v2.0 — True 6DoF Grabbable Multi-Screen WebXR Virtual Desktop.
 *
 * - Real live KDE Wayland desktop video (PipeWire 30fps + zero-prompt Spectacle Live)
 * - Sub-millisecond native Linux uinput Wayland mouse, drag, scroll & keyboard
 * - Every 3D screen (Main + Floating Wings) has a glowing Gold Grab Bar + Grip-anywhere 6DoF grab,
 *   smooth head-facing placement, Thumbstick depth/scale control, and two-hand pinch/grip scaling
 * - Floating In-VR 3D Diegetic Spatial Dock & 3D Grabbable Spatial Keyboard clickable inside
 *   BOTH Meta Quest 3S Passthrough MR (immersive-ar) and Studio Void (immersive-vr)
 * - Zero-error 2.5D curved-screen spatial canvas fallback in headless environments.
 */

import * as THREE from '/static/vendor/three.module.js';

const TOKEN_STORAGE_KEY = 'zoth_vr_desk_token_v2';

const PRESETS = {
  'low-latency': { fps: 30, quality: 60, scale: 0.68 },
  'crisp': { fps: 24, quality: 78, scale: 0.85 },
  'saver': { fps: 12, quality: 55, scale: 0.55 },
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
  mainFrameCanvas: document.createElement('canvas'),
  mainFrameReady: false,
  reticleUV: { u: 0.5, v: 0.5, active: false },
  panels: new Map(), // id -> SpatialPanel (includes 'main' + wings)
  satellites: new Map(), // legacy alias for windows UI compatibility
  orbitYaw: 0,
  orbitPitch: 0.04,
  isDraggingOrbit: false,
  desktopGrab: null, // { panel, plane, offset }
  lastDragX: 0,
  lastDragY: 0,
  lastMoveSentTs: 0,
  useWebGL: false,
  xrSession: null,
  xrMode: null,
  kbdShift: false,
};

state.mainFrameCanvas.width = 1280;
state.mainFrameCanvas.height = 720;
const mainCtx2d = state.mainFrameCanvas.getContext('2d');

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
  mainCtx2d.strokeStyle = 'rgba(212, 175, 55, 0.25)';
  mainCtx2d.lineWidth = 2;
  for (let x = 0; x < w; x += 64) {
    mainCtx2d.beginPath();
    mainCtx2d.moveTo(x, 0);
    mainCtx2d.lineTo(x, h);
    mainCtx2d.stroke();
  }
  mainCtx2d.fillStyle = '#F3F1EA';
  mainCtx2d.font = 'bold 34px sans-serif';
  mainCtx2d.textAlign = 'center';
  mainCtx2d.fillText('Zoth Spatial Desk v2.0 — Ready to Stream', w / 2, h / 2 - 14);
  mainCtx2d.fillStyle = '#D4AF37';
  mainCtx2d.font = '20px monospace';
  mainCtx2d.fillText('Unlock with 6-digit PIN in Wireless drawer • Hold Grip to move screens', w / 2, h / 2 + 26);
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
      // Fall through to HTMLImageElement decoder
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

// Active per-controller 6DoF grab state
const xrGrabs = new Map(); // ctrlIndex -> { panel, grabDist, localOffset, startScale }
let twoHandGrab = null; // { panel, startHandDist, startScale }
const prevButtonStates = new Map(); // `${idx}:${btnIdx}` -> boolean

function createCurvedScreenGeometry(widthM, heightM, curveDeg) {
  const segX = 56;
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
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

/**
 * SpatialPanel — Independent 6DoF movable, resizable, curvable 3D screen
 * with Apple-Vision-Pro-style Gold Grab Bar and inline size/curve/close pills.
 */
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
    this.targetPos = position.clone();

    this.group = new THREE.Group();
    this.group.position.copy(position);
    this.group.userData = { panelId: id };

    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;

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

    // Main Apple-Vision-Pro-style Gold Grab Pill Bar
    const barW = Math.min(0.62, Math.max(0.36, this.baseWidthM * 0.32));
    const barH = 0.068;
    const barTex = makePillButtonTexture(`✥  ${this.title.slice(0, 16)}`, '#151923', '#F4D06F', '#D4AF37', 380, 72);
    const barGeo = new THREE.PlaneGeometry(barW, barH);
    const barMat = new THREE.MeshBasicMaterial({ map: barTex, transparent: true, side: THREE.DoubleSide });
    this.grabBarMesh = new THREE.Mesh(barGeo, barMat);
    this.grabBarMesh.userData = { kind: 'grabbar', panel: this };
    this.handleGroup.add(this.grabBarMesh);

    // Inline tactile pills flanking the Grab Bar: [-] [+] [Curve] [X]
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
    // Keep screen level horizontally while gently pitching toward the viewer's eyes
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
 * 1B. FLOATING IN-VR 3D DIEGETIC DOCK & 3D GRABBABLE SPATIAL KEYBOARD
 * ============================================================================ */

class SpatialDock3D {
  constructor() {
    this.group = new THREE.Group();
    this.group.position.set(0, 0.86, -1.35);
    this.group.rotation.x = -0.32;
    this.buttons = [];
    this.grabBar = null;
    this.build();
    if (scene) scene.add(this.group);
  }

  build() {
    const items = [
      { id: 'terminal', label: '+ Terminal', bg: '#131D2E', fg: '#F4D06F', bd: '#D4AF37' },
      { id: 'ops', label: '+ Ops HUD', bg: '#0E202B', fg: '#38BDF8', bd: '#0284C7' },
      { id: 'split', label: '+ Split Wings', bg: '#131D2E', fg: '#E2E8F0', bd: '#475569' },
      { id: 'keyboard', label: '⌨ 3D Keys', bg: '#122620', fg: '#34D399', bd: '#059669' },
      { id: 'recenter', label: '⌖ Recenter', bg: '#1A1C26', fg: '#F5F5F2', bd: '#64748B' },
      { id: 'pipewire', label: '⚡ 30fps PW', bg: '#1B1810', fg: '#FBBF24', bd: '#D97706' },
      { id: 'exit', label: '✕ Exit XR', bg: '#261216', fg: '#F87171', bd: '#991B1B' },
    ];

    const btnW = 0.21;
    const btnH = 0.068;
    const gap = 0.016;
    const totalW = items.length * btnW + (items.length - 1) * gap;

    // Translucent obsidian dock backing plate
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(totalW + 0.07, btnH + 0.055),
      new THREE.MeshBasicMaterial({ color: 0x090c14, transparent: true, opacity: 0.86, side: THREE.DoubleSide })
    );
    plate.position.z = -0.008;
    this.group.add(plate);

    items.forEach((it, idx) => {
      const tex = makePillButtonTexture(it.label, it.bg, it.fg, it.bd, 230, 74);
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(btnW, btnH),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
      );
      const x = -totalW / 2 + btnW / 2 + idx * (btnW + gap);
      mesh.position.set(x, 0, 0);
      mesh.userData = { kind: 'dock-btn', action: it.id, dock: this };
      this.group.add(mesh);
      this.buttons.push(mesh);
    });

    // Mini grab bar under the dock so user can reposition dock anywhere in VR
    const gTex = makePillButtonTexture('✥ Move Dock', '#121620', '#D4AF37', '#665218', 220, 56);
    this.grabBar = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.044),
      new THREE.MeshBasicMaterial({ map: gTex, transparent: true, side: THREE.DoubleSide })
    );
    this.grabBar.position.set(0, -btnH / 2 - 0.042, 0);
    this.grabBar.userData = { kind: 'grab-group', targetGroup: this.group, label: 'Spatial Dock' };
    this.group.add(this.grabBar);
  }

  getInteractiveMeshes() {
    return this.group.visible ? [...this.buttons, this.grabBar] : [];
  }
}

class SpatialKeyboard3D {
  constructor() {
    this.group = new THREE.Group();
    this.group.position.set(0, 1.04, -1.02);
    this.group.rotation.x = -0.45;
    this.group.visible = false;
    this.keyMeshes = [];
    this.grabBar = null;
    this.build();
    if (scene) scene.add(this.group);
  }

  build() {
    while (this.group.children.length > 0) this.group.remove(this.group.children[0]);
    this.keyMeshes = [];

    const rows = [
      [
        { l: 'Esc', k: 'Escape', w: 1.2 },
        { l: '1', t: '1' }, { l: '2', t: '2' }, { l: '3', t: '3' }, { l: '4', t: '4' },
        { l: '5', t: '5' }, { l: '6', t: '6' }, { l: '7', t: '7' }, { l: '8', t: '8' },
        { l: '9', t: '9' }, { l: '0', t: '0' }, { l: '-', t: '-' }, { l: '⌫', k: 'BackSpace', w: 1.5 },
      ],
      [
        { l: 'Tab', k: 'Tab', w: 1.2 },
        { l: 'q', t: 'q' }, { l: 'w', t: 'w' }, { l: 'e', t: 'e' }, { l: 'r', t: 'r' },
        { l: 't', t: 't' }, { l: 'y', t: 'y' }, { l: 'u', t: 'u' }, { l: 'i', t: 'i' },
        { l: 'o', t: 'o' }, { l: 'p', t: 'p' }, { l: '/', t: '/' }, { l: 'Enter', k: 'Return', w: 1.5 },
      ],
      [
        { l: 'Shift', action: 'shift', w: 1.4 },
        { l: 'a', t: 'a' }, { l: 's', t: 's' }, { l: 'd', t: 'd' }, { l: 'f', t: 'f' },
        { l: 'g', t: 'g' }, { l: 'h', t: 'h' }, { l: 'j', t: 'j' }, { l: 'k', t: 'k' },
        { l: 'l', t: 'l' }, { l: '.', t: '.' }, { l: ':', t: ':' }, { l: '↑', k: 'Up', w: 1.1 },
      ],
      [
        { l: 'Ctrl+C', k: 'ctrl+c', w: 1.5 },
        { l: 'z', t: 'z' }, { l: 'x', t: 'x' }, { l: 'c', t: 'c' }, { l: 'v', t: 'v' },
        { l: 'b', t: 'b' }, { l: 'n', t: 'n' }, { l: 'm', t: 'm' }, { l: '_', t: '_' },
        { l: '←', k: 'Left' }, { l: '↓', k: 'Down' }, { l: '→', k: 'Right' },
      ],
      [
        { l: 'Super', k: 'Super_L', w: 1.5 },
        { l: 'Alt+Tab', k: 'alt+Tab', w: 1.7 },
        { l: 'SPACE', k: 'space', w: 5.0 },
        { l: 'Ctrl+V', k: 'ctrl+v', w: 1.6 },
        { l: 'Close', action: 'close', w: 1.6 },
      ],
    ];

    const unit = 0.068;
    const gap = 0.008;
    const rowH = 0.062;
    const boardW = 14.2 * unit;
    const boardH = rows.length * (rowH + gap) + 0.06;

    const back = new THREE.Mesh(
      new THREE.PlaneGeometry(boardW + 0.06, boardH),
      new THREE.MeshBasicMaterial({ color: 0x090c14, transparent: true, opacity: 0.92, side: THREE.DoubleSide })
    );
    back.position.z = -0.008;
    this.group.add(back);

    const border = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(boardW + 0.06, boardH)),
      new THREE.LineBasicMaterial({ color: 0xd4af37 })
    );
    border.position.z = -0.005;
    this.group.add(border);

    rows.forEach((row, rIdx) => {
      const totalUnits = row.reduce((acc, k) => acc + (k.w || 1), 0);
      const rowW = totalUnits * unit + (row.length - 1) * gap;
      let cursorX = -rowW / 2;
      const y = boardH / 2 - 0.055 - rIdx * (rowH + gap);

      for (const spec of row) {
        const kw = (spec.w || 1) * unit;
        const displayLabel = spec.t && state.kbdShift ? spec.t.toUpperCase() : spec.l;
        const isSpecial = Boolean(spec.k || spec.action);
        const bg = spec.action === 'shift' && state.kbdShift
          ? '#D4AF37'
          : spec.action === 'close'
            ? '#2A1215'
            : isSpecial
              ? '#142033'
              : '#101521';
        const fg = spec.action === 'shift' && state.kbdShift ? '#080B0A' : isSpecial ? '#F4D06F' : '#F5F5F2';
        const bd = isSpecial ? '#5E4B16' : '#2B364E';
        const tex = makePillButtonTexture(displayLabel, bg, fg, bd, Math.round(kw * 1400), 82);
        const mesh = new THREE.Mesh(
          new THREE.PlaneGeometry(kw, rowH),
          new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
        );
        mesh.position.set(cursorX + kw / 2, y, 0);
        mesh.userData = { kind: 'kbd-key', spec, label: displayLabel };
        this.group.add(mesh);
        this.keyMeshes.push(mesh);
        cursorX += kw + gap;
      }
    });

    const gTex = makePillButtonTexture('✥ Grab Keyboard', '#141923', '#D4AF37', '#D4AF37', 260, 56);
    this.grabBar = new THREE.Mesh(
      new THREE.PlaneGeometry(0.32, 0.048),
      new THREE.MeshBasicMaterial({ map: gTex, transparent: true, side: THREE.DoubleSide })
    );
    this.grabBar.position.set(0, -boardH / 2 - 0.04, 0);
    this.grabBar.userData = { kind: 'grab-group', targetGroup: this.group, label: 'VR Keyboard' };
    this.group.add(this.grabBar);
  }

  toggle(forceState) {
    this.group.visible = typeof forceState === 'boolean' ? forceState : !this.group.visible;
    if (this.group.visible && camera) {
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
      fwd.y = 0;
      if (fwd.lengthSq() < 0.001) fwd.set(0, 0, -1);
      fwd.normalize();
      this.group.position.copy(camera.position).addScaledVector(fwd, 0.92);
      this.group.position.y = Math.max(0.75, camera.position.y - 0.36);
      this.group.lookAt(camera.position.x, camera.position.y, camera.position.z);
    }
    showToast(this.group.visible ? '3D VR Keyboard Opened' : '3D VR Keyboard Hidden');
  }

  getInteractiveMeshes() {
    return this.group.visible ? [...this.keyMeshes, this.grabBar] : [];
  }
}

/* ============================================================================
 * 1C. WEBGL / WEBXR BOOTSTRAP & 6DOF GRAB / RAYCASTING LOOP
 * ============================================================================ */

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

  camera = new THREE.PerspectiveCamera(54, window.innerWidth / window.innerHeight, 0.08, 60);
  camera.position.set(0, 1.48, 0.35);

  scene.add(new THREE.HemisphereLight(0xeef6ff, 0x1a1e2e, 0.95));
  const rim = new THREE.DirectionalLight(0xd4af37, 0.85);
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

  // Create main grabbable curved desktop panel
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

  // Floating 3D Diegetic Dock & 3D Grabbable Keyboard (shown during XR, and toggleable in preview)
  spatialDock3D = new SpatialDock3D();
  spatialDock3D.group.visible = false; // Visible immediately on Enter VR / Passthrough MR
  spatialKeyboard3D = new SpatialKeyboard3D();

  // Glowing reticle dot
  reticleMesh = new THREE.Mesh(
    new THREE.RingGeometry(0.011, 0.02, 32),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, side: THREE.DoubleSide, transparent: true, opacity: 0.95, depthTest: false })
  );
  reticleMesh.visible = false;
  reticleMesh.renderOrder = 15;
  scene.add(reticleMesh);

  raycaster = new THREE.Raycaster();
  setupXRControllers();

  state.useWebGL = true;
  updateCameraFovForViewport();
  if (statEngine) statEngine.textContent = 'WebGL / XR';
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

function raycastController(ctrl) {
  const { origin, dir } = getControllerRay(ctrl);
  raycaster.ray.origin.copy(origin);
  raycaster.ray.direction.copy(dir);
  const hits = raycaster.intersectObjects(getAllInteractiveMeshes(), false);
  return hits.length > 0 ? hits[0] : null;
}

function beginXRGrab(ctrlIdx, ctrl, panelOrGroup, hitPoint) {
  const { origin, dir } = getControllerRay(ctrl);
  const targetObj = panelOrGroup instanceof SpatialPanel ? panelOrGroup.group : panelOrGroup;
  const grabDist = Math.max(0.55, Math.min(3.8, origin.distanceTo(hitPoint)));
  const rayTip = origin.clone().addScaledVector(dir, grabDist);
  const localOffset = targetObj.position.clone().sub(rayTip);

  if (panelOrGroup instanceof SpatialPanel) {
    panelOrGroup.setGrabHighlight(true);
  }
  xrGrabs.set(ctrlIdx, {
    panel: panelOrGroup instanceof SpatialPanel ? panelOrGroup : null,
    targetGroup: targetObj,
    grabDist,
    localOffset,
  });

  // Detect two-hand pinch/grip scaling if BOTH controllers grab the same SpatialPanel
  if (panelOrGroup instanceof SpatialPanel && xrGrabs.size === 2) {
    const g0 = xrGrabs.get(0);
    const g1 = xrGrabs.get(1);
    if (g0 && g1 && g0.panel === g1.panel) {
      const p0 = new THREE.Vector3().setFromMatrixPosition(controllers[0].matrixWorld);
      const p1 = new THREE.Vector3().setFromMatrixPosition(controllers[1].matrixWorld);
      twoHandGrab = {
        panel: g0.panel,
        startHandDist: Math.max(0.08, p0.distanceTo(p1)),
        startScale: g0.panel.scaleFactor,
      };
    }
  }
}

function endXRGrab(ctrlIdx) {
  const g = xrGrabs.get(ctrlIdx);
  if (!g) return;
  xrGrabs.delete(ctrlIdx);
  if (twoHandGrab && g.panel === twoHandGrab.panel) {
    twoHandGrab = null;
  }
  if (g.panel) {
    const stillHeld = Array.from(xrGrabs.values()).some((x) => x.panel === g.panel);
    if (!stillHeld) g.panel.setGrabHighlight(false);
  }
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
    if (spatialKeyboard3D) spatialKeyboard3D.toggle();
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

function handleSpatialKeyTap(spec) {
  if (spec.action === 'close') {
    if (spatialKeyboard3D) spatialKeyboard3D.toggle(false);
    return;
  }
  if (spec.action === 'shift') {
    state.kbdShift = !state.kbdShift;
    if (spatialKeyboard3D) spatialKeyboard3D.build();
    return;
  }
  if (spec.k) {
    sendInput({ type: 'key', key: spec.k });
  } else if (spec.t) {
    const ch = state.kbdShift ? spec.t.toUpperCase() : spec.t;
    sendInput({ type: 'type', text: ch });
    if (state.kbdShift) {
      state.kbdShift = false;
      if (spatialKeyboard3D) spatialKeyboard3D.build();
    }
  }
}

function setupXRControllers() {
  if (!renderer || !scene) return;
  controllers = [0, 1].map((index) => {
    const ctrl = renderer.xr.getController(index);
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, -3.5),
    ]);
    const lineMat = new THREE.LineBasicMaterial({
      color: index === 0 ? 0x00e5ff : 0xd4af37,
      transparent: true,
      opacity: 0.85,
    });
    const laser = new THREE.Line(lineGeo, lineMat);
    ctrl.userData = { index, laser, activeScreenHit: null };
    ctrl.add(laser);

    // TRIGGER PRESS: Click screen, OR grab Gold Grab Bar, OR tap Dock / 3D Keyboard!
    ctrl.addEventListener('selectstart', () => {
      const hit = raycastController(ctrl);
      if (!hit) return;
      const ud = hit.object.userData || {};
      if (ud.kind === 'grabbar' && ud.panel) {
        beginXRGrab(index, ctrl, ud.panel, hit.point);
        return;
      }
      if (ud.kind === 'grab-group' && ud.targetGroup) {
        beginXRGrab(index, ctrl, ud.targetGroup, hit.point);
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
      if (ud.kind === 'kbd-key' && ud.spec) {
        handleSpatialKeyTap(ud.spec);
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
      if (xrGrabs.has(index)) {
        endXRGrab(index);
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

    // GRIP (SQUEEZE) ANYWHERE ON A SCREEN: Instant 6DoF Grab & Move!
    ctrl.addEventListener('squeezestart', () => {
      const hit = raycastController(ctrl);
      if (!hit) return;
      const ud = hit.object.userData || {};
      if (ud.panel) {
        beginXRGrab(index, ctrl, ud.panel, hit.point);
      } else if (ud.targetGroup) {
        beginXRGrab(index, ctrl, ud.targetGroup, hit.point);
      }
    });

    ctrl.addEventListener('squeezeend', () => {
      endXRGrab(index);
    });

    scene.add(ctrl);
    return ctrl;
  });
}

let lastXRScrollTs = 0;
function pollXRControllers() {
  if (!renderer || !renderer.xr.isPresenting) return;
  const session = renderer.xr.getSession();
  const now = performance.now();
  const xrCam = renderer.xr.getCamera(camera);
  const headPos = new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld);

  // 1. Two-Hand Pinch / Grip Resize
  if (twoHandGrab && controllers.length >= 2) {
    const p0 = new THREE.Vector3().setFromMatrixPosition(controllers[0].matrixWorld);
    const p1 = new THREE.Vector3().setFromMatrixPosition(controllers[1].matrixWorld);
    const curDist = Math.max(0.08, p0.distanceTo(p1));
    const ratio = curDist / twoHandGrab.startHandDist;
    twoHandGrab.panel.setScale(twoHandGrab.startScale * ratio);
  }

  // 2. Single-Hand 6DoF Screen Repositioning (smoothly damped + stays upright facing viewer!)
  for (const [ctrlIdx, grab] of xrGrabs.entries()) {
    const ctrl = controllers[ctrlIdx];
    if (!ctrl) continue;
    const { origin, dir } = getControllerRay(ctrl);
    const desired = origin.clone().addScaledVector(dir, grab.grabDist).add(grab.localOffset);
    grab.targetGroup.position.lerp(desired, 0.32);
    if (grab.panel) {
      grab.panel.faceViewerUpright(headPos);
    } else {
      grab.targetGroup.lookAt(headPos.x, headPos.y, headPos.z);
    }
  }

  // 3. Laser Raycasting, Dynamic Beam Length, Reticle & Cursor Movement
  let reticlePlaced = false;
  for (const ctrl of controllers) {
    const idx = ctrl.userData.index;
    const laser = ctrl.userData.laser;
    const isGrabbing = xrGrabs.has(idx);
    const hit = isGrabbing ? null : raycastController(ctrl);

    if (isGrabbing) {
      const g = xrGrabs.get(idx);
      laser.scale.set(1, 1, Math.max(0.2, g.grabDist / 3.5));
      laser.material.color.setHex(0xf4d06f);
      continue;
    }

    if (hit) {
      laser.scale.set(1, 1, Math.max(0.08, hit.distance / 3.5));
      const kind = hit.object.userData?.kind || 'screen';
      const col = kind === 'grabbar' || kind === 'grab-group'
        ? 0xf4d06f
        : kind === 'dock-btn' || kind === 'kbd-key' || kind === 'panel-btn'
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

      if (kind === 'screen' && hit.uv && now - state.lastMoveSentTs > 22) {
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

  // 4. Quest Gamepad Buttons & Thumbsticks
  if (session) {
    let srcIdx = 0;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      if (!gp) {
        srcIdx++;
        continue;
      }
      const grab = xrGrabs.get(srcIdx);
      const axes = gp.axes || [];
      const stickX = axes.length >= 4 ? axes[2] : (axes[0] || 0);
      const stickY = axes.length >= 4 ? axes[3] : (axes[1] || 0);

      // While grabbing: Thumbstick Up/Down adjusts depth, Left/Right resizes!
      if (grab) {
        if (Math.abs(stickY) > 0.2) {
          grab.grabDist = Math.max(0.65, Math.min(3.6, grab.grabDist - stickY * 0.032));
        }
        if (grab.panel && Math.abs(stickX) > 0.25 && !twoHandGrab) {
          grab.panel.setScale(grab.panel.scaleFactor + stickX * 0.016);
        }
      } else if (now - lastXRScrollTs > 70 && (Math.abs(stickX) > 0.25 || Math.abs(stickY) > 0.25)) {
        lastXRScrollTs = now;
        sendInput({ type: 'scroll', dx: Math.abs(stickX) > 0.25 ? stickX * 2 : 0, dy: Math.abs(stickY) > 0.25 ? stickY * 3 : 0 });
      }

      // Face buttons: A/X (btn 4) toggles 3D Keyboard; B/Y (btn 5) Right-Clicks; Stick Press (btn 3) Recenters!
      const checkEdge = (bIdx) => {
        const key = `${srcIdx}:${bIdx}`;
        const pressed = Boolean(gp.buttons && gp.buttons[bIdx] && gp.buttons[bIdx].pressed);
        const was = Boolean(prevButtonStates.get(key));
        prevButtonStates.set(key, pressed);
        return pressed && !was;
      };
      if (checkEdge(4) && spatialKeyboard3D) {
        spatialKeyboard3D.toggle();
      }
      if (checkEdge(5)) {
        sendInput({ type: 'click', button: 'right' });
      }
      if (checkEdge(3)) {
        recenterWorkspaceToHead();
      }
      srcIdx++;
    }
  }
}

function recenterWorkspaceToHead() {
  const mainPanel = state.panels.get('main');
  if (!mainPanel || !camera) return;

  if (renderer && renderer.xr.isPresenting) {
    const xrCam = renderer.xr.getCamera(camera);
    const headPos = new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(xrCam.quaternion);
    fwd.y = 0;
    if (fwd.lengthSq() < 0.001) fwd.set(0, 0, -1);
    fwd.normalize();

    mainPanel.group.position.copy(headPos).addScaledVector(fwd, state.distanceM);
    mainPanel.group.position.y = Math.max(1.0, headPos.y - 0.02);
    mainPanel.faceViewerUpright(headPos);

    if (spatialDock3D) {
      spatialDock3D.group.position.copy(headPos).addScaledVector(fwd, 1.25);
      spatialDock3D.group.position.y = Math.max(0.65, headPos.y - 0.56);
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
  } else {
    pollXRControllers();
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

  // Vision-Pro-style Gold Grab Pill Bar under screen in 2.5D preview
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
 * 2. MULTI-SCREEN FLOATING WINGS (TERMINAL, OPS, SPLIT WINGS, HOST WINDOWS)
 * ============================================================================ */

function toggleWingScreen(target, title, accentHex, defaultPos) {
  const id = `wing:${target}`;
  if (state.panels.has(id)) {
    removeWingScreen(id);
    showToast(`Closed ${title}`);
    return;
  }

  const wCanvas = document.createElement('canvas');
  wCanvas.width = 1040;
  wCanvas.height = 620;
  const wCtx = wCanvas.getContext('2d');
  wCtx.fillStyle = '#0B0F1A';
  wCtx.fillRect(0, 0, 1040, 620);
  wCtx.fillStyle = '#F4D06F';
  wCtx.font = 'bold 28px sans-serif';
  wCtx.fillText(`Connecting ${title}…`, 42, 74);

  const pos = defaultPos ? defaultPos.clone() : new THREE.Vector3(-1.45, 1.48, -1.45);
  if (renderer && renderer.xr.isPresenting && camera) {
    const xrCam = renderer.xr.getCamera(camera);
    const head = new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(xrCam.quaternion);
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
    if (camera) panel.faceViewerUpright(camera.position);
    state.panels.set(id, panel);
  }

  connectPanelStream(id, panel || { target, canvas: wCanvas, ctx: wCtx, frameReady: false });
  showToast(`Spawned 3D ${title} — Hold Grip to move it!`);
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
  wCanvas.width = 960;
  wCanvas.height = 600;
  const wCtx = wCanvas.getContext('2d');
  wCtx.fillStyle = '#0E1322';
  wCtx.fillRect(0, 0, 960, 600);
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
    if (camera) panel.faceViewerUpright(camera.position);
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
  const fps = panelObj.target === 'ops' || panelObj.target === 'terminal' ? 5 : 14;
  const url = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=${encodeURIComponent(panelObj.target)}&fps=${fps}&quality=70&scale=0.72`;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = async (ev) => {
    const ok = await decodeBinaryFrameToCanvas(ev.data, panelObj.canvas, panelObj.ctx);
    if (ok) panelObj.frameReady = true;
  };
  panelObj.ws = ws;
}

/* ============================================================================
 * 3. MAIN WEBSOCKET STREAM, SNAPSHOT BOOTSTRAP & AUTO-RECONNECT
 * ============================================================================ */

async function fetchBootstrapSnapshot() {
  if (!state.token) return;
  try {
    const res = await fetch(`/api/snapshot?target=desktop&quality=76&scale=0.78&token=${encodeURIComponent(state.token)}`);
    if (!res.ok) return;
    const backend = res.headers.get('X-Capture-Backend') || '';
    const buf = await res.arrayBuffer();
    const ok = await decodeBinaryFrameToCanvas(buf, state.mainFrameCanvas, mainCtx2d);
    if (ok) {
      state.mainFrameReady = true;
      if (backend) setConnectionStatus(`Live · ${backend}`, 'live');
    }
  } catch {}
}

function connectStreams() {
  if (!state.token) return;
  disconnectStreams();
  fetchBootstrapSnapshot();

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const p = PRESETS[state.preset] || PRESETS.crisp;

  const streamUrl = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=desktop&fps=${p.fps}&quality=${p.quality}&scale=${p.scale}`;
  const sws = new WebSocket(streamUrl);
  sws.binaryType = 'arraybuffer';

  sws.onopen = () => {
    setConnectionStatus('Paired · Live Stream', 'live');
    pollCaptureStatus();
  };

  sws.onmessage = async (ev) => {
    const ok = await decodeBinaryFrameToCanvas(ev.data, state.mainFrameCanvas, mainCtx2d);
    if (!ok) return;
    state.mainFrameReady = true;
    state.fpsCount++;
    const now = performance.now();
    if (now - state.fpsLastTs >= 1000) {
      state.measuredFps = Math.round((state.fpsCount * 1000) / (now - state.fpsLastTs));
      if (statFps) statFps.textContent = String(state.measuredFps);
      state.fpsCount = 0;
      state.fpsLastTs = now;
    }
  };

  sws.onclose = (ev) => {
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
      state.reconnectTimer = setTimeout(connectStreams, 2200);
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

  // Reconnect floating wings
  for (const [pid, panel] of state.panels.entries()) {
    if (pid !== 'main') connectPanelStream(pid, panel);
  }
}

function disconnectStreams() {
  clearTimeout(state.reconnectTimer);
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
    const note = document.getElementById('capture-backend-note');
    if (note) {
      const pw = st.pipewire || {};
      note.textContent = `Capture: ${st.active_backend} | Input: ${st.input_backend}${pw.active ? ` | PipeWire ${pw.fps} fps` : ''}`;
    }
    if (state.token && st.active_backend) {
      setConnectionStatus(`Live · ${st.active_backend}`, 'live');
    }
  } catch {}
}
setInterval(pollCaptureStatus, 6000);

async function triggerPipeWireUpgrade() {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch('/api/capture/pipewire/start', { method: 'POST', headers });
    const data = await res.json();
    if (data.ok) {
      showToast('Approve KDE "Share Screen" on your laptop once for 30fps PipeWire!');
      setTimeout(pollCaptureStatus, 3000);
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
  if (ud.kind === 'kbd-key' && ud.spec) {
    handleSpatialKeyTap(ud.spec);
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
    if (now - state.lastMoveSentTs > 28) {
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
 * 5. WEBXR SESSION MANAGEMENT (ENTER VR & QUEST 3S PASSTHROUGH MR)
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

    // Show floating 3D Diegetic Spatial Dock inside VR / Passthrough MR!
    if (spatialDock3D) spatialDock3D.group.visible = true;

    session.addEventListener('end', () => {
      state.xrSession = null;
      state.xrMode = null;
      xrGrabs.clear();
      twoHandGrab = null;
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
    showToast(mode === 'immersive-ar' ? 'Passthrough MR Active — Hold Grip to grab screens!' : 'Immersive VR Active — Hold Grip to grab screens!');
  } catch (err) {
    showToast(`XR start blocked: ${err.message || 'HTTPS headset required'}`);
  }
}

/* ============================================================================
 * 6. PAIRING (WITH SAVED TOKEN), WINDOWS, TERMINAL & DRAWER CONTROLS
 * ============================================================================ */

async function loadInfoAndPair() {
  try {
    const res = await fetch('/api/info');
    state.info = await res.json();
    renderWirelessUrls();
    pollCaptureStatus();

    // 1. Try previously saved pairing token first (zero PIN friction on Quest reload!)
    const savedToken = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (savedToken) {
      const check = await fetch(`/api/snapshot?target=desktop&scale=0.35&token=${encodeURIComponent(savedToken)}`);
      if (check.ok) {
        state.token = savedToken;
        document.getElementById('pair-status').textContent = 'Resumed paired Quest session cleanly!';
        connectStreams();
        loadWindows();
        return;
      }
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }

    // 2. Auto-pair smoothly on local loopback preview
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
  document.getElementById('pair-status').textContent = 'Paired cleanly! Streaming real live host display.';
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
  spatial: 'Capture Engine, Ergonomics & Clipboard',
  keyboard: 'Keyboard & Dev Shortcuts',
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
document.getElementById('btn-toggle-vrkbd')?.addEventListener('click', () => spatialKeyboard3D?.toggle());
document.getElementById('btn-toggle-vrkbd-2')?.addEventListener('click', () => spatialKeyboard3D?.toggle());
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
    : 'Drag Gold Grab Bar to move screens • Click screen to control • Hold Grip in VR';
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

// Boot sequence
buildVirtualKeyboard();
if (!tryInitWebGL()) {
  init2DFallback();
}
loadInfoAndPair();
