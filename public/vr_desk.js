/**
 * Zoth Spatial Desk — WebXR Curved Virtual Desktop & Multi-Window Spatial Workstation.
 *
 * Uses vendored offline Three.js (/static/vendor/three.module.js) for full WebGL + WebXR
 * (immersive-vr & Meta Quest Passthrough immersive-ar), with a seamless 2.5D curved-screen
 * spatial canvas fallback when WebGL is disabled in headless environments (zero console errors).
 */

import * as THREE from '/static/vendor/three.module.js';

const PRESETS = {
  'low-latency': { fps: 50, quality: 58, scale: 0.65 },
  'crisp': { fps: 30, quality: 78, scale: 0.85 },
  'saver': { fps: 15, quality: 52, scale: 0.55 },
};

const state = {
  token: null,
  info: null,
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
  mainFrameCanvas: document.createElement('canvas'),
  mainFrameReady: false,
  reticleUV: { u: 0.5, v: 0.5, active: false },
  satellites: new Map(), // winId -> { win, canvas, ws, mesh, frameReady, slot }
  orbitYaw: 0,
  orbitPitch: 0.04,
  isDraggingOrbit: false,
  lastDragX: 0,
  lastDragY: 0,
  lastMoveSentTs: 0,
  useWebGL: false,
  xrSession: null,
  xrMode: null,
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
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2600);
}

function setConnectionStatus(label, mode) {
  connLabel.textContent = label;
  connDot.classList.remove('live', 'error');
  if (mode === 'live') connDot.classList.add('live');
  if (mode === 'error') connDot.classList.add('error');
}

function drawBootstrapPlaceholder() {
  if (!mainCtx2d) return;
  const w = state.mainFrameCanvas.width;
  const h = state.mainFrameCanvas.height;
  mainCtx2d.fillStyle = '#090C14';
  mainCtx2d.fillRect(0, 0, w, h);
  mainCtx2d.strokeStyle = 'rgba(212, 175, 55, 0.28)';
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
  mainCtx2d.fillText('Zoth Spatial Desk — Wireless Stream Ready', w / 2, h / 2 - 14);
  mainCtx2d.fillStyle = '#D4AF37';
  mainCtx2d.font = '20px monospace';
  mainCtx2d.fillText('Enter 6-digit PIN in Wireless drawer to stream host display', w / 2, h / 2 + 26);
}
drawBootstrapPlaceholder();

/* ============================================================================
 * 1. THREE.JS WEBGL / WEBXR ENGINE + ZERO-ERROR 2.5D SPATIAL FALLBACK
 * ============================================================================ */

let renderer = null;
let scene = null;
let camera = null;
let screenGroup = null;
let mainScreenMesh = null;
let mainBezelMesh = null;
let mainTexture = null;
let reticleMesh = null;
let studioFloor = null;
let studioRing = null;
let raycaster = null;
let controllers = [];
let ctxFallback = null;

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
  // Flip inward so viewer sits at center of curvature looking at the concave inner screen
  // (scaling X by -1 already orients UVs left-to-right from the interior vantage point)
  geom.scale(-1, 1, 1);
  geom.translate(0, 0, radius);
  geom.computeVertexNormals();
  return geom;
}

function tryInitWebGL() {
  // Pre-check WebGL context cleanly so Three.js never logs console.error in headless --disable-gpu
  let gl = null;
  try {
    gl =
      canvasEl.getContext('webgl2', { antialias: true, alpha: true, powerPreference: 'high-performance' }) ||
      canvasEl.getContext('webgl', { antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch {
    gl = null;
  }
  if (!gl) {
    return false;
  }

  try {
    renderer = new THREE.WebGLRenderer({
      canvas: canvasEl,
      context: gl,
      antialias: true,
      alpha: true,
    });
  } catch {
    return false;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.xr.enabled = true;
  renderer.setClearColor(0x07080d, 1);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x07080d);

  camera = new THREE.PerspectiveCamera(56, window.innerWidth / window.innerHeight, 0.1, 60);
  camera.position.set(0, 1.48, 0.35);

  const hemi = new THREE.HemisphereLight(0xeef6ff, 0x1a1e2e, 0.9);
  scene.add(hemi);
  const rim = new THREE.DirectionalLight(0xd4af37, 0.8);
  rim.position.set(2.5, 4.0, 2.0);
  scene.add(rim);

  // Subtle architectural obsidian floor grid (hidden during Quest Passthrough AR)
  studioFloor = new THREE.GridHelper(18, 36, 0xd4af37, 0x162033);
  studioFloor.position.y = 0;
  scene.add(studioFloor);

  const ringGeo = new THREE.RingGeometry(1.55, 1.59, 96);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.32,
  });
  studioRing = new THREE.Mesh(ringGeo, ringMat);
  studioRing.rotation.x = -Math.PI / 2;
  studioRing.position.y = 0.005;
  scene.add(studioRing);

  // Curved spatial workstation group
  screenGroup = new THREE.Group();
  screenGroup.position.set(0, 1.48, -state.distanceM);
  scene.add(screenGroup);

  mainTexture = new THREE.CanvasTexture(state.mainFrameCanvas);
  mainTexture.colorSpace = THREE.SRGBColorSpace;
  mainTexture.minFilter = THREE.LinearFilter;
  mainTexture.magFilter = THREE.LinearFilter;

  raycaster = new THREE.Raycaster();
  setupXRControllers();

  state.useWebGL = true;
  buildMainCurvedScreen();
  updateCameraFovForViewport();
  statEngine.textContent = 'WebGL / XR';
  renderer.setAnimationLoop(renderWebGLFrame);
  return true;
}

function updateCameraFovForViewport() {
  if (!camera) return;
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  // Widen vertical FOV on narrow portrait viewports so the full curved ultrawide screen stays framed
  if (aspect < 0.75) {
    camera.fov = 76;
  } else if (aspect < 1.1) {
    camera.fov = 64;
  } else {
    camera.fov = 50;
  }
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}

function buildMainCurvedScreen() {
  if (!state.useWebGL || !screenGroup) return;
  if (mainScreenMesh) {
    mainScreenMesh.geometry.dispose();
    screenGroup.remove(mainScreenMesh);
  }
  if (mainBezelMesh) {
    mainBezelMesh.geometry.dispose();
    screenGroup.remove(mainBezelMesh);
  }

  const diagM = state.screenInches * 0.0254;
  const aspect = 16 / 9;
  const heightM = diagM / Math.sqrt(aspect * aspect + 1);
  const widthM = heightM * aspect;

  const geom = createCurvedScreenGeometry(widthM, heightM, state.curveDeg);
  const mat = new THREE.MeshBasicMaterial({
    map: mainTexture,
    side: THREE.DoubleSide,
  });
  mainScreenMesh = new THREE.Mesh(geom, mat);
  mainScreenMesh.userData = { target: 'desktop' };
  screenGroup.add(mainScreenMesh);

  const bezelGeom = createCurvedScreenGeometry(widthM + 0.06, heightM + 0.06, state.curveDeg);
  const bezelMat = new THREE.MeshBasicMaterial({
    color: 0xd4af37,
    wireframe: false,
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
  });
  mainBezelMesh = new THREE.Mesh(bezelGeom, bezelMat);
  mainBezelMesh.position.z = -0.02;
  screenGroup.add(mainBezelMesh);

  // Add glowing reticle mesh once if not yet added
  if (!reticleMesh) {
    const retGeo = new THREE.RingGeometry(0.014, 0.024, 32);
    const retMat = new THREE.MeshBasicMaterial({
      color: 0xd4af37,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    });
    reticleMesh = new THREE.Mesh(retGeo, retMat);
    reticleMesh.visible = false;
    reticleMesh.renderOrder = 10;
    scene.add(reticleMesh);
  }

  screenGroup.position.set(0, 1.48, -state.distanceM);
  layoutSatellitesWebGL();
}

function setupXRControllers() {
  if (!renderer || !scene) return;
  controllers = [0, 1].map((index) => {
    const ctrl = renderer.xr.getController(index);
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, -4.5),
    ]);
    const lineMat = new THREE.LineBasicMaterial({
      color: index === 0 ? 0x00e5ff : 0xd4af37,
      transparent: true,
      opacity: 0.78,
    });
    const laser = new THREE.Line(lineGeo, lineMat);
    ctrl.add(laser);

    ctrl.addEventListener('selectstart', () => handleXRControllerAction(ctrl, 'mousedown', 'left'));
    ctrl.addEventListener('selectend', () => handleXRControllerAction(ctrl, 'mouseup', 'left'));
    ctrl.addEventListener('squeezestart', () => handleXRControllerAction(ctrl, 'click', 'right'));
    scene.add(ctrl);
    return ctrl;
  });
}

function getInteractiveMeshes() {
  const list = [];
  if (mainScreenMesh) list.push(mainScreenMesh);
  for (const sat of state.satellites.values()) {
    if (sat.mesh) list.push(sat.mesh);
  }
  return list;
}

function raycastController(ctrl) {
  const tempMatrix = new THREE.Matrix4().identity().extractRotation(ctrl.matrixWorld);
  raycaster.ray.origin.setFromMatrixPosition(ctrl.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tempMatrix);
  const hits = raycaster.intersectObjects(getInteractiveMeshes(), false);
  return hits.length > 0 ? hits[0] : null;
}

function handleXRControllerAction(ctrl, type, button) {
  const hit = raycastController(ctrl);
  if (!hit || !hit.uv) return;
  sendInput({
    type,
    button,
    u: hit.uv.x,
    v: 1 - hit.uv.y,
    target: hit.object.userData.target || 'desktop',
  });
}

let lastXRScrollTs = 0;
function pollXRControllers() {
  if (!renderer || !renderer.xr.isPresenting) return;
  const session = renderer.xr.getSession();
  const now = performance.now();

  for (const ctrl of controllers) {
    const hit = raycastController(ctrl);
    if (hit && hit.uv) {
      reticleMesh.visible = true;
      reticleMesh.position.copy(hit.point);
      reticleMesh.lookAt(camera.position);
      if (now - state.lastMoveSentTs > 20) {
        state.lastMoveSentTs = now;
        sendInput({
          type: 'move',
          u: hit.uv.x,
          v: 1 - hit.uv.y,
          target: hit.object.userData.target || 'desktop',
        });
      }
      break;
    }
  }

  // Thumbstick scroll on Quest controllers
  if (session && now - lastXRScrollTs > 75) {
    for (const src of session.inputSources) {
      const axes = src.gamepad?.axes;
      if (axes && axes.length >= 4) {
        const ax = Math.abs(axes[2]) > 0.25 ? axes[2] * 2 : 0;
        const ay = Math.abs(axes[3]) > 0.25 ? axes[3] * 3 : 0;
        if (ax !== 0 || ay !== 0) {
          lastXRScrollTs = now;
          sendInput({ type: 'scroll', dx: ax, dy: ay });
          break;
        }
      }
    }
  }
}

function renderWebGLFrame() {
  if (!renderer || !scene || !camera) return;

  if (!renderer.xr.isPresenting) {
    // Smooth orbital desktop preview camera framing the full curved screen cleanly
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    const baseZ = aspect < 0.75 ? 1.55 : aspect < 1.1 ? 1.05 : 0.62;
    const orbitR = baseZ;
    camera.position.x = Math.sin(state.orbitYaw) * orbitR;
    camera.position.y = 1.48 + Math.sin(state.orbitPitch) * 0.45;
    camera.position.z = Math.cos(state.orbitYaw) * orbitR;
    camera.lookAt(0, 1.46, -state.distanceM);
  } else {
    pollXRControllers();
  }

  if (mainTexture && state.mainFrameReady) {
    mainTexture.needsUpdate = true;
    state.mainFrameReady = false;
  }
  for (const sat of state.satellites.values()) {
    if (sat.texture && sat.frameReady) {
      sat.texture.needsUpdate = true;
      sat.frameReady = false;
    }
  }

  renderer.render(scene, camera);
}

/* ============================================================================
 * 1B. 2.5D CURVED SPATIAL CANVAS FALLBACK (Headless / No-WebGL Environments)
 * ============================================================================ */

let fallbackScreenRect = { x: 160, y: 110, w: 960, h: 540 };

function init2DFallback() {
  ctxFallback = canvasEl.getContext('2d');
  state.useWebGL = false;
  statEngine.textContent = '2.5D Spatial';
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

  // Obsidian studio backdrop
  const bgGrad = ctx.createRadialGradient(vw * 0.5, vh * 0.44, 20, vw * 0.5, vh * 0.5, Math.max(vw, vh) * 0.72);
  bgGrad.addColorStop(0, '#101829');
  bgGrad.addColorStop(0.55, '#080B13');
  bgGrad.addColorStop(1, '#05060A');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, vw, vh);

  // Perspective studio floor grid
  const horizonY = vh * 0.62;
  ctx.strokeStyle = 'rgba(212, 175, 55, 0.14)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 8; i++) {
    const t = i / 8;
    const gy = horizonY + t * t * (vh - horizonY);
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(vw, gy);
    ctx.stroke();
  }
  const vanishX = vw * 0.5 + state.orbitYaw * 140;
  for (let i = -8; i <= 8; i++) {
    ctx.beginPath();
    ctx.moveTo(vanishX + i * 44, horizonY);
    ctx.lineTo(vanishX + i * 260, vh);
    ctx.stroke();
  }

  // Compute ergonomic curved main screen projection bounds
  const scaleFactor = (state.screenInches / 96) * (1.8 / state.distanceM);
  const maxW = vw * (vw < 720 ? 0.92 : 0.76);
  const maxH = (vh - 180) * 0.84;
  let sw = Math.min(maxW, Math.max(300, maxW * Math.min(1.18, scaleFactor)));
  let sh = sw * (9 / 16);
  if (sh > maxH) {
    sh = maxH;
    sw = sh * (16 / 9);
  }
  const sx = (vw - sw) / 2 + state.orbitYaw * 70;
  const sy = Math.max(76, (vh - sh) / 2 - 14 + state.orbitPitch * 50);
  fallbackScreenRect = { x: sx, y: sy, w: sw, h: sh };

  // Soft cyan/gold ambient halo behind curved display
  ctx.save();
  ctx.shadowColor = 'rgba(0, 229, 255, 0.28)';
  ctx.shadowBlur = 38;
  ctx.fillStyle = 'rgba(12, 18, 32, 0.85)';
  ctx.fillRect(sx + 10, sy + 12, sw - 20, sh - 24);
  ctx.restore();

  // Render curved vertical strips to simulate true cylindrical curvature
  const strips = 36;
  const curveAmp = (state.curveDeg / 85) * Math.min(26, sh * 0.08);
  const srcW = state.mainFrameCanvas.width;
  const srcH = state.mainFrameCanvas.height;

  for (let i = 0; i < strips; i++) {
    const t0 = i / strips;
    const t1 = (i + 1) / strips;
    const tm = (t0 + t1) / 2;
    const arch = Math.cos((tm - 0.5) * Math.PI); // 1 at center, 0 at edges
    const insetY = arch * curveAmp;
    const dx = sx + t0 * sw;
    const dw = sw / strips + 0.7;
    const dy = sy + insetY;
    const dh = sh - insetY * 2;
    ctx.drawImage(
      state.mainFrameCanvas,
      t0 * srcW,
      0,
      srcW / strips,
      srcH,
      dx,
      dy,
      dw,
      dh
    );
  }

  // Curved gold bezel top & bottom arcs
  ctx.strokeStyle = 'rgba(212, 175, 55, 0.85)';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo(sx + sw / 2, sy + curveAmp * 1.35, sx + sw, sy);
  ctx.lineTo(sx + sw, sy + sh);
  ctx.quadraticCurveTo(sx + sw / 2, sy + sh - curveAmp * 1.35, sx, sy + sh);
  ctx.closePath();
  ctx.stroke();

  // Floating satellite windows orbiting left/right in 2.5D mode
  let satIdx = 0;
  for (const sat of state.satellites.values()) {
    const isLeft = satIdx % 2 === 0;
    const satW = Math.min(240, vw * 0.22);
    const satH = satW * 0.62;
    const satX = isLeft ? Math.max(12, sx - satW * 0.85) : Math.min(vw - satW - 12, sx + sw - satW * 0.15);
    const satY = sy + 24 + Math.floor(satIdx / 2) * (satH + 14);
    ctx.save();
    ctx.fillStyle = 'rgba(10, 14, 24, 0.92)';
    ctx.strokeStyle = '#00E5FF';
    ctx.lineWidth = 2;
    ctx.fillRect(satX, satY, satW, satH);
    ctx.drawImage(sat.canvas, satX + 2, satY + 2, satW - 4, satH - 4);
    ctx.strokeRect(satX, satY, satW, satH);
    ctx.restore();
    satIdx++;
  }

  // Glowing gold reticle when hovering
  if (state.reticleUV.active) {
    const rx = sx + state.reticleUV.u * sw;
    const ry = sy + state.reticleUV.v * sh;
    ctx.strokeStyle = '#D4AF37';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(rx, ry, 10, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#00E5FF';
    ctx.beginPath();
    ctx.arc(rx, ry, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
  requestAnimationFrame(render2DFallbackFrame);
}

/* ============================================================================
 * 2. FLOATING SATELLITE WINDOW PANELS
 * ============================================================================ */

function layoutSatellitesWebGL() {
  if (!state.useWebGL || !screenGroup) return;
  const diagM = state.screenInches * 0.0254;
  const aspect = 16 / 9;
  const widthM = (diagM / Math.sqrt(aspect * aspect + 1)) * aspect;

  let idx = 0;
  for (const sat of state.satellites.values()) {
    if (!sat.mesh) continue;
    const side = idx % 2 === 0 ? -1 : 1;
    const tier = Math.floor(idx / 2);
    const xOff = side * (widthM * 0.56 + 0.52 + tier * 0.12);
    const yOff = tier === 0 ? 0.04 : 0.42;
    const zOff = 0.28 + tier * 0.1;
    sat.mesh.position.set(xOff, yOff, zOff);
    sat.mesh.rotation.y = -side * 0.48;
    idx++;
  }
}

function toggleSatelliteWindow(win) {
  if (state.satellites.has(win.id)) {
    closeSatelliteWindow(win.id);
    showToast(`Closed floating panel: ${win.app}`);
    renderWindowsList();
    return;
  }

  const satCanvas = document.createElement('canvas');
  satCanvas.width = 960;
  satCanvas.height = 600;
  const satCtx = satCanvas.getContext('2d');
  satCtx.fillStyle = '#0E1322';
  satCtx.fillRect(0, 0, 960, 600);
  satCtx.fillStyle = '#00E5FF';
  satCtx.font = 'bold 26px sans-serif';
  satCtx.fillText(win.title, 32, 64);

  const sat = {
    win,
    canvas: satCanvas,
    ctx: satCtx,
    ws: null,
    mesh: null,
    texture: null,
    frameReady: true,
  };

  if (state.useWebGL && screenGroup) {
    const tex = new THREE.CanvasTexture(satCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const geo = new THREE.PlaneGeometry(0.95, 0.58);
    const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData = { target: `win:${win.id}` };

    const borderGeo = new THREE.EdgesGeometry(geo);
    const borderMat = new THREE.LineBasicMaterial({ color: 0x00e5ff });
    mesh.add(new THREE.LineSegments(borderGeo, borderMat));

    screenGroup.add(mesh);
    sat.mesh = mesh;
    sat.texture = tex;
  }

  state.satellites.set(win.id, sat);
  layoutSatellitesWebGL();
  connectSatelliteStream(win.id, sat);
  showToast(`Floating in 3D: ${win.app}`);
  renderWindowsList();
}

function connectSatelliteStream(winId, sat) {
  if (!state.token) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=${encodeURIComponent('win:' + winId)}&fps=12&quality=65&scale=0.65`;
  const ws = new WebSocket(url);
  ws.binaryType = 'blob';
  ws.onmessage = async (ev) => {
    if (!(ev.data instanceof Blob)) return;
    try {
      const bmp = await createImageBitmap(ev.data);
      sat.ctx.drawImage(bmp, 0, 0, sat.canvas.width, sat.canvas.height);
      bmp.close();
      sat.frameReady = true;
    } catch {
      // Ignore transient frame decode drops
    }
  };
  sat.ws = ws;
}

function closeSatelliteWindow(winId) {
  const sat = state.satellites.get(winId);
  if (!sat) return;
  if (sat.ws) {
    try {
      sat.ws.close();
    } catch {}
  }
  if (sat.mesh && screenGroup) {
    screenGroup.remove(sat.mesh);
    sat.mesh.geometry.dispose();
  }
  state.satellites.delete(winId);
  layoutSatellitesWebGL();
}

/* ============================================================================
 * 3. WEBSOCKET VIDEO STREAM & LOW-LATENCY REMOTE INPUT
 * ============================================================================ */

function connectStreams() {
  if (!state.token) return;
  disconnectStreams();

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const p = PRESETS[state.preset] || PRESETS.crisp;

  // Video stream WS
  const streamUrl = `${proto}//${location.host}/ws/stream?token=${encodeURIComponent(state.token)}&target=desktop&fps=${p.fps}&quality=${p.quality}&scale=${p.scale}`;
  const sws = new WebSocket(streamUrl);
  sws.binaryType = 'blob';

  sws.onopen = () => {
    setConnectionStatus('Paired · Live Stream', 'live');
  };

  sws.onmessage = async (ev) => {
    if (!(ev.data instanceof Blob)) return;
    try {
      const bmp = await createImageBitmap(ev.data);
      // Always draw edge-to-edge onto fixed 1280x720 CanvasTexture so preset scale changes never shrink the texture
      mainCtx2d.drawImage(bmp, 0, 0, state.mainFrameCanvas.width, state.mainFrameCanvas.height);
      bmp.close();
      state.mainFrameReady = true;

      state.fpsCount++;
      const now = performance.now();
      if (now - state.fpsLastTs >= 1000) {
        state.measuredFps = Math.round((state.fpsCount * 1000) / (now - state.fpsLastTs));
        statFps.textContent = String(state.measuredFps);
        state.fpsCount = 0;
        state.fpsLastTs = now;
      }
    } catch {
      // Skip malformed frame silently
    }
  };

  sws.onclose = () => {
    setConnectionStatus('Stream Paused', 'error');
  };
  state.streamWs = sws;

  // Input control WS
  const inputUrl = `${proto}//${location.host}/ws/input?token=${encodeURIComponent(state.token)}`;
  const iws = new WebSocket(inputUrl);
  iws.onopen = () => {
    sendPing();
  };
  iws.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.type === 'pong' && typeof data.client_ts === 'number') {
        state.rttMs = Math.max(1, Math.round(performance.now() - data.client_ts));
        statRtt.textContent = `${state.rttMs} ms`;
      }
    } catch {}
  };
  state.inputWs = iws;

  // Reconnect any floating satellites
  for (const [winId, sat] of state.satellites.entries()) {
    connectSatelliteStream(winId, sat);
  }
}

function disconnectStreams() {
  if (state.streamWs) {
    try {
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
  // HTTP fallback if WS is reconnecting
  fetch('/api/input', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.token}`,
    },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

/* ============================================================================
 * 4. DESKTOP 3D RAYCASTING & ORBIT INTERACTION
 * ============================================================================ */

function hitTestPointer(clientX, clientY) {
  if (state.useWebGL && raycaster && camera) {
    const rect = canvasEl.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(getInteractiveMeshes(), false);
    if (hits.length > 0 && hits[0].uv) {
      return {
        u: hits[0].uv.x,
        v: 1 - hits[0].uv.y,
        point: hits[0].point,
        target: hits[0].object.userData.target || 'desktop',
      };
    }
    return null;
  }

  // 2.5D fallback hit-test against projected screen rectangle
  const r = fallbackScreenRect;
  if (clientX >= r.x && clientX <= r.x + r.w && clientY >= r.y && clientY <= r.y + r.h) {
    return {
      u: (clientX - r.x) / r.w,
      v: (clientY - r.y) / r.h,
      target: 'desktop',
    };
  }
  return null;
}

canvasEl.addEventListener('pointerdown', (e) => {
  const hit = hitTestPointer(e.clientX, e.clientY);
  if (state.orbitMode || !hit) {
    state.isDraggingOrbit = true;
    state.lastDragX = e.clientX;
    state.lastDragY = e.clientY;
    return;
  }
  const btn = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
  sendInput({ type: 'click', button: btn, u: hit.u, v: hit.v, target: hit.target });
});

canvasEl.addEventListener('dblclick', (e) => {
  if (state.orbitMode) return;
  const hit = hitTestPointer(e.clientX, e.clientY);
  if (hit) {
    sendInput({ type: 'click', button: 'double', u: hit.u, v: hit.v, target: hit.target });
  }
});

canvasEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
});

canvasEl.addEventListener('pointermove', (e) => {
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
  const hit = hitTestPointer(e.clientX, e.clientY);
  if (hit) {
    state.reticleUV = { u: hit.u, v: hit.v, active: true };
    if (reticleMesh && hit.point) {
      reticleMesh.visible = true;
      reticleMesh.position.copy(hit.point);
      reticleMesh.lookAt(camera.position);
    }
    const now = performance.now();
    if (now - state.lastMoveSentTs > 28) {
      state.lastMoveSentTs = now;
      sendInput({ type: 'move', u: hit.u, v: hit.v, target: hit.target });
    }
  } else {
    state.reticleUV.active = false;
    if (reticleMesh) reticleMesh.visible = false;
  }
});

window.addEventListener('pointerup', () => {
  state.isDraggingOrbit = false;
});

canvasEl.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (state.orbitMode) {
      state.distanceM = Math.max(1.1, Math.min(3.0, state.distanceM + Math.sign(e.deltaY) * 0.1));
      document.getElementById('slider-dist').value = String(Math.round(state.distanceM * 100));
      document.getElementById('val-dist').textContent = `${state.distanceM.toFixed(1)}m`;
      if (state.useWebGL) buildMainCurvedScreen();
      return;
    }
    const dy = Math.sign(e.deltaY) * 2;
    const dx = Math.abs(e.deltaX) > 4 ? Math.sign(e.deltaX) * 2 : 0;
    sendInput({ type: 'scroll', dx, dy });
  },
  { passive: false }
);

/* ============================================================================
 * 5. WEBXR SESSION MANAGEMENT (ENTER VR & QUEST PASSTHROUGH MR)
 * ============================================================================ */

async function startXRSession(mode) {
  if (!navigator.xr) {
    showToast('WebXR requires Meta Quest Browser over HTTPS — 3D preview active here.');
    openDrawer('wireless');
    return;
  }
  if (!state.useWebGL || !renderer) {
    showToast('WebGL hardware renderer required for immersive XR headset mode.');
    return;
  }
  try {
    const supported = await navigator.xr.isSessionSupported(mode);
    if (!supported) {
      showToast(
        mode === 'immersive-ar'
          ? 'Passthrough MR requires Meta Quest 3/3S Browser over HTTPS.'
          : 'Immersive VR headset not detected on this browser.'
      );
      openDrawer('wireless');
      return;
    }

    const session = await navigator.xr.requestSession(mode, {
      optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'],
    });
    state.xrSession = session;
    state.xrMode = mode;

    // Configure Passthrough transparency vs Obsidian Studio Void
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

    session.addEventListener('end', () => {
      state.xrSession = null;
      state.xrMode = null;
      scene.background = new THREE.Color(0x07080d);
      renderer.setClearAlpha(1);
      if (studioFloor) studioFloor.visible = true;
      if (studioRing) studioRing.visible = true;
      showToast('Exited XR session');
    });

    await renderer.xr.setSession(session);
    showToast(mode === 'immersive-ar' ? 'Passthrough MR Active' : 'Immersive VR Active');
  } catch (err) {
    showToast(`XR start blocked: ${err.message || 'HTTPS headset required'}`);
  }
}

/* ============================================================================
 * 6. API PAIRING, WINDOWS, ERGONOMICS, CLIPBOARD & TACTILE KEYBOARD UI
 * ============================================================================ */

async function loadInfoAndPair() {
  try {
    const res = await fetch('/api/info');
    state.info = await res.json();
    renderWirelessUrls();

    // Auto-pair smoothly if running on local loopback desktop preview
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
  container.innerHTML = '';
  const urls = state.info?.urls || {};
  const entries = [];
  for (const u of urls.lan || []) entries.push({ label: 'Wi-Fi', url: u });
  for (const u of urls.tailscale || []) entries.push({ label: 'Tailscale', url: u });
  if (entries.length === 0 && urls.local) {
    entries.push({ label: 'Local', url: urls.local });
  }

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
  document.getElementById('pair-status').textContent = 'Paired cleanly! Streaming live host workspace.';
  showToast('Wireless session unlocked');
  connectStreams();
  loadWindows();
}

async function loadWindows() {
  try {
    const res = await fetch('/api/windows');
    const data = await res.json();
    state.windows = data.windows || [];
    document.getElementById('win-count-label').textContent = `${state.windows.length} workspace windows (${data.live_x11 ? 'Live X11' : 'Telemetry Workspace'})`;
    renderWindowsList();
  } catch {
    document.getElementById('win-count-label').textContent = 'Unable to query windows';
  }
}

function renderWindowsList() {
  const list = document.getElementById('windows-list');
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

    for (const [act, label] of [
      ['focus', 'Focus'],
      ['snap-left', 'Snap L'],
      ['snap-right', 'Snap R'],
      ['maximize', 'Max'],
    ]) {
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
  if (!state.token) {
    showToast('Unlock session PIN first');
    openDrawer('wireless');
    return;
  }
  const res = await fetch('/api/window/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.token}`,
    },
    body: JSON.stringify({ window_id: windowId, action }),
  });
  if (res.ok) {
    showToast(`Window action: ${action}`);
    loadWindows();
  }
}

function buildVirtualKeyboard() {
  const kbd = document.getElementById('virtual-kbd');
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
 * 7. DRAWER NAVIGATION & EVENT WIRING
 * ============================================================================ */

const DRAWER_TITLES = {
  windows: 'Host Windows & 3D Satellites',
  spatial: 'Ergonomics, Stream & Clipboard',
  keyboard: 'In-VR Keyboard & Dev Shortcuts',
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

// Wire Buttons & Sliders
document.querySelectorAll('.dock-btn[data-drawer]').forEach((btn) => {
  btn.addEventListener('click', () => openDrawer(btn.dataset.drawer));
});
document.getElementById('drawer-close').addEventListener('click', closeDrawer);
document.getElementById('btn-pair').addEventListener('click', pairWithPin);
document.getElementById('pin-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') pairWithPin();
});
document.getElementById('btn-refresh-windows').addEventListener('click', loadWindows);
document.getElementById('btn-enter-vr').addEventListener('click', () => startXRSession('immersive-vr'));
document.getElementById('btn-enter-ar').addEventListener('click', () => startXRSession('immersive-ar'));

document.getElementById('btn-mode-toggle').addEventListener('click', () => {
  state.orbitMode = !state.orbitMode;
  canvasEl.classList.toggle('orbit-mode', state.orbitMode);
  document.getElementById('mode-label').textContent = state.orbitMode ? 'Orbit View' : 'Ray Control';
  stageHintText.textContent = state.orbitMode
    ? 'Drag anywhere to orbit 3D view • Scroll wheel adjusts viewing distance'
    : 'Point & click curved screen to control laptop • Drag empty space to orbit';
});

document.getElementById('slider-curve').addEventListener('input', (e) => {
  state.curveDeg = Number(e.target.value);
  document.getElementById('val-curve').textContent = `${state.curveDeg}°`;
  if (state.useWebGL) buildMainCurvedScreen();
});

document.getElementById('slider-scale').addEventListener('input', (e) => {
  state.screenInches = Number(e.target.value);
  document.getElementById('val-scale').textContent = `${state.screenInches}"`;
  statScale.textContent = `${state.screenInches}"`;
  if (state.useWebGL) buildMainCurvedScreen();
});

document.getElementById('slider-dist').addEventListener('input', (e) => {
  state.distanceM = Number(e.target.value) / 100;
  document.getElementById('val-dist').textContent = `${state.distanceM.toFixed(1)}m`;
  if (state.useWebGL) buildMainCurvedScreen();
});

document.getElementById('btn-recenter').addEventListener('click', () => {
  state.orbitYaw = 0;
  state.orbitPitch = 0.04;
  state.curveDeg = 38;
  state.screenInches = 96;
  state.distanceM = 1.8;
  document.getElementById('slider-curve').value = '38';
  document.getElementById('slider-scale').value = '96';
  document.getElementById('slider-dist').value = '180';
  document.getElementById('val-curve').textContent = '38°';
  document.getElementById('val-scale').textContent = '96"';
  document.getElementById('val-dist').textContent = '1.8m';
  statScale.textContent = '96"';
  if (state.useWebGL) buildMainCurvedScreen();
  showToast('Recentered curved spatial display');
});

document.getElementById('btn-clear-floats').addEventListener('click', () => {
  for (const wid of Array.from(state.satellites.keys())) {
    closeSatelliteWindow(wid);
  }
  renderWindowsList();
  showToast('Closed all floating satellite panels');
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

document.getElementById('btn-clip-pull').addEventListener('click', async () => {
  if (!state.token) return showToast('Unlock session PIN first');
  const res = await fetch('/api/clipboard', { headers: { Authorization: `Bearer ${state.token}` } });
  if (res.ok) {
    const data = await res.json();
    document.getElementById('clip-text').value = data.text || '';
    showToast('Pulled host clipboard');
  }
});

document.getElementById('btn-clip-push').addEventListener('click', async () => {
  if (!state.token) return showToast('Unlock session PIN first');
  const text = document.getElementById('clip-text').value;
  const res = await fetch('/api/clipboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ text }),
  });
  if (res.ok) showToast('Pushed text to host clipboard');
});

document.getElementById('btn-send-text').addEventListener('click', () => {
  const input = document.getElementById('type-input');
  const txt = input.value;
  if (!txt) return;
  sendInput({ type: 'type', text: txt });
  input.value = '';
  showToast('Sent text to laptop');
});

document.getElementById('type-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    document.getElementById('btn-send-text').click();
  }
});

document.querySelectorAll('.key-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    sendInput({ type: 'key', key: btn.dataset.key });
    showToast(`Sent ${btn.textContent}`);
  });
});

document.getElementById('btn-sol-tip').addEventListener('click', (e) => {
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
