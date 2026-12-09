/**
 * Zoth Spatial Desk v3.0 — 25-Joint Articulated WebXR Hand Tracking + Visible Controller Cyber-Hands.
 *
 * - Renders full 25-joint skeletal obsidian/gold/cyan hands when Quest bare-hand tracking is active
 * - Renders visible 3D Cyber-Glove + Extended Index Pointer Finger when Quest Touch Controllers are held
 * - Detects Thumb+Index Pinch (click / 6DoF grab / two-hand pinch scale) & Thumb+Middle Pinch (right-click)
 * - Exports real-time 3D world positions of all active fingertips for physical direct-poke 3D keyboard typing
 */

import * as THREE from '/static/vendor/three.module.js';

const JOINT_NAMES = [
  'wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip',
];

const BONE_PAIRS = [
  ['wrist', 'thumb-metacarpal'], ['thumb-metacarpal', 'thumb-phalanx-proximal'], ['thumb-phalanx-proximal', 'thumb-phalanx-distal'], ['thumb-phalanx-distal', 'thumb-tip'],
  ['wrist', 'index-finger-metacarpal'], ['index-finger-metacarpal', 'index-finger-phalanx-proximal'], ['index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate'], ['index-finger-phalanx-intermediate', 'index-finger-phalanx-distal'], ['index-finger-phalanx-distal', 'index-finger-tip'],
  ['wrist', 'middle-finger-metacarpal'], ['middle-finger-metacarpal', 'middle-finger-phalanx-proximal'], ['middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate'], ['middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal'], ['middle-finger-phalanx-distal', 'middle-finger-tip'],
  ['wrist', 'ring-finger-metacarpal'], ['ring-finger-metacarpal', 'ring-finger-phalanx-proximal'], ['ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate'], ['ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal'], ['ring-finger-phalanx-distal', 'ring-finger-tip'],
  ['wrist', 'pinky-finger-metacarpal'], ['pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal'], ['pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate'], ['pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal'], ['pinky-finger-phalanx-distal', 'pinky-finger-tip'],
  ['index-finger-phalanx-proximal', 'middle-finger-phalanx-proximal'],
  ['middle-finger-phalanx-proximal', 'ring-finger-phalanx-proximal'],
  ['ring-finger-phalanx-proximal', 'pinky-finger-phalanx-proximal'],
];

const UP_VEC = new THREE.Vector3(0, 1, 0);

function buildControllerCyberHand(accentHex) {
  const g = new THREE.Group();

  const palmMat = new THREE.MeshStandardMaterial({
    color: 0x131926,
    emissive: accentHex,
    emissiveIntensity: 0.22,
    metalness: 0.45,
    roughness: 0.35,
    transparent: true,
    opacity: 0.84,
  });
  const trimMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.9,
  });

  // Sculpted cyber palm shell
  const palm = new THREE.Mesh(new THREE.BoxGeometry(0.068, 0.022, 0.078), palmMat);
  palm.position.set(0, -0.008, 0.022);
  g.add(palm);

  // Glowing wrist cuff ring
  const cuff = new THREE.Mesh(new THREE.TorusGeometry(0.032, 0.0035, 10, 24), trimMat);
  cuff.position.set(0, -0.008, 0.066);
  g.add(cuff);

  // Extended pointing index finger (so user clearly sees pointing hand + poke tip!)
  const indexProx = new THREE.Mesh(new THREE.CylinderGeometry(0.0075, 0.0085, 0.044, 12), palmMat);
  indexProx.rotation.x = Math.PI / 2;
  indexProx.position.set(0, 0.002, -0.038);
  g.add(indexProx);

  const indexDist = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.0072, 0.036, 12), palmMat);
  indexDist.rotation.x = Math.PI / 2;
  indexDist.position.set(0, 0.003, -0.074);
  g.add(indexDist);

  // Glowing tactile fingertip orb for direct physical 3D key poking even with controllers!
  const tipOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.0095, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.95 })
  );
  tipOrb.position.set(0, 0.003, -0.096);
  g.add(tipOrb);

  // Curled support fingers (middle, ring, pinky) + thumb silhouette
  for (let i = 0; i < 3; i++) {
    const f = new THREE.Mesh(new THREE.CylinderGeometry(0.0062, 0.007, 0.036, 10), palmMat);
    f.rotation.x = Math.PI / 2 + 0.55;
    f.position.set(0.014 + i * 0.013, -0.018, -0.018 + i * 0.004);
    g.add(f);
  }
  const thumb = new THREE.Mesh(new THREE.CylinderGeometry(0.0075, 0.0085, 0.04, 10), palmMat);
  thumb.rotation.set(Math.PI / 2 - 0.25, 0, 0.55);
  thumb.position.set(-0.032, -0.006, -0.005);
  g.add(thumb);

  g.userData.pokeTipMesh = tipOrb;
  return g;
}

export class SpatialHandRig {
  constructor(renderer, scene, controllers, callbacks = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.controllers = controllers;
    this.callbacks = callbacks;

    this.hands = [0, 1].map((idx) => {
      const accentHex = idx === 0 ? 0x00e5ff : 0xd4af37;
      const xrHand = renderer.xr.getHand(idx);
      const visGroup = new THREE.Group();
      visGroup.visible = false;
      scene.add(visGroup);
      scene.add(xrHand);

      const jointMat = new THREE.MeshStandardMaterial({
        color: 0x162033,
        emissive: accentHex,
        emissiveIntensity: 0.35,
        metalness: 0.4,
        roughness: 0.3,
        transparent: true,
        opacity: 0.88,
      });
      const tipMat = new THREE.MeshBasicMaterial({
        color: 0x00e5ff,
        transparent: true,
        opacity: 0.96,
      });
      const boneMat = new THREE.MeshBasicMaterial({
        color: accentHex,
        transparent: true,
        opacity: 0.72,
      });

      const jointMeshes = new Map();
      for (const name of JOINT_NAMES) {
        const isTip = name.endsWith('-tip');
        const isIndexTip = name === 'index-finger-tip';
        const rad = isIndexTip ? 0.0105 : isTip ? 0.008 : name === 'wrist' ? 0.018 : 0.0075;
        const m = new THREE.Mesh(
          new THREE.SphereGeometry(rad, 12, 12),
          isIndexTip ? tipMat.clone() : jointMat
        );
        m.visible = false;
        visGroup.add(m);
        jointMeshes.set(name, m);
      }

      const boneMeshes = BONE_PAIRS.map(([a, b]) => {
        const geo = new THREE.CylinderGeometry(0.0042, 0.0042, 1, 8);
        const mesh = new THREE.Mesh(geo, boneMat);
        mesh.visible = false;
        visGroup.add(mesh);
        return { a, b, mesh };
      });

      // Glowing pinch feedback ring between thumb & index fingertips
      const pinchRing = new THREE.Mesh(
        new THREE.RingGeometry(0.008, 0.014, 24),
        new THREE.MeshBasicMaterial({ color: 0xf4d06f, side: THREE.DoubleSide, transparent: true, opacity: 0.0 })
      );
      pinchRing.visible = false;
      visGroup.add(pinchRing);

      // Hand aim laser ray (shown when bare-hand tracking is active and aiming at distant screens)
      const rayGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -1),
      ]);
      const handRayLine = new THREE.Line(
        rayGeo,
        new THREE.LineBasicMaterial({ color: accentHex, transparent: true, opacity: 0.62 })
      );
      handRayLine.visible = false;
      scene.add(handRayLine);

      // Visible 3D Cyber-Hand silhouette attached to Touch Controller (hidden automatically when bare hands appear)
      const ctrlHandMesh = buildControllerCyberHand(accentHex);
      if (controllers[idx]) {
        controllers[idx].add(ctrlHandMesh);
      }

      return {
        index: idx,
        accentHex,
        xrHand,
        visGroup,
        jointMeshes,
        boneMeshes,
        pinchRing,
        handRayLine,
        ctrlHandMesh,
        bareActive: false,
        pinching: false,
        middlePinching: false,
        aimOrigin: new THREE.Vector3(),
        aimDir: new THREE.Vector3(0, 0, -1),
        smoothDir: new THREE.Vector3(0, 0, -1),
        indexTipPos: new THREE.Vector3(),
        middleTipPos: new THREE.Vector3(),
        thumbTipPos: new THREE.Vector3(),
        pinchMidPos: new THREE.Vector3(),
        hasIndexTip: false,
        hasMiddleTip: false,
      };
    });

    this._tmpA = new THREE.Vector3();
    this._tmpB = new THREE.Vector3();
    this._tmpMid = new THREE.Vector3();
    this._tmpDir = new THREE.Vector3();
    this._tmpQuat = new THREE.Quaternion();
  }

  update(headPos) {
    const pokeTips = [];

    for (const h of this.hands) {
      const joints = h.xrHand.joints;
      const wrist = joints && joints['wrist'];
      const indexTip = joints && joints['index-finger-tip'];
      const thumbTip = joints && joints['thumb-tip'];
      const hasBare = Boolean(wrist && wrist.visible && indexTip && indexTip.visible && thumbTip && thumbTip.visible);

      h.bareActive = hasBare;
      h.visGroup.visible = hasBare;
      if (h.ctrlHandMesh) {
        h.ctrlHandMesh.visible = !hasBare;
      }

      if (hasBare) {
        // 1. Update all 25 joint spheres
        for (const name of JOINT_NAMES) {
          const j = joints[name];
          const m = h.jointMeshes.get(name);
          if (j && j.visible && m) {
            j.getWorldPosition(m.position);
            m.visible = true;
          } else if (m) {
            m.visible = false;
          }
        }

        // 2. Update connecting bone segments
        for (const bone of h.boneMeshes) {
          const ma = h.jointMeshes.get(bone.a);
          const mb = h.jointMeshes.get(bone.b);
          if (ma && mb && ma.visible && mb.visible) {
            this._tmpDir.subVectors(mb.position, ma.position);
            const len = this._tmpDir.length();
            if (len > 0.002) {
              this._tmpMid.addVectors(ma.position, mb.position).multiplyScalar(0.5);
              bone.mesh.position.copy(this._tmpMid);
              bone.mesh.scale.set(1, len, 1);
              this._tmpQuat.setFromUnitVectors(UP_VEC, this._tmpDir.normalize());
              bone.mesh.quaternion.copy(this._tmpQuat);
              bone.mesh.visible = true;
            } else {
              bone.mesh.visible = false;
            }
          } else {
            bone.mesh.visible = false;
          }
        }

        // 3. Track fingertips for direct physical 3D keyboard poking
        const idxMesh = h.jointMeshes.get('index-finger-tip');
        const midMesh = h.jointMeshes.get('middle-finger-tip');
        const thmMesh = h.jointMeshes.get('thumb-tip');
        const wstMesh = h.jointMeshes.get('wrist');
        const idxMeta = h.jointMeshes.get('index-finger-metacarpal');

        h.indexTipPos.copy(idxMesh.position);
        h.thumbTipPos.copy(thmMesh.position);
        h.hasIndexTip = true;
        pokeTips.push({ id: `hand-${h.index}-index`, pos: h.indexTipPos.clone(), isBare: true, handIndex: h.index });

        if (midMesh && midMesh.visible) {
          h.middleTipPos.copy(midMesh.position);
          h.hasMiddleTip = true;
          pokeTips.push({ id: `hand-${h.index}-middle`, pos: h.middleTipPos.clone(), isBare: true, handIndex: h.index });
        } else {
          h.hasMiddleTip = false;
        }

        // 4. Smoothed hand aim ray (shoulder/head-stabilized pinch ray like VisionOS/Quest!)
        h.pinchMidPos.addVectors(h.indexTipPos, h.thumbTipPos).multiplyScalar(0.5);
        h.aimOrigin.copy(h.pinchMidPos);
        if (wstMesh && idxMeta && idxMeta.visible) {
          // Blend wrist->knuckle direction with head->hand direction for rock-steady cursor aiming
          this._tmpA.subVectors(idxMeta.position, wstMesh.position).normalize();
          this._tmpB.subVectors(h.pinchMidPos, headPos).add(new THREE.Vector3(0, 0.14, 0)).normalize();
          this._tmpA.lerp(this._tmpB, 0.55).normalize();
          h.smoothDir.lerp(this._tmpA, 0.28).normalize();
          h.aimDir.copy(h.smoothDir);
        }

        // 5. Index+Thumb Pinch detection with anti-jitter hysteresis
        const pinchDist = h.indexTipPos.distanceTo(h.thumbTipPos);
        if (pinchDist < 0.055) {
          h.pinchRing.visible = true;
          h.pinchRing.position.copy(h.pinchMidPos);
          h.pinchRing.lookAt(headPos);
          const closeness = Math.max(0, Math.min(1, (0.055 - pinchDist) / 0.035));
          h.pinchRing.material.opacity = 0.25 + closeness * 0.72;
          h.pinchRing.material.color.setHex(h.pinching ? 0xf4d06f : 0x00e5ff);
          const sc = 1.4 - closeness * 0.6;
          h.pinchRing.scale.set(sc, sc, sc);
        } else {
          h.pinchRing.visible = false;
        }

        if (!h.pinching && pinchDist < 0.022) {
          h.pinching = true;
          idxMesh.material.color.setHex(0xf4d06f);
          if (this.callbacks.onPinchStart) this.callbacks.onPinchStart(h);
        } else if (h.pinching && pinchDist > 0.032) {
          h.pinching = false;
          idxMesh.material.color.setHex(0x00e5ff);
          if (this.callbacks.onPinchEnd) this.callbacks.onPinchEnd(h);
        }

        // 6. Middle+Thumb Pinch -> Right-Click!
        if (h.hasMiddleTip) {
          const midDist = h.middleTipPos.distanceTo(h.thumbTipPos);
          if (!h.middlePinching && midDist < 0.021) {
            h.middlePinching = true;
            if (this.callbacks.onRightPinch) this.callbacks.onRightPinch(h);
          } else if (h.middlePinching && midDist > 0.032) {
            h.middlePinching = false;
          }
        }
      } else {
        // Release stuck pinch if hand leaves camera view
        if (h.pinching) {
          h.pinching = false;
          if (this.callbacks.onPinchEnd) this.callbacks.onPinchEnd(h);
        }
        h.middlePinching = false;
        h.handRayLine.visible = false;

        // Export controller cyber-hand fingertip orb so controllers can ALSO physically poke 3D keys!
        const ctrl = this.controllers[h.index];
        if (ctrl && h.ctrlHandMesh && h.ctrlHandMesh.userData.pokeTipMesh) {
          const tipWorld = new THREE.Vector3();
          h.ctrlHandMesh.userData.pokeTipMesh.getWorldPosition(tipWorld);
          if (tipWorld.lengthSq() > 0.0001) {
            pokeTips.push({ id: `ctrl-${h.index}-tip`, pos: tipWorld, isBare: false, handIndex: h.index });
          }
        }
      }
    }

    return pokeTips;
  }

  updateHandRayVisual(hand, hitDist, colorHex) {
    if (!hand.bareActive) {
      hand.handRayLine.visible = false;
      return;
    }
    const len = Math.max(0.08, Math.min(3.4, hitDist || 2.2));
    const end = this._tmpB.copy(hand.aimOrigin).addScaledVector(hand.aimDir, len);
    const pos = hand.handRayLine.geometry.attributes.position;
    pos.setXYZ(0, hand.aimOrigin.x, hand.aimOrigin.y, hand.aimOrigin.z);
    pos.setXYZ(1, end.x, end.y, end.z);
    pos.needsUpdate = true;
    hand.handRayLine.material.color.setHex(colorHex || hand.accentHex);
    hand.handRayLine.visible = true;
  }

  getActiveBareHands() {
    return this.hands.filter((h) => h.bareActive);
  }
}
