/* Classic Web Worker for on-device MediaPipe FaceLandmarker inference.
 * All assets are served same-origin from /vendor/mediapipe/.
 * Landmarks stay strictly in transient Worker RAM and are never persisted or sent externally.
 */
'use strict';

// Defense-in-depth: block any external telemetry/logging requests (e.g. odml.pa.googleapis.com)
// inside the worker in addition to server Content-Security-Policy connect-src restrictions.
(function lockWorkerNetworkToSameOrigin() {
  const origin = self.location?.origin || '';
  function isAllowedUrl(input) {
    try {
      const raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
      if (raw.startsWith('data:') || raw.startsWith('blob:')) return false;
      const parsed = new URL(raw, self.location.href);
      return parsed.origin === origin;
    } catch {
      return false;
    }
  }
  if (typeof self.fetch === 'function') {
    const nativeFetch = self.fetch.bind(self);
    self.fetch = function guardedFetch(input, init) {
      if (!isAllowedUrl(input)) {
        return Promise.reject(new TypeError('External network request blocked by local face worker policy.'));
      }
      return nativeFetch(input, init);
    };
  }
  if (typeof self.XMLHttpRequest === 'function') {
    const NativeXHR = self.XMLHttpRequest;
    const nativeOpen = NativeXHR.prototype.open;
    const nativeSend = NativeXHR.prototype.send;
    NativeXHR.prototype.open = function guardedOpen(method, url, ...rest) {
      this.__blockedByOriginPolicy = !isAllowedUrl(url);
      if (this.__blockedByOriginPolicy) return;
      return nativeOpen.call(this, method, url, ...rest);
    };
    NativeXHR.prototype.send = function guardedSend(...args) {
      if (this.__blockedByOriginPolicy) {
        try {
          if (typeof this.onerror === 'function') this.onerror(new Event('error'));
        } catch { /* Ignore blocked telemetry callbacks. */ }
        return;
      }
      return nativeSend.apply(this, args);
    };
  }
  if (self.navigator && typeof self.navigator.sendBeacon === 'function') {
    self.navigator.sendBeacon = () => false;
  }
})();

// Canonical ordered MediaPipe FaceLandmarker (478-point) indices verified from @mediapipe/tasks-vision@1.3.0.
const FACE_OVAL_IDX = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
  397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
  172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109
];
const LEFT_EYE_IDX = [263, 466, 388, 387, 386, 385, 384, 398, 362, 382, 381, 380, 374, 373, 390, 249];
const RIGHT_EYE_IDX = [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7];
const LEFT_EYE_LOWER_IDX = [362, 382, 381, 380, 374, 373, 390, 249, 263];
const RIGHT_EYE_LOWER_IDX = [133, 155, 154, 153, 145, 144, 163, 7, 33];
const LEFT_EYEBROW_IDX = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276];
const RIGHT_EYEBROW_IDX = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46];
const OUTER_LIPS_IDX = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146];
const NOSTRIL_GUARD_IDX = [98, 97, 2, 326, 327, 294, 4, 64];

let landmarker = null;
let loadedNumFaces = 0;
let activeDelegate = 'CPU';
let lastTimestampMs = 0;
let closed = false;
let initGeneration = 0;
let runtimeImported = false;
let scratchCanvas = null;
let scratchCtx = null;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function pickPoints(lms, indices) {
  const out = new Array(indices.length * 2);
  for (let i = 0; i < indices.length; i++) {
    const p = lms[indices[i]];
    out[i * 2] = p ? p.x : 0;
    out[i * 2 + 1] = p ? p.y : 0;
  }
  return out;
}

function meanPoint(lms, indices) {
  let sx = 0, sy = 0, n = 0;
  for (let i = 0; i < indices.length; i++) {
    const p = lms[indices[i]];
    if (p) { sx += p.x; sy += p.y; n++; }
  }
  return n ? [sx / n, sy / n] : [0, 0];
}

function dist2(ax, ay, bx, by) {
  return Math.hypot(ax - bx, ay - by);
}

// Extract compact, transient per-face geometry (zero identity embeddings, zero blendshapes).
function extractFaceGeometry(lms, aspect) {
  if (!lms || lms.length < 468) return null;
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (let i = 0; i < FACE_OVAL_IDX.length; i++) {
    const p = lms[FACE_OVAL_IDX[i]];
    if (!p) continue;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const bw = Math.max(0.001, maxX - minX);
  const bh = Math.max(0.001, maxY - minY);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;

  const leftEyeCenter = lms.length >= 478 ? meanPoint(lms, [473, 474, 475, 476, 477]) : meanPoint(lms, [263, 362, 386, 374]);
  const rightEyeCenter = lms.length >= 478 ? meanPoint(lms, [468, 469, 470, 471, 472]) : meanPoint(lms, [33, 133, 159, 145]);

  const lOut = lms[263], lIn = lms[362], rOut = lms[33], rIn = lms[133];
  const leftEyeWidth = lOut && lIn ? dist2((lOut.x - lIn.x) * aspect, lOut.y - lIn.y, 0, 0) : bw * 0.22;
  const rightEyeWidth = rOut && rIn ? dist2((rOut.x - rIn.x) * aspect, rOut.y - rIn.y, 0, 0) : bw * 0.22;
  const leftEyeRadius = clamp(leftEyeWidth * 0.85, 0.014, 0.14);
  const rightEyeRadius = clamp(rightEyeWidth * 0.85, 0.014, 0.14);

  const noseTip = lms[1] || { x: cx, y: cy };
  const leftEdge = lms[454] || { x: maxX, y: cy };
  const rightEdge = lms[234] || { x: minX, y: cy };
  const foreheadTop = lms[10] || { x: cx, y: minY };
  const chin = lms[152] || { x: cx, y: maxY };

  // Frontal pose confidence from horizontal nose symmetry & vertical eye-mouth balance.
  const dLeft = dist2(noseTip.x, noseTip.y, leftEdge.x, leftEdge.y);
  const dRight = dist2(noseTip.x, noseTip.y, rightEdge.x, rightEdge.y);
  const horizSym = dLeft + dRight > 1e-4 ? dLeft / (dLeft + dRight) : 0.5;
  const yawTrust = clamp(1.0 - Math.max(0, Math.abs(horizSym - 0.5) - 0.12) / 0.18, 0, 1);

  const eyeMidY = (leftEyeCenter[1] + rightEyeCenter[1]) * 0.5;
  const mouthMid = lms[13] || { x: cx, y: cy + bh * 0.2 };
  const topToEye = Math.max(1e-4, eyeMidY - foreheadTop.y);
  const eyeToMouth = Math.max(1e-4, mouthMid.y - eyeMidY);
  const mouthToChin = Math.max(1e-4, chin.y - mouthMid.y);
  const pitchRatio = eyeToMouth / Math.max(1e-4, topToEye + eyeToMouth + mouthToChin);
  const pitchTrust = clamp(1.0 - Math.max(0, Math.abs(pitchRatio - 0.34) - 0.12) / 0.18, 0, 1);

  // Small-face and crop-border safety factors.
  const sizeTrust = clamp((bh - 0.09) / 0.11, 0, 1);
  const margin = Math.min(minX, 1 - maxX, minY, 1 - maxY);
  const borderTrust = clamp((margin - 0.01) / 0.05, 0, 1);
  const poseTrust = yawTrust * pitchTrust;

  // Jawline contour anchors (subject's left & right mid-jaw) and inward pull vectors.
  const jawLeftPt = meanPoint(lms, [361, 288, 397, 365]);
  const jawRightPt = meanPoint(lms, [132, 58, 172, 136]);
  const jawTarget = [
    (noseTip.x * 0.45 + chin.x * 0.55),
    (noseTip.y * 0.35 + chin.y * 0.65)
  ];
  const jlDx = jawTarget[0] - jawLeftPt[0], jlDy = jawTarget[1] - jawLeftPt[1];
  const jlLen = Math.hypot(jlDx, jlDy) || 1;
  const jrDx = jawTarget[0] - jawRightPt[0], jrDy = jawTarget[1] - jawRightPt[1];
  const jrLen = Math.hypot(jrDx, jrDy) || 1;
  const jawRadius = clamp(Math.max(bw * aspect, bh) * 0.34, 0.03, 0.26);

  // Face local down unit vector (for under-eye crescent placement & cheek reference).
  const fx = chin.x - foreheadTop.x, fy = chin.y - foreheadTop.y;
  const fLen = Math.hypot(fx, fy) || 1;
  const downX = fx / fLen, downY = fy / fLen;

  return {
    box: [minX, minY, maxX, maxY],
    center: [cx, cy],
    size: [bw, bh],
    down: [downX, downY],
    oval: pickPoints(lms, FACE_OVAL_IDX),
    leftEye: pickPoints(lms, LEFT_EYE_IDX),
    rightEye: pickPoints(lms, RIGHT_EYE_IDX),
    leftEyeLower: pickPoints(lms, LEFT_EYE_LOWER_IDX),
    rightEyeLower: pickPoints(lms, RIGHT_EYE_LOWER_IDX),
    leftBrow: pickPoints(lms, LEFT_EYEBROW_IDX),
    rightBrow: pickPoints(lms, RIGHT_EYEBROW_IDX),
    lips: pickPoints(lms, OUTER_LIPS_IDX),
    nostrils: pickPoints(lms, NOSTRIL_GUARD_IDX),
    eyeL: [leftEyeCenter[0], leftEyeCenter[1], leftEyeRadius],
    eyeR: [rightEyeCenter[0], rightEyeCenter[1], rightEyeRadius],
    jawL: [jawLeftPt[0], jawLeftPt[1], jawRadius, jlDx / jlLen, jlDy / jlLen],
    jawR: [jawRightPt[0], jawRightPt[1], jawRadius, jrDx / jrLen, jrDy / jrLen],
    poseTrust,
    sizeTrust,
    borderTrust
  };
}

function closeLandmarker() {
  if (landmarker) {
    const inst = landmarker;
    landmarker = null;
    loadedNumFaces = 0;
    try { inst.close(); } catch { /* Ignore close errors during teardown. */ }
  }
}

function getDetectSource(frame) {
  if (frame && typeof frame.width === 'number' && typeof frame.height === 'number' && typeof ImageBitmap !== 'undefined' && frame instanceof ImageBitmap) {
    if (typeof OffscreenCanvas !== 'undefined') {
      if (!scratchCanvas || scratchCanvas.width !== frame.width || scratchCanvas.height !== frame.height) {
        scratchCanvas = new OffscreenCanvas(frame.width, frame.height);
        scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (scratchCtx) {
        scratchCtx.drawImage(frame, 0, 0);
        return scratchCtx.getImageData(0, 0, frame.width, frame.height);
      }
    }
    return frame;
  }
  return frame;
}

async function initEngine(msg) {
  const myGen = ++initGeneration;
  closed = false;
  const maxFaces = clamp(Number(msg.maxFaces) || 4, 1, 4);
  const wasmPath = msg.wasmPath || '/vendor/mediapipe/wasm';
  const modelPath = msg.modelPath || '/vendor/mediapipe/models/face_landmarker.task';
  const bundlePath = msg.bundlePath || '/vendor/mediapipe/vision_bundle.js';
  const requestedDelegate = msg.delegate === 'GPU' ? 'GPU' : 'CPU';

  if (landmarker && loadedNumFaces === maxFaces && activeDelegate === requestedDelegate) {
    self.postMessage({ type: 'ready', delegate: activeDelegate, maxFaces: loadedNumFaces, initId: msg.initId });
    return;
  }

  closeLandmarker();

  // MediaPipe Tasks Vision WebAssembly GraphRunner requires an OffscreenCanvas with WebGL inside a Worker
  // (even when running the CPU inference delegate). Probe cleanly BEFORE downloading 15MB+ WASM/model assets
  // so unsupported environments (e.g. iPadOS < 17 or desktop WinCairo WebKit) fail fast with zero wasted traffic.
  function probeWorkerOffscreenWebGL() {
    if (typeof OffscreenCanvas === 'undefined') return false;
    try {
      const probe = new OffscreenCanvas(1, 1);
      const gl = probe.getContext('webgl2') || probe.getContext('webgl');
      if (!gl) return false;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return true;
    } catch {
      return false;
    }
  }

  if (!probeWorkerOffscreenWebGL()) {
    self.postMessage({
      type: 'error',
      stage: 'init',
      initId: msg.initId,
      code: 'OFFSCREEN_WEBGL_UNSUPPORTED',
      unsupported: true,
      message: '이 브라우저 워커에서는 실시간 얼굴 보정(OffscreenCanvas WebGL)을 지원하지 않아 기본 필터로 동작해요.'
    });
    return;
  }

  try {
    if (!runtimeImported) {
      importScripts(bundlePath);
      runtimeImported = true;
    }
    const Vision = self.Vision;
    if (!Vision?.FilesetResolver || !Vision?.FaceLandmarker) {
      throw new Error('MediaPipe FaceLandmarker runtime unavailable.');
    }
    const fileset = await Vision.FilesetResolver.forVisionTasks(wasmPath);
    if (closed || myGen !== initGeneration) return;

    // Explicitly pass an OffscreenCanvas so MediaPipe never falls back to DOM `document.createElement('canvas')`
    // inside a Classic Worker (including on Safari builds whose UA check differs).
    const workerCanvas = new OffscreenCanvas(1, 1);
    const created = await Vision.FaceLandmarker.createFromOptions(fileset, {
      canvas: workerCanvas,
      baseOptions: {
        modelAssetPath: modelPath,
        delegate: requestedDelegate
      },
      runningMode: 'VIDEO',
      numFaces: maxFaces,
      minFaceDetectionConfidence: 0.48,
      minFacePresenceConfidence: 0.48,
      minTrackingConfidence: 0.45,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false
    });

    if (closed || myGen !== initGeneration) {
      try { created.close(); } catch { /* Late-init cleanup. */ }
      return;
    }

    landmarker = created;
    loadedNumFaces = maxFaces;
    activeDelegate = requestedDelegate;
    lastTimestampMs = 0;
    self.postMessage({ type: 'ready', delegate: activeDelegate, maxFaces: loadedNumFaces, initId: msg.initId });
  } catch (error) {
    if (closed || myGen !== initGeneration) return;
    self.postMessage({
      type: 'error',
      stage: 'init',
      initId: msg.initId,
      message: error?.message || '얼굴 보정 엔진을 준비하지 못했어요.'
    });
  }
}

function handleDetect(msg) {
  const frame = msg.bitmap || msg.imageData || null;
  const started = performance.now();
  try {
    if (closed || !landmarker || !frame) {
      self.postMessage({
        type: 'result',
        generation: msg.generation,
        frameId: msg.frameId,
        capturedAt: msg.capturedAt,
        coordKey: msg.coordKey,
        faces: [],
        inferenceMs: 0,
        skipped: true
      });
      return;
    }
    const rawTs = Number(msg.timestampMs) || performance.now();
    const ts = rawTs > lastTimestampMs ? rawTs : lastTimestampMs + 1;
    lastTimestampMs = ts;

    const source = getDetectSource(frame);
    const aspect = (frame.width && frame.height) ? (frame.width / frame.height) : 1;
    const res = landmarker.detectForVideo(source, ts);
    const rawFaces = Array.isArray(res?.faceLandmarks) ? res.faceLandmarks : [];
    const faces = [];
    for (let i = 0; i < rawFaces.length; i++) {
      const geo = extractFaceGeometry(rawFaces[i], aspect);
      if (geo) faces.push(geo);
    }
    self.postMessage({
      type: 'result',
      generation: msg.generation,
      frameId: msg.frameId,
      capturedAt: msg.capturedAt,
      coordKey: msg.coordKey,
      faces,
      inferenceMs: Math.round((performance.now() - started) * 10) / 10
    });
  } catch (error) {
    self.postMessage({
      type: 'error',
      stage: 'detect',
      generation: msg.generation,
      frameId: msg.frameId,
      message: error?.message || '얼굴 좌표 추론에 실패했어요.'
    });
  } finally {
    if (msg.bitmap && typeof msg.bitmap.close === 'function') {
      try { msg.bitmap.close(); } catch { /* Ignore close error. */ }
    }
  }
}

self.onmessage = event => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    initEngine(msg);
  } else if (msg.type === 'detect') {
    handleDetect(msg);
  } else if (msg.type === 'reset') {
    lastTimestampMs = 0;
  } else if (msg.type === 'close') {
    closed = true;
    initGeneration++;
    closeLandmarker();
    scratchCanvas = null;
    scratchCtx = null;
    self.postMessage({ type: 'closed' });
  }
};
