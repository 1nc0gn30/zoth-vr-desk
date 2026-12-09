/**
 * Zoth Spatial Desk v3.0 — Touchable Direct-Poke 3D Mechanical Keyboard with 4 Switchable Types.
 *
 * Keyboard Styles (1-poke switchable on Gold Top Bar):
 *   1. MECH 65%   — Physical obsidian + brass/gold extruded mechanical keycaps with deep "thock" audio
 *   2. SPLIT ERGO — Ergonomically splayed & tented Left/Right halves for comfortable two-hand air-typing
 *   3. HOLO GLASS — Translucent glassmorphic cyan/emerald floating slab with crystal chime synth
 *   4. DEV DECK   — Chunky coder/terminal deck (Esc, Tab, Ctrl+C/V/Z, Alt+Tab, Arrows, symbols & macros)
 *
 * Anti-bounce physics:
 *   - Direct physical finger poke with proximity hover glow + smooth Z spring travel depression
 *   - Fires keystroke ONCE on entry + release hysteresis (> 22mm exit) + 175ms cooldown (zero ghost/double keys!)
 *   - Live 90fps local typing preview bar on top bezel so you see every keystroke instantly with zero lag
 */

import * as THREE from '/static/vendor/three.module.js';

export const KEYBOARD_STYLES = [
  { id: 'mech', label: 'MECH 65%', accent: 0xd4af37, hover: 0x00e5ff, sound: 'thock' },
  { id: 'split', label: 'SPLIT ERGO', accent: 0x38bdf8, hover: 0xf4d06f, sound: 'tactile' },
  { id: 'holo', label: 'HOLO GLASS', accent: 0x00e5ff, hover: 0x34d399, sound: 'chime' },
  { id: 'dev', label: 'DEV DECK', accent: 0x34d399, hover: 0xf4d06f, sound: 'thock' },
];

class KeyAudioSynth {
  constructor() {
    this.ctx = null;
  }

  ensure() {
    if (!this.ctx && typeof window !== 'undefined') {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try {
          this.ctx = new AC();
        } catch {}
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  play(styleSound = 'thock', isHeavy = false) {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      if (styleSound === 'chime') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(isHeavy ? 620 : 940, now);
        osc.frequency.exponentialRampToValueAtTime(isHeavy ? 380 : 1280, now + 0.045);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
      } else if (styleSound === 'tactile') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(isHeavy ? 240 : 420, now);
        osc.frequency.exponentialRampToValueAtTime(95, now + 0.032);
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.04);
      } else {
        // Mechanical "thock" switch transient
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(isHeavy ? 175 : 290, now);
        osc.frequency.exponentialRampToValueAtTime(68, now + 0.036);
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.044);
      }
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.06);
    } catch {}
  }
}

function makeKeycapTexture(label, bg, fg, border, widthPx = 180, heightPx = 140) {
  const c = document.createElement('canvas');
  c.width = widthPx;
  c.height = heightPx;
  const ctx = c.getContext('2d');

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(4, 4, widthPx - 8, heightPx - 8, 18);
  ctx.fill();

  ctx.strokeStyle = border;
  ctx.lineWidth = 4;
  ctx.stroke();

  // Subtle top bevel highlight
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(18, 10);
  ctx.lineTo(widthPx - 18, 10);
  ctx.stroke();

  const fontSize = label.length >= 6 ? 26 : label.length >= 4 ? 32 : 42;
  ctx.fillStyle = fg;
  ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, widthPx / 2, heightPx / 2 + 2);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

function makePillTexture(text, bg, fg, border, w = 260, h = 64) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(3, 3, w - 6, h - 6, 16);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 3.5;
  ctx.stroke();
  ctx.fillStyle = fg;
  ctx.font = '700 24px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, w / 2, h / 2 + 1);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

const STANDARD_ROWS = [
  [
    { l: 'Esc', k: 'Escape', w: 1.2 },
    { l: '1', t: '1' }, { l: '2', t: '2' }, { l: '3', t: '3' }, { l: '4', t: '4' },
    { l: '5', t: '5' }, { l: '6', t: '6' }, { l: '7', t: '7' }, { l: '8', t: '8' },
    { l: '9', t: '9' }, { l: '0', t: '0' }, { l: '-', t: '-' }, { l: '⌫', k: 'BackSpace', w: 1.6 },
  ],
  [
    { l: 'Tab', k: 'Tab', w: 1.2 },
    { l: 'q', t: 'q' }, { l: 'w', t: 'w' }, { l: 'e', t: 'e' }, { l: 'r', t: 'r' },
    { l: 't', t: 't' }, { l: 'y', t: 'y' }, { l: 'u', t: 'u' }, { l: 'i', t: 'i' },
    { l: 'o', t: 'o' }, { l: 'p', t: 'p' }, { l: '/', t: '/' }, { l: 'Enter', k: 'Return', w: 1.6 },
  ],
  [
    { l: 'Shift', action: 'shift', w: 1.45 },
    { l: 'a', t: 'a' }, { l: 's', t: 's' }, { l: 'd', t: 'd' }, { l: 'f', t: 'f' },
    { l: 'g', t: 'g' }, { l: 'h', t: 'h' }, { l: 'j', t: 'j' }, { l: 'k', t: 'k' },
    { l: 'l', t: 'l' }, { l: '.', t: '.' }, { l: ':', t: ':' }, { l: '↑', k: 'Up', w: 1.1 },
  ],
  [
    { l: 'Ctrl+C', k: 'ctrl+c', w: 1.55 },
    { l: 'z', t: 'z' }, { l: 'x', t: 'x' }, { l: 'c', t: 'c' }, { l: 'v', t: 'v' },
    { l: 'b', t: 'b' }, { l: 'n', t: 'n' }, { l: 'm', t: 'm' }, { l: '_', t: '_' },
    { l: '←', k: 'Left' }, { l: '↓', k: 'Down' }, { l: '→', k: 'Right' },
  ],
  [
    { l: 'Super', k: 'Super_L', w: 1.5 },
    { l: 'Alt+Tab', k: 'alt+Tab', w: 1.7 },
    { l: 'SPACE', k: 'space', w: 5.1 },
    { l: 'Ctrl+V', k: 'ctrl+v', w: 1.65 },
    { l: 'Hide', action: 'close', w: 1.5 },
  ],
];

const SPLIT_LEFT_ROWS = [
  [{ l: 'Esc', k: 'Escape', w: 1.15 }, { l: '1', t: '1' }, { l: '2', t: '2' }, { l: '3', t: '3' }, { l: '4', t: '4' }, { l: '5', t: '5' }],
  [{ l: 'Tab', k: 'Tab', w: 1.15 }, { l: 'q', t: 'q' }, { l: 'w', t: 'w' }, { l: 'e', t: 'e' }, { l: 'r', t: 'r' }, { l: 't', t: 't' }],
  [{ l: 'Shift', action: 'shift', w: 1.3 }, { l: 'a', t: 'a' }, { l: 's', t: 's' }, { l: 'd', t: 'd' }, { l: 'f', t: 'f' }, { l: 'g', t: 'g' }],
  [{ l: 'Ctrl+C', k: 'ctrl+c', w: 1.3 }, { l: 'z', t: 'z' }, { l: 'x', t: 'x' }, { l: 'c', t: 'c' }, { l: 'v', t: 'v' }, { l: 'b', t: 'b' }],
  [{ l: 'Super', k: 'Super_L', w: 1.5 }, { l: 'Alt+Tab', k: 'alt+Tab', w: 1.7 }, { l: 'SPACE', k: 'space', w: 3.1 }],
];

const SPLIT_RIGHT_ROWS = [
  [{ l: '6', t: '6' }, { l: '7', t: '7' }, { l: '8', t: '8' }, { l: '9', t: '9' }, { l: '0', t: '0' }, { l: '⌫', k: 'BackSpace', w: 1.35 }],
  [{ l: 'y', t: 'y' }, { l: 'u', t: 'u' }, { l: 'i', t: 'i' }, { l: 'o', t: 'o' }, { l: 'p', t: 'p' }, { l: 'Enter', k: 'Return', w: 1.35 }],
  [{ l: 'h', t: 'h' }, { l: 'j', t: 'j' }, { l: 'k', t: 'k' }, { l: 'l', t: 'l' }, { l: '.', t: '.' }, { l: '/', t: '/' }],
  [{ l: 'n', t: 'n' }, { l: 'm', t: 'm' }, { l: '-', t: '-' }, { l: '←', k: 'Left' }, { l: '↑', k: 'Up' }, { l: '→', k: 'Right' }],
  [{ l: 'SPACE', k: 'space', w: 2.6 }, { l: '↓', k: 'Down' }, { l: 'Ctrl+V', k: 'ctrl+v', w: 1.5 }, { l: 'Hide', action: 'close', w: 1.35 }],
];

const DEV_DECK_ROWS = [
  [
    { l: 'Esc', k: 'Escape', w: 1.35 }, { l: 'Tab', k: 'Tab', w: 1.35 },
    { l: 'Ctrl+C', k: 'ctrl+c', w: 1.7 }, { l: 'Ctrl+V', k: 'ctrl+v', w: 1.7 },
    { l: 'Ctrl+Z', k: 'ctrl+z', w: 1.7 }, { l: 'Ctrl+S', k: 'ctrl+s', w: 1.7 },
    { l: '⌫', k: 'BackSpace', w: 1.6 },
  ],
  [
    { l: 'Alt+Tab', k: 'alt+Tab', w: 1.8 }, { l: 'Super', k: 'Super_L', w: 1.5 },
    { l: '{', t: '{', w: 1.1 }, { l: '}', t: '}', w: 1.1 },
    { l: '[', t: '[', w: 1.1 }, { l: ']', t: ']', w: 1.1 },
    { l: '|', t: '|', w: 1.1 }, { l: '~', t: '~', w: 1.1 },
    { l: '`', t: '`', w: 1.1 },
  ],
  [
    { l: 'ls -la', macro: 'ls -la', w: 2.1 },
    { l: 'git status', macro: 'git status', w: 2.5 },
    { l: 'clear', macro: 'clear', w: 1.8 },
    { l: '/', t: '/', w: 1.1 }, { l: '-', t: '-', w: 1.1 },
    { l: '_', t: '_', w: 1.1 }, { l: 'Enter', k: 'Return', w: 1.7 },
  ],
  [
    { l: 'SPACE', k: 'space', w: 3.6 },
    { l: '←', k: 'Left', w: 1.4 }, { l: '↑', k: 'Up', w: 1.4 },
    { l: '↓', k: 'Down', w: 1.4 }, { l: '→', k: 'Right', w: 1.4 },
    { l: 'Hide', action: 'close', w: 1.6 },
  ],
];

export class SpatialKeyboard3D {
  constructor(scene, callbacks = {}) {
    this.scene = scene;
    this.callbacks = callbacks;
    this.audio = new KeyAudioSynth();

    this.styleId = 'mech';
    this.shift = false;
    this.previewText = '';
    this.group = new THREE.Group();
    this.group.position.set(0, 1.06, -0.58);
    this.group.rotation.x = -0.48;
    this.group.visible = false;

    this.keyEntries = []; // { mesh, baseZ, curZ, targetZ, spec, parentGroup, halfW, halfH, mat, baseColor, pressedBy: Set, lastPressTs }
    this.styleButtons = [];
    this.grabBar = null;
    this.previewCanvas = document.createElement('canvas');
    this.previewCanvas.width = 768;
    this.previewCanvas.height = 68;
    this.previewCtx = this.previewCanvas.getContext('2d');
    this.previewTex = new THREE.CanvasTexture(this.previewCanvas);
    this.previewTex.colorSpace = THREE.SRGBColorSpace;
    this.previewTex.minFilter = THREE.LinearFilter;
    this.previewTex.magFilter = THREE.LinearFilter;

    this._tmpLocal = new THREE.Vector3();
    this.build();
    if (scene) scene.add(this.group);
  }

  getStyleMeta() {
    return KEYBOARD_STYLES.find((s) => s.id === this.styleId) || KEYBOARD_STYLES[0];
  }

  setStyle(styleId) {
    if (this.styleId === styleId) return;
    this.styleId = styleId;
    this.build();
    this.audio.play(this.getStyleMeta().sound, true);
    if (this.callbacks.onStyleChange) this.callbacks.onStyleChange(this.getStyleMeta());
  }

  cycleStyle() {
    const idx = KEYBOARD_STYLES.findIndex((s) => s.id === this.styleId);
    const next = KEYBOARD_STYLES[(idx + 1) % KEYBOARD_STYLES.length];
    this.setStyle(next.id);
  }

  appendPreview(text) {
    if (text === '\b') {
      this.previewText = this.previewText.slice(0, -1);
    } else if (text === '\n') {
      this.previewText = '';
    } else {
      this.previewText = (this.previewText + text).slice(-36);
    }
    this.drawPreview();
  }

  drawPreview() {
    const ctx = this.previewCtx;
    const w = this.previewCanvas.width;
    const h = this.previewCanvas.height;
    const style = this.getStyleMeta();

    ctx.fillStyle = this.styleId === 'holo' ? 'rgba(6, 20, 32, 0.92)' : '#0B0F19';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = `#${style.accent.toString(16).padStart(6, '0')}`;
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, w - 4, h - 4);

    ctx.fillStyle = '#94A3B8';
    ctx.font = '600 18px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`POKE OR LASER • ${style.label}:`, 18, h / 2);

    ctx.fillStyle = '#F8FAFC';
    ctx.font = '700 24px monospace';
    ctx.fillText((this.previewText || 'Ready to type…') + '▌', 298, h / 2 + 1);
    this.previewTex.needsUpdate = true;
  }

  _buildKeyGrid(parentGroup, rows, { unit, gap, rowH, depth, theme }) {
    const maxUnits = Math.max(
      ...rows.map((r) => r.reduce((acc, k) => acc + (k.w || 1), 0))
    );
    const boardW = maxUnits * unit + 12 * gap * 0.55;
    const boardH = rows.length * (rowH + gap) + 0.04;

    // Sleek chassis slab
    const slabMat = new THREE.MeshStandardMaterial({
      color: theme.slabColor,
      metalness: theme.holo ? 0.1 : 0.45,
      roughness: theme.holo ? 0.2 : 0.55,
      transparent: true,
      opacity: theme.holo ? 0.48 : 0.92,
    });
    const slab = new THREE.Mesh(new THREE.BoxGeometry(boardW + 0.044, boardH + 0.02, 0.016), slabMat);
    slab.position.z = -0.012;
    parentGroup.add(slab);

    const border = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(boardW + 0.046, boardH + 0.022, 0.018)),
      new THREE.LineBasicMaterial({ color: theme.accent, transparent: true, opacity: 0.85 })
    );
    border.position.z = -0.012;
    parentGroup.add(border);

    rows.forEach((row, rIdx) => {
      const totalUnits = row.reduce((acc, k) => acc + (k.w || 1), 0);
      const rowW = totalUnits * unit + (row.length - 1) * gap;
      let cx = -rowW / 2;
      const y = boardH / 2 - 0.046 - rIdx * (rowH + gap);

      for (const spec of row) {
        const kw = (spec.w || 1) * unit;
        const displayLabel = spec.t && this.shift ? spec.t.toUpperCase() : spec.l;
        const isSpecial = Boolean(spec.k || spec.action || spec.macro);
        const bg =
          spec.action === 'shift' && this.shift
            ? '#D4AF37'
            : spec.action === 'close'
              ? '#2B1117'
              : spec.macro
                ? '#0D2621'
                : isSpecial
                  ? theme.specialBg
                  : theme.keyBg;
        const fg =
          spec.action === 'shift' && this.shift
            ? '#080A0D'
            : spec.macro
              ? '#34D399'
              : isSpecial
                ? theme.specialFg
                : theme.keyFg;
        const bd = isSpecial ? theme.specialBorder : theme.keyBorder;

        const topTex = makeKeycapTexture(displayLabel, bg, fg, bd, Math.max(110, Math.round(kw * 2400)), 128);
        const sideMat = new THREE.MeshStandardMaterial({
          color: theme.sideColor,
          emissive: 0x000000,
          metalness: 0.35,
          roughness: 0.45,
          transparent: theme.holo,
          opacity: theme.holo ? 0.65 : 1.0,
        });
        const topMat = new THREE.MeshBasicMaterial({
          map: topTex,
          color: 0xffffff,
          transparent: theme.holo,
          opacity: theme.holo ? 0.92 : 1.0,
        });

        // BoxGeometry face order: +x, -x, +y, -y, +z (top face facing user!), -z
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(kw, rowH, depth),
          [sideMat, sideMat, sideMat, sideMat, topMat, sideMat]
        );
        const baseZ = depth * 0.5;
        mesh.position.set(cx + kw / 2, y, baseZ);

        const entry = {
          mesh,
          parentGroup,
          spec,
          label: displayLabel,
          baseZ,
          curZ: baseZ,
          targetZ: baseZ,
          halfW: kw * 0.5,
          halfH: rowH * 0.5,
          depth,
          topMat,
          sideMat,
          hovered: false,
          pressedBy: new Set(),
          lastPressTs: 0,
        };
        mesh.userData = { kind: 'kbd-key', spec, entry, label: displayLabel };
        parentGroup.add(mesh);
        this.keyEntries.push(entry);
        cx += kw + gap;
      }
    });

    return { boardW, boardH };
  }

  build() {
    while (this.group.children.length > 0) {
      this.group.remove(this.group.children[0]);
    }
    this.keyEntries = [];
    this.styleButtons = [];

    const themes = {
      mech: {
        slabColor: 0x090c14,
        sideColor: 0x151b29,
        accent: 0xd4af37,
        keyBg: '#111726',
        keyFg: '#F5F5F2',
        keyBorder: '#303C54',
        specialBg: '#192235',
        specialFg: '#F4D06F',
        specialBorder: '#7A611C',
        holo: false,
      },
      split: {
        slabColor: 0x0a1120,
        sideColor: 0x162238,
        accent: 0x38bdf8,
        keyBg: '#0E192D',
        keyFg: '#F1F5F9',
        keyBorder: '#1E3A5F',
        specialBg: '#132744',
        specialFg: '#38BDF8',
        specialBorder: '#0284C7',
        holo: false,
      },
      holo: {
        slabColor: 0x051824,
        sideColor: 0x072b3d,
        accent: 0x00e5ff,
        keyBg: 'rgba(6, 28, 42, 0.88)',
        keyFg: '#E0F7FF',
        keyBorder: '#00E5FF',
        specialBg: 'rgba(10, 44, 52, 0.90)',
        specialFg: '#34D399',
        specialBorder: '#10B981',
        holo: true,
      },
      dev: {
        slabColor: 0x081312,
        sideColor: 0x102521,
        accent: 0x34d399,
        keyBg: '#0E1D1B',
        keyFg: '#ECFDF5',
        keyBorder: '#1F4B43',
        specialBg: '#132926',
        specialFg: '#F4D06F',
        specialBorder: '#059669',
        holo: false,
      },
    };
    const theme = themes[this.styleId] || themes.mech;

    let totalTopY = 0.21;
    let totalBottomY = -0.21;

    if (this.styleId === 'split') {
      const leftHalf = new THREE.Group();
      leftHalf.position.set(-0.22, 0, 0.02);
      leftHalf.rotation.set(0, 0.22, 0.09);
      const rightHalf = new THREE.Group();
      rightHalf.position.set(0.22, 0, 0.02);
      rightHalf.rotation.set(0, -0.22, -0.09);

      const mL = this._buildKeyGrid(leftHalf, SPLIT_LEFT_ROWS, { unit: 0.052, gap: 0.006, rowH: 0.048, depth: 0.016, theme });
      this._buildKeyGrid(rightHalf, SPLIT_RIGHT_ROWS, { unit: 0.052, gap: 0.006, rowH: 0.048, depth: 0.016, theme });

      this.group.add(leftHalf);
      this.group.add(rightHalf);
      totalTopY = mL.boardH / 2 + 0.03;
      totalBottomY = -mL.boardH / 2 - 0.03;
    } else {
      const rows = this.styleId === 'dev' ? DEV_DECK_ROWS : STANDARD_ROWS;
      const unit = this.styleId === 'dev' ? 0.062 : 0.052;
      const rowH = this.styleId === 'dev' ? 0.056 : 0.048;
      const depth = this.styleId === 'holo' ? 0.009 : 0.017;
      const m = this._buildKeyGrid(this.group, rows, { unit, gap: 0.006, rowH, depth, theme });
      totalTopY = m.boardH / 2 + 0.025;
      totalBottomY = -m.boardH / 2 - 0.025;
    }

    // Live 90fps Typing Preview Bezel Strip above keys
    this.drawPreview();
    const previewMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.68, 0.052),
      new THREE.MeshBasicMaterial({ map: this.previewTex, side: THREE.DoubleSide })
    );
    previewMesh.position.set(0, totalTopY + 0.032, 0.004);
    this.group.add(previewMesh);

    // 4 Switchable Keyboard Style Pills along top bezel (poke or laser click!)
    const pillW = 0.155;
    const pillGap = 0.014;
    const rowW = KEYBOARD_STYLES.length * pillW + (KEYBOARD_STYLES.length - 1) * pillGap;
    KEYBOARD_STYLES.forEach((st, idx) => {
      const active = st.id === this.styleId;
      const tex = makePillTexture(
        st.label,
        active ? '#D4AF37' : '#101622',
        active ? '#080B0E' : '#CBD5E1',
        active ? '#F4D06F' : '#334155',
        210,
        58
      );
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(pillW, 0.042, 0.012),
        new THREE.MeshBasicMaterial({ map: tex })
      );
      mesh.position.set(-rowW / 2 + pillW / 2 + idx * (pillW + pillGap), totalTopY + 0.088, 0.006);
      const entry = {
        mesh,
        parentGroup: this.group,
        spec: { action: 'style', styleId: st.id },
        label: st.label,
        baseZ: 0.006,
        curZ: 0.006,
        targetZ: 0.006,
        halfW: pillW * 0.5,
        halfH: 0.021,
        depth: 0.012,
        topMat: mesh.material,
        sideMat: null,
        hovered: false,
        pressedBy: new Set(),
        lastPressTs: 0,
      };
      mesh.userData = { kind: 'kbd-style', styleId: st.id, entry };
      this.group.add(mesh);
      this.styleButtons.push(mesh);
      this.keyEntries.push(entry);
    });

    // Bottom Gold Grab Bar (6DoF move with hand pinch or Grip!)
    const gTex = makePillTexture('✥  Move 3D Keyboard', '#141923', '#F4D06F', '#D4AF37', 300, 58);
    this.grabBar = new THREE.Mesh(
      new THREE.PlaneGeometry(0.32, 0.046),
      new THREE.MeshBasicMaterial({ map: gTex, transparent: true, side: THREE.DoubleSide })
    );
    this.grabBar.position.set(0, totalBottomY - 0.036, 0.004);
    this.grabBar.userData = { kind: 'grab-group', targetGroup: this.group, label: '3D Keyboard' };
    this.group.add(this.grabBar);
  }

  toggle(forceState, headTransform) {
    this.group.visible = typeof forceState === 'boolean' ? forceState : !this.group.visible;
    if (this.group.visible && headTransform) {
      const { pos, quat } = headTransform;
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(quat);
      fwd.y = 0;
      if (fwd.lengthSq() < 0.001) fwd.set(0, 0, -1);
      fwd.normalize();
      // Ergonomic chest/arm-reach placement for natural direct finger poking!
      this.group.position.copy(pos).addScaledVector(fwd, 0.50);
      this.group.position.y = Math.max(0.76, pos.y - 0.31);
      const yaw = Math.atan2(-fwd.x, -fwd.z);
      this.group.rotation.set(0, 0, 0);
      this.group.rotation.order = 'YXZ';
      this.group.rotation.y = yaw;
      this.group.rotation.x = -0.52;
    }
    return this.group.visible;
  }

  _fireKey(entry, handIndex = -1) {
    const now = performance.now();
    if (now - entry.lastPressTs < 175) return; // Strict anti-bounce cooldown (prevents double letters!)
    entry.lastPressTs = now;
    entry.curZ = entry.baseZ - 0.011;
    entry.targetZ = entry.baseZ;

    const spec = entry.spec;
    const isHeavy = Boolean(spec.k === 'space' || spec.k === 'Return' || spec.k === 'BackSpace' || spec.macro);
    this.audio.play(this.getStyleMeta().sound, isHeavy);

    if (spec.action === 'style') {
      this.setStyle(spec.styleId);
      return;
    }
    if (spec.action === 'close') {
      this.group.visible = false;
      if (this.callbacks.onClose) this.callbacks.onClose();
      return;
    }
    if (spec.action === 'shift') {
      this.shift = !this.shift;
      this.build();
      return;
    }
    if (spec.macro) {
      this.appendPreview(spec.macro);
      if (this.callbacks.onType) this.callbacks.onType(spec.macro);
      if (this.callbacks.onKey) this.callbacks.onKey('Return');
      this.appendPreview('\n');
      return;
    }
    if (spec.k) {
      if (spec.k === 'BackSpace') this.appendPreview('\b');
      else if (spec.k === 'Return') this.appendPreview('\n');
      else if (spec.k === 'space') this.appendPreview(' ');
      if (this.callbacks.onKey) this.callbacks.onKey(spec.k, handIndex);
    } else if (spec.t) {
      const ch = this.shift ? spec.t.toUpperCase() : spec.t;
      this.appendPreview(ch);
      if (this.callbacks.onType) this.callbacks.onType(ch, handIndex);
      if (this.shift) {
        this.shift = false;
        this.build();
      }
    }
  }

  triggerByLaser(mesh, handIndex = -1) {
    const entry = mesh?.userData?.entry;
    if (entry) {
      this._fireKey(entry, handIndex);
    }
  }

  /**
   * Called every XR frame with active 3D fingertip world positions (bare hands + controller tips).
   * Handles physical poke depression, hover proximity glow, spring recoil, and anti-bounce hysteresis.
   */
  updatePokeAndSprings(pokeTips = []) {
    if (!this.group.visible) return;
    const style = this.getStyleMeta();

    for (const entry of this.keyEntries) {
      let isHover = false;
      let isDown = false;

      if (pokeTips.length > 0) {
        entry.parentGroup.updateWorldMatrix(true, false);
        const mx = entry.mesh.position.x;
        const my = entry.mesh.position.y;
        const topZ = entry.baseZ + entry.depth * 0.5;

        for (const tip of pokeTips) {
          this._tmpLocal.copy(tip.pos);
          entry.parentGroup.worldToLocal(this._tmpLocal);
          const dx = Math.abs(this._tmpLocal.x - mx);
          const dy = Math.abs(this._tmpLocal.y - my);
          const dz = this._tmpLocal.z - topZ; // >0 = in front of keycap, <=0 = pressed into keycap

          const insideXY = dx <= entry.halfW * 0.94 && dy <= entry.halfH * 0.94;
          const wasPressed = entry.pressedBy.has(tip.id);

          if (insideXY && dz <= 0.011 && dz >= -0.042) {
            isDown = true;
            if (!wasPressed) {
              entry.pressedBy.add(tip.id);
              this._fireKey(entry, tip.handIndex);
            }
          } else {
            // Clean release hysteresis: fingertip must retract > 20mm before re-arming same key
            if (wasPressed && (!insideXY || dz > 0.020)) {
              entry.pressedBy.delete(tip.id);
            }
            if (insideXY && dz > 0.011 && dz < 0.048) {
              isHover = true;
            }
          }
        }
      }

      entry.targetZ = isDown ? entry.baseZ - 0.010 : entry.baseZ;
      entry.curZ += (entry.targetZ - entry.curZ) * 0.36;
      entry.mesh.position.z = entry.curZ;

      // Visual tactile feedback on top face + side housing
      if (isDown || performance.now() - entry.lastPressTs < 110) {
        entry.topMat.color.setHex(0xffe896);
        if (entry.sideMat) entry.sideMat.emissive.setHex(style.accent);
      } else if (isHover) {
        entry.topMat.color.setHex(0xa5f3fc);
        if (entry.sideMat) entry.sideMat.emissive.setHex(style.hover);
      } else {
        entry.topMat.color.setHex(0xffffff);
        if (entry.sideMat) entry.sideMat.emissive.setHex(0x000000);
      }
    }
  }

  getInteractiveMeshes() {
    if (!this.group.visible) return [];
    const out = this.keyEntries.map((e) => e.mesh);
    if (this.grabBar) out.push(this.grabBar);
    return out;
  }
}
