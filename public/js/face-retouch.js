// On-device iPad face landmark retouch controller:
// - Classic Web Worker scheduling (8fps start, max 1 in-flight, latest-frame drop backpressure)
// - App-side multi-face tracking (IoU + center matching, One-Euro/EMA smoothing, fade-in/out)
// - 4-channel max-blended mask rasterization (skin, under-eye, local tone, blemish core) without ctx.filter
// - Bounded reverse-UV warp uniform packing (strictly 0 when strongAllowed !== true)
// - All landmarks remain strictly transient in RAM/GPU; never persisted or transmitted externally.

export const MAX_RETOUCH_FACES = 4;
export const MASK_SIZE = 256;

const DEFAULT_INTERVAL_MS = 125; // 8fps start value (experimental baseline, not a hardware guarantee)
const DEGRADED_INTERVAL_MS = 200; // 5fps degraded cadence
const INFERENCE_TIMEOUT_MS = 900;
const WARMUP_TIMEOUT_MS = 12000;
const MAX_RESULT_AGE_MS = 350;
const STALE_CLEAR_MS = 650;
const FADE_IN_MS = 180;
const FADE_OUT_MS = 250;
const MAX_CONSECUTIVE_ERRORS = 3;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function resolveRetouchProfile({
  enabled = true,
  participantOn = false,
  strongAllowed = false,
  preset = 'subtle',
  qualityTier = 1
} = {}) {
  if (!enabled || !participantOn) {
    return {
      active: false,
      strongActive: false,
      skin: 0,
      tone: 0,
      underEye: 0,
      blemish: 0,
      eyeScale: 0,
      jawSlim: 0,
      tapMode: 0
    };
  }
  const balanced = preset === 'balanced';
  const strong = strongAllowed === true;
  const degraded = qualityTier <= 0;

  // Hard cap: when strongAllowed is false, warp is strictly 0 at both runtime and shader levels.
  let skin = balanced ? 0.44 : 0.34;
  let tone = balanced ? 0.105 : 0.085;
  let underEye = balanced ? 0.28 : 0.22;
  let blemish = balanced ? 0.50 : 0.40;
  let eyeScale = 0;
  let jawSlim = 0;

  if (strong) {
    skin = balanced ? 0.52 : 0.42;
    tone = balanced ? 0.115 : 0.095;
    underEye = balanced ? 0.32 : 0.26;
    blemish = balanced ? 0.56 : 0.46;
    eyeScale = balanced ? 0.12 : 0.095;
    jawSlim = balanced ? 0.032 : 0.024;
  }

  if (degraded) {
    // Under heavy load, drop warp & blemish micro-pass first while preserving 30fps base capture.
    skin *= 0.72;
    tone *= 0.85;
    underEye *= 0.55;
    blemish = 0;
    eyeScale = 0;
    jawSlim = 0;
  }

  return {
    active: true,
    strongActive: strong && !degraded,
    skin: clamp(skin, 0, 0.58),
    tone: clamp(tone, 0, 0.14),
    underEye: clamp(underEye, 0, 0.36),
    blemish: clamp(blemish, 0, 0.62),
    eyeScale: strong && !degraded ? clamp(eyeScale, 0, 0.14) : 0,
    jawSlim: strong && !degraded ? clamp(jawSlim, 0, 0.038) : 0,
    tapMode: degraded ? 0 : 1
  };
}

function boxIoU(a, b) {
  const ix0 = Math.max(a[0], b[0]), iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]), iy1 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix1 - ix0), ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(1e-6, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1e-6, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

// Lightweight One-Euro-style velocity-adaptive alpha: smooth when still, responsive when moving.
function adaptiveAlpha(dtSec, deltaMag, minAlpha = 0.22, maxAlpha = 0.78) {
  const dt = clamp(dtSec || 0.125, 0.016, 0.5);
  const speed = deltaMag / dt;
  const t = clamp((speed - 0.04) / 0.45, 0, 1);
  return lerp(minAlpha, maxAlpha, t);
}

function smoothNumberArray(prev, next, alpha) {
  if (!prev || prev.length !== next.length) return next.slice();
  const out = new Array(next.length);
  for (let i = 0; i < next.length; i++) out[i] = lerp(prev[i], next[i], alpha);
  return out;
}

function cloneFace(face) {
  return {
    box: face.box.slice(),
    center: face.center.slice(),
    size: face.size.slice(),
    down: face.down.slice(),
    oval: face.oval.slice(),
    leftEye: face.leftEye.slice(),
    rightEye: face.rightEye.slice(),
    leftEyeLower: face.leftEyeLower.slice(),
    rightEyeLower: face.rightEyeLower.slice(),
    leftBrow: face.leftBrow.slice(),
    rightBrow: face.rightBrow.slice(),
    lips: face.lips.slice(),
    nostrils: face.nostrils.slice(),
    eyeL: face.eyeL.slice(),
    eyeR: face.eyeR.slice(),
    jawL: face.jawL.slice(),
    jawR: face.jawR.slice(),
    poseTrust: face.poseTrust,
    sizeTrust: face.sizeTrust,
    borderTrust: face.borderTrust
  };
}

function blendFace(prev, next, dtSec) {
  const move = Math.hypot(next.center[0] - prev.center[0], next.center[1] - prev.center[1]);
  const a = adaptiveAlpha(dtSec, move);
  const merged = {
    box: smoothNumberArray(prev.box, next.box, a),
    center: smoothNumberArray(prev.center, next.center, a),
    size: smoothNumberArray(prev.size, next.size, a),
    down: smoothNumberArray(prev.down, next.down, a),
    oval: smoothNumberArray(prev.oval, next.oval, a),
    leftEye: smoothNumberArray(prev.leftEye, next.leftEye, a),
    rightEye: smoothNumberArray(prev.rightEye, next.rightEye, a),
    leftEyeLower: smoothNumberArray(prev.leftEyeLower, next.leftEyeLower, a),
    rightEyeLower: smoothNumberArray(prev.rightEyeLower, next.rightEyeLower, a),
    leftBrow: smoothNumberArray(prev.leftBrow, next.leftBrow, a),
    rightBrow: smoothNumberArray(prev.rightBrow, next.rightBrow, a),
    lips: smoothNumberArray(prev.lips, next.lips, a),
    nostrils: smoothNumberArray(prev.nostrils, next.nostrils, a),
    eyeL: smoothNumberArray(prev.eyeL, next.eyeL, a),
    eyeR: smoothNumberArray(prev.eyeR, next.eyeR, a),
    jawL: smoothNumberArray(prev.jawL, next.jawL, a),
    jawR: smoothNumberArray(prev.jawR, next.jawR, a),
    poseTrust: lerp(prev.poseTrust, next.poseTrust, a),
    sizeTrust: lerp(prev.sizeTrust, next.sizeTrust, a),
    borderTrust: lerp(prev.borderTrust, next.borderTrust, a)
  };
  const dLen = Math.hypot(merged.down[0], merged.down[1]) || 1;
  merged.down[0] /= dLen;
  merged.down[1] /= dLen;
  return merged;
}

function tracePolygon(ctx, pts, size, cx = 0, cy = 0, scale = 1) {
  if (!pts || pts.length < 6) return false;
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 2) {
    const x = (cx + (pts[i] - cx) * scale) * size;
    const y = (cy + (pts[i + 1] - cy) * scale) * size;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  return true;
}

function computeOverlapFactors(tracks) {
  const factors = tracks.map(() => 1);
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i].face, b = tracks[j].face;
      const iou = boxIoU(a.box, b.box);
      const rA = Math.max(a.size[0], a.size[1]) * 0.55;
      const rB = Math.max(b.size[0], b.size[1]) * 0.55;
      const dist = Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]);
      const prox = clamp((dist - (rA + rB) * 0.65) / Math.max(0.05, (rA + rB) * 0.35), 0, 1);
      const guard = iou > 0.1 ? 0 : prox;
      factors[i] = Math.min(factors[i], guard);
      factors[j] = Math.min(factors[j], guard);
    }
  }
  return factors;
}

// Rasterizes 4-channel face masks (R=skin, G=underEye, B=tone, A=blemishCore) using pure Canvas 2D
// shapes/gradients (strictly NO ctx.filter) and per-channel max-blend across multiple faces.
export function createMaskRasterizer(size = MASK_SIZE) {
  const scratch = document.createElement('canvas');
  scratch.width = scratch.height = size;
  const sctx = scratch.getContext('2d', { willReadFrequently: true });
  const pixels = new Uint8Array(size * size * 4);

  function fillFeatheredPoly(pts, cx, cy, layers, colorStr) {
    for (const [scale, alpha] of layers) {
      sctx.globalAlpha = alpha;
      sctx.fillStyle = colorStr;
      if (tracePolygon(sctx, pts, size, cx, cy, scale)) sctx.fill();
    }
    sctx.globalAlpha = 1;
  }

  function cutProtectedFeature(pts, expandPx) {
    if (!pts || pts.length < 6) return;
    sctx.save();
    sctx.globalCompositeOperation = 'destination-out';
    sctx.lineJoin = 'round';
    sctx.lineCap = 'round';
    if (tracePolygon(sctx, pts, size)) {
      sctx.fillStyle = '#000';
      sctx.fill();
      if (expandPx > 0) {
        // Two soft concentric strokes feather the cutout edge cleanly without ctx.filter.
        sctx.strokeStyle = 'rgba(0,0,0,0.92)';
        sctx.lineWidth = expandPx * 1.1;
        sctx.stroke();
        sctx.strokeStyle = 'rgba(0,0,0,0.45)';
        sctx.lineWidth = expandPx * 2.1;
        sctx.stroke();
      }
    }
    sctx.restore();
  }

  function drawUnderEyeCrescent(lowerPts, eyePoly, down, bh, weight) {
    if (!lowerPts || lowerPts.length < 6 || weight <= 0.01) return;
    const dx = down[0], dy = down[1];
    const innerOff = bh * 0.025;
    const outerOff = bh * 0.135;
    const n = lowerPts.length / 2;
    const poly = [];
    for (let i = 0; i < n; i++) {
      poly.push(lowerPts[i * 2] + dx * innerOff, lowerPts[i * 2 + 1] + dy * innerOff);
    }
    for (let i = n - 1; i >= 0; i--) {
      const arch = Math.sin((i / Math.max(1, n - 1)) * Math.PI);
      const depth = innerOff + (outerOff - innerOff) * (0.45 + 0.55 * arch);
      poly.push(lowerPts[i * 2] + dx * depth, lowerPts[i * 2 + 1] + dy * depth);
    }
    let pcx = 0, pcy = 0;
    for (let i = 0; i < poly.length; i += 2) { pcx += poly[i]; pcy += poly[i + 1]; }
    pcx /= (poly.length / 2);
    pcy /= (poly.length / 2);

    fillFeatheredPoly(poly, pcx, pcy, [
      [1.06, 0.25 * weight],
      [0.92, 0.45 * weight],
      [0.74, 0.72 * weight]
    ], '#ffffff');
    // Strictly protect eye & lower lashes from under-eye brightening.
    cutProtectedFeature(eyePoly, Math.max(1.5, bh * size * 0.032));
  }

  function mergeChannelFromScratch(channelOffset, box, scale = 1) {
    const x0 = Math.max(0, Math.floor((box[0] - 0.08) * size));
    const y0 = Math.max(0, Math.floor((box[1] - 0.08) * size));
    const x1 = Math.min(size - 1, Math.ceil((box[2] + 0.08) * size));
    const y1 = Math.min(size - 1, Math.ceil((box[3] + 0.08) * size));
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (w <= 0 || h <= 0) return;
    const data = sctx.getImageData(x0, y0, w, h).data;
    for (let row = 0; row < h; row++) {
      const dstRow = (y0 + row) * size + x0;
      const srcRow = row * w;
      for (let col = 0; col < w; col++) {
        const a = data[(srcRow + col) * 4 + 3];
        if (!a) continue;
        const val = Math.min(255, Math.round(a * scale));
        const idx = (dstRow + col) * 4 + channelOffset;
        if (val > pixels[idx]) pixels[idx] = val; // Per-channel MAX blend (never additive double-blur)
      }
    }
  }

  function rasterize(tracks, profile) {
    pixels.fill(0);
    if (!profile?.active || !tracks?.length) return pixels;

    for (let i = 0; i < tracks.length && i < MAX_RETOUCH_FACES; i++) {
      const tr = tracks[i];
      const op = clamp(tr.opacity, 0, 1);
      if (op <= 0.01) continue;
      const f = tr.face;
      const [cx, cy] = f.center;
      const [bw, bh] = f.size;
      const featPad = Math.max(1.8, bh * size * 0.038);

      // Channel R (0): Feathered skin mask minus eyes, eyebrows, lips, nostrils.
      if (profile.skin > 0.001) {
        sctx.clearRect(0, 0, size, size);
        fillFeatheredPoly(f.oval, cx, cy, [
          [1.00, 0.20],
          [0.95, 0.40],
          [0.89, 0.65],
          [0.82, 0.90]
        ], '#ffffff');
        cutProtectedFeature(f.leftEye, featPad * 1.15);
        cutProtectedFeature(f.rightEye, featPad * 1.15);
        cutProtectedFeature(f.leftBrow, featPad * 0.9);
        cutProtectedFeature(f.rightBrow, featPad * 0.9);
        cutProtectedFeature(f.lips, featPad * 0.95);
        cutProtectedFeature(f.nostrils, featPad * 0.75);
        mergeChannelFromScratch(0, f.box, op);
      }

      // Channel G (1): Precise under-eye crescent ROI (faded out on side pose / tiny face).
      const ueTrust = op * clamp(f.poseTrust, 0, 1) * clamp(f.sizeTrust, 0, 1);
      if (profile.underEye > 0.001 && ueTrust > 0.02) {
        sctx.clearRect(0, 0, size, size);
        drawUnderEyeCrescent(f.leftEyeLower, f.leftEye, f.down, bh, 1.0);
        drawUnderEyeCrescent(f.rightEyeLower, f.rightEye, f.down, bh, 1.0);
        mergeChannelFromScratch(1, f.box, ueTrust);
      }

      // Channel B (2): Soft wide face local exposure/shadow-lift zone (radial feathered, zero halo).
      if (profile.tone > 0.001) {
        sctx.clearRect(0, 0, size, size);
        sctx.save();
        sctx.translate(cx * size, cy * size);
        const rx = Math.max(4, bw * size * 0.56);
        const ry = Math.max(4, bh * size * 0.56);
        sctx.scale(rx, ry);
        const grad = sctx.createRadialGradient(0, 0, 0.15, 0, 0, 1.0);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(0.6, 'rgba(255,255,255,0.72)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        sctx.fillStyle = grad;
        sctx.beginPath();
        sctx.arc(0, 0, 1.0, 0, Math.PI * 2);
        sctx.fill();
        sctx.restore();
        mergeChannelFromScratch(2, f.box, op);
      }

      // Channel A (3): Conservative interior skin core for bounded blemish outlier softening.
      const blemishTrust = op * clamp(f.poseTrust, 0, 1) * clamp(f.sizeTrust, 0, 1);
      if (profile.blemish > 0.001 && blemishTrust > 0.02) {
        sctx.clearRect(0, 0, size, size);
        fillFeatheredPoly(f.oval, cx, cy, [
          [0.86, 0.35],
          [0.78, 0.75],
          [0.70, 1.00]
        ], '#ffffff');
        cutProtectedFeature(f.leftEye, featPad * 1.45);
        cutProtectedFeature(f.rightEye, featPad * 1.45);
        cutProtectedFeature(f.leftBrow, featPad * 1.25);
        cutProtectedFeature(f.rightBrow, featPad * 1.25);
        cutProtectedFeature(f.lips, featPad * 1.25);
        cutProtectedFeature(f.nostrils, featPad * 1.15);
        mergeChannelFromScratch(3, f.box, blemishTrust);
      }
    }

    return pixels;
  }

  function dispose() {
    scratch.width = 0;
    scratch.height = 0;
  }

  return { size, pixels, rasterize, dispose };
}

export function packWarpUniforms(tracks, profile) {
  const eyeL = new Float32Array(MAX_RETOUCH_FACES * 4);
  const eyeR = new Float32Array(MAX_RETOUCH_FACES * 4);
  const jawL = new Float32Array(MAX_RETOUCH_FACES * 4);
  const jawR = new Float32Array(MAX_RETOUCH_FACES * 4);
  const jawDir = new Float32Array(MAX_RETOUCH_FACES * 4);
  const downDir = new Float32Array(MAX_RETOUCH_FACES * 2);

  if (!profile?.active || !tracks?.length) {
    return { faceCount: 0, warpActive: false, eyeL, eyeR, jawL, jawR, jawDir, downDir };
  }

  const overlapGuards = computeOverlapFactors(tracks);
  let count = 0;
  let warpActive = false;
  const allowWarp = profile.strongActive && (profile.eyeScale > 0.0005 || profile.jawSlim > 0.0005);

  for (let i = 0; i < tracks.length && count < MAX_RETOUCH_FACES; i++) {
    const tr = tracks[i];
    const op = clamp(tr.opacity, 0, 1);
    if (op <= 0.01) continue;
    const f = tr.face;
    const wBase = op * clamp(f.poseTrust, 0, 1) * clamp(f.sizeTrust, 0, 1) * clamp(f.borderTrust, 0, 1) * overlapGuards[i];
    const eyeStr = allowWarp ? clamp(profile.eyeScale * wBase, 0, 0.14) : 0;
    const jawStr = allowWarp ? clamp(profile.jawSlim * wBase, 0, 0.038) : 0;
    if (eyeStr > 0.0005 || jawStr > 0.0005) warpActive = true;

    const o = count * 4;
    // Convert top-down normalized ROI Y into GL bottom-up ROI UV (1 - y) and flip vector Y.
    eyeL[o] = f.eyeL[0];
    eyeL[o + 1] = 1 - f.eyeL[1];
    eyeL[o + 2] = f.eyeL[2];
    eyeL[o + 3] = eyeStr;

    eyeR[o] = f.eyeR[0];
    eyeR[o + 1] = 1 - f.eyeR[1];
    eyeR[o + 2] = f.eyeR[2];
    eyeR[o + 3] = eyeStr;

    jawL[o] = f.jawL[0];
    jawL[o + 1] = 1 - f.jawL[1];
    jawL[o + 2] = f.jawL[2];
    jawL[o + 3] = jawStr;

    jawR[o] = f.jawR[0];
    jawR[o + 1] = 1 - f.jawR[1];
    jawR[o + 2] = f.jawR[2];
    jawR[o + 3] = jawStr;

    jawDir[o] = f.jawL[3];
    jawDir[o + 1] = -f.jawL[4];
    jawDir[o + 2] = f.jawR[3];
    jawDir[o + 3] = -f.jawR[4];

    downDir[count * 2] = f.down[0];
    downDir[count * 2 + 1] = -f.down[1];
    count++;
  }

  return { faceCount: count, warpActive, eyeL, eyeR, jawL, jawR, jawDir, downDir };
}

export function createFaceRetouchController({
  workerUrl = '/js/face-worker.js',
  onStatusChange = () => {}
} = {}) {
  let config = {
    enabled: true,
    participantOn: false,
    strongAllowed: false,
    preset: 'subtle',
    maxFaces: MAX_RETOUCH_FACES
  };

  let worker = null;
  let workerState = 'idle'; // 'idle' | 'loading' | 'ready' | 'degraded' | 'auto-off' | 'unsupported'
  let statusReason = '';
  let delegate = 'CPU';
  let initId = 0;
  let warmupTimer = 0;
  let detectTimer = 0;

  let generation = 1;
  let frameSeq = 0;
  let inFlight = false;
  let lastDispatchAt = -Infinity;
  let lastResultAt = -Infinity;
  let lastStepFrameKey = '';
  let lastStepNow = 0;
  let consecutiveErrors = 0;
  let slowSamples = 0;
  let qualityTier = 1; // 1 = full, 0 = degraded (5fps, 5-tap, warp/blemish off)
  let lastInferenceMs = 0;

  let trackingActive = false;
  let currentCoordKey = '';
  let syntheticMode = false;

  const tracks = [];
  let nextTrackId = 1;
  const rasterizer = createMaskRasterizer(MASK_SIZE);
  let roiCanvas = null;
  let roiCtx = null;

  let maskVersion = 0;
  let currentUniforms = packWarpUniforms([], resolveRetouchProfile({ enabled: false }));
  let currentProfile = resolveRetouchProfile({ enabled: false });

  function emitStatus() {
    onStatusChange(getStatus());
  }

  function getStatus() {
    const profile = resolveRetouchProfile({
      enabled: config.enabled && workerState !== 'auto-off' && workerState !== 'unsupported',
      participantOn: config.participantOn,
      strongAllowed: config.strongAllowed,
      preset: config.preset,
      qualityTier
    });
    return {
      enabled: Boolean(config.enabled),
      participantOn: Boolean(config.participantOn),
      strongAllowed: Boolean(config.strongAllowed),
      strongActive: Boolean(profile.strongActive),
      preset: config.preset,
      state: workerState,
      reason: statusReason,
      delegate,
      qualityTier,
      activeFaces: tracks.filter(t => t.opacity > 0.02).length,
      lastInferenceMs,
      workerAlive: Boolean(worker)
    };
  }

  function clearTimers() {
    clearTimeout(warmupTimer); warmupTimer = 0;
    clearTimeout(detectTimer); detectTimer = 0;
  }

  function clearTracks() {
    tracks.length = 0;
    lastResultAt = -Infinity;
    rasterizer.pixels.fill(0);
    currentProfile = resolveRetouchProfile({ enabled: false });
    currentUniforms = packWarpUniforms([], currentProfile);
    maskVersion++;
  }

  function refreshOutputs() {
    const allowedByHealth = config.enabled && workerState !== 'auto-off' && workerState !== 'unsupported';
    currentProfile = resolveRetouchProfile({
      enabled: allowedByHealth,
      participantOn: config.participantOn,
      strongAllowed: config.strongAllowed,
      preset: config.preset,
      qualityTier
    });
    if (!currentProfile.active || !tracks.length) {
      rasterizer.pixels.fill(0);
      currentUniforms = packWarpUniforms([], currentProfile);
      maskVersion++;
      return;
    }
    rasterizer.rasterize(tracks, currentProfile);
    currentUniforms = packWarpUniforms(tracks, currentProfile);
    maskVersion++;
  }

  function triggerAutoOff(reason, { terminate = true } = {}) {
    clearTimers();
    inFlight = false;
    workerState = 'auto-off';
    statusReason = reason || '성능 또는 엔진 오류로 보정을 일시 해제했어요.';
    clearTracks();
    if (terminate) releaseWorker({ keepState: true });
    emitStatus();
  }

  function applyDetections(faces, now) {
    const dtSec = lastResultAt > 0 ? clamp((now - lastResultAt) / 1000, 0.02, 0.5) : 0.125;
    lastResultAt = now;

    const unmatched = faces.slice(0, clamp(config.maxFaces, 1, MAX_RETOUCH_FACES));
    const usedFaces = new Set();

    // Match existing tracks by highest IoU / closest center (prevents index-order ID swapping).
    for (const tr of tracks) {
      let bestIdx = -1, bestScore = 0;
      for (let i = 0; i < unmatched.length; i++) {
        if (usedFaces.has(i)) continue;
        const f = unmatched[i];
        const iou = boxIoU(tr.face.box, f.box);
        const dist = Math.hypot(tr.face.center[0] - f.center[0], tr.face.center[1] - f.center[1]);
        const score = iou > 0.18 ? iou + 0.5 : (dist < 0.18 ? 0.45 * (1 - dist / 0.18) : 0);
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        usedFaces.add(bestIdx);
        tr.face = blendFace(tr.face, unmatched[bestIdx], dtSec);
        tr.lastSeenAt = now;
        tr.seen = true;
      } else {
        tr.seen = false;
      }
    }

    for (let i = 0; i < unmatched.length && tracks.length < MAX_RETOUCH_FACES; i++) {
      if (usedFaces.has(i)) continue;
      tracks.push({
        id: nextTrackId++,
        face: cloneFace(unmatched[i]),
        opacity: syntheticMode ? 1 : 0.25,
        lastSeenAt: now,
        seen: true
      });
    }

    // Immediate ramp update for newly matched tracks (further smoothed per new video frame in stepFrame).
    for (let i = tracks.length - 1; i >= 0; i--) {
      const tr = tracks[i];
      if (tr.seen) {
        tr.opacity = syntheticMode ? 1 : clamp(tr.opacity + (dtSec * 1000) / FADE_IN_MS, 0, 1);
      } else {
        const missMs = now - tr.lastSeenAt;
        if (missMs > STALE_CLEAR_MS || tr.opacity <= 0.01) tracks.splice(i, 1);
      }
    }

    refreshOutputs();
  }

  function handleWorkerMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (msg.initId !== initId) return;
      clearTimeout(warmupTimer); warmupTimer = 0;
      delegate = msg.delegate || 'CPU';
      consecutiveErrors = 0;
      slowSamples = 0;
      workerState = qualityTier <= 0 ? 'degraded' : 'ready';
      statusReason = qualityTier <= 0 ? '기본 보정 적용 중' : '';
      emitStatus();
      return;
    }
    if (msg.type === 'error') {
      if (msg.stage === 'init') {
        if (msg.initId !== initId) return;
        if (msg.unsupported) {
          clearTimers();
          inFlight = false;
          workerState = 'unsupported';
          statusReason = msg.message || '이 브라우저에서는 실시간 얼굴 보정을 지원하지 않아요.';
          clearTracks();
          releaseWorker({ keepState: true });
          emitStatus();
          return;
        }
        triggerAutoOff(msg.message || '얼굴 보정 모델을 불러오지 못했어요.');
        return;
      }
      clearTimeout(detectTimer); detectTimer = 0;
      inFlight = false;
      if (msg.generation !== generation) return;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        triggerAutoOff(msg.message || '연속 추론 오류로 보정을 일시 해제했어요.');
      }
      return;
    }
    if (msg.type === 'result') {
      clearTimeout(detectTimer); detectTimer = 0;
      inFlight = false;
      if (!trackingActive || syntheticMode) return;
      if (msg.generation !== generation || msg.coordKey !== currentCoordKey) return;
      const now = performance.now();
      const age = now - (Number(msg.capturedAt) || now);
      if (age > MAX_RESULT_AGE_MS) return;

      consecutiveErrors = 0;
      lastInferenceMs = Number(msg.inferenceMs) || 0;

      // Adaptive performance protection: preserve 30fps base camera over retouch complexity.
      if (lastInferenceMs > 220) {
        slowSamples += 1;
        if (slowSamples >= 4 && qualityTier > 0) {
          qualityTier = 0;
          workerState = 'degraded';
          statusReason = '기기 부하 완화를 위해 기본 보정으로 전환했어요.';
          emitStatus();
        } else if (slowSamples >= 10 && lastInferenceMs > 380) {
          triggerAutoOff('기기 처리 속도가 부족해 보정을 일시 해제했어요.');
          return;
        }
      } else if (slowSamples > 0) {
        slowSamples = Math.max(0, slowSamples - 1);
      }

      if (!msg.skipped) {
        applyDetections(Array.isArray(msg.faces) ? msg.faces : [], now);
      }
    }
  }

  function ensureWorker() {
    if (!config.enabled) return false;
    if (workerState === 'auto-off' || workerState === 'unsupported') return false;
    if (worker) return true;
    if (typeof Worker !== 'function' || typeof WebAssembly !== 'object') {
      workerState = 'unsupported';
      statusReason = '이 브라우저에서는 실시간 얼굴 보정을 지원하지 않아요.';
      emitStatus();
      return false;
    }
    try {
      worker = new Worker(workerUrl);
      worker.onmessage = handleWorkerMessage;
      worker.onerror = () => {
        triggerAutoOff('얼굴 보정 엔진 오류가 발생해 일시 해제했어요.');
      };
      workerState = 'loading';
      statusReason = '보정 준비 중';
      const myInit = ++initId;
      clearTimeout(warmupTimer);
      warmupTimer = setTimeout(() => {
        if (workerState === 'loading' && myInit === initId) {
          triggerAutoOff('보정 모델 준비 시간이 초과되어 일시 해제했어요.');
        }
      }, WARMUP_TIMEOUT_MS);
      worker.postMessage({
        type: 'init',
        initId: myInit,
        maxFaces: clamp(config.maxFaces, 1, MAX_RETOUCH_FACES),
        delegate: 'CPU',
        bundlePath: '/vendor/mediapipe/vision_bundle.js',
        wasmPath: '/vendor/mediapipe/wasm',
        modelPath: '/vendor/mediapipe/models/face_landmarker.task'
      });
      emitStatus();
      return true;
    } catch {
      triggerAutoOff('얼굴 보정 워커를 시작하지 못했어요.');
      return false;
    }
  }

  function releaseWorker({ keepState = false } = {}) {
    clearTimers();
    inFlight = false;
    initId++;
    if (worker) {
      const w = worker;
      worker = null;
      w.onmessage = null;
      w.onerror = null;
      try { w.postMessage({ type: 'close' }); } catch { /* Ignore. */ }
      try { w.terminate(); } catch { /* Ignore. */ }
    }
    if (roiCanvas) { roiCanvas.width = 0; roiCanvas.height = 0; roiCanvas = null; roiCtx = null; }
    if (!keepState && workerState !== 'unsupported') {
      workerState = 'idle';
      statusReason = '';
      qualityTier = 1;
      consecutiveErrors = 0;
      slowSamples = 0;
      emitStatus();
    }
  }

  function configure(patch = {}) {
    const prevEnabled = config.enabled;
    const prevOn = config.participantOn;
    config = {
      ...config,
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.participantOn !== undefined ? { participantOn: Boolean(patch.participantOn) } : {}),
      ...(patch.strongAllowed !== undefined ? { strongAllowed: Boolean(patch.strongAllowed) } : {}),
      ...(patch.preset !== undefined ? { preset: patch.preset === 'balanced' ? 'balanced' : 'subtle' } : {}),
      ...(patch.maxFaces !== undefined ? { maxFaces: clamp(Number(patch.maxFaces) || MAX_RETOUCH_FACES, 1, MAX_RETOUCH_FACES) } : {})
    };

    if (!config.enabled) {
      trackingActive = false;
      generation++;
      clearTracks();
      releaseWorker();
      return;
    }
    if (prevEnabled === false && config.enabled && workerState === 'auto-off') {
      workerState = 'idle';
      statusReason = '';
      qualityTier = 1;
      consecutiveErrors = 0;
      slowSamples = 0;
    }
    if (!config.participantOn) {
      generation++;
      clearTracks();
      if (prevOn !== config.participantOn) emitStatus();
      return;
    }
    if (trackingActive && !syntheticMode) {
      ensureWorker();
    }
    refreshOutputs();
    emitStatus();
  }

  function startTracking() {
    trackingActive = true;
    generation++;
    lastStepFrameKey = '';
    if (config.enabled && config.participantOn && !syntheticMode) {
      ensureWorker();
    }
    refreshOutputs();
  }

  function stopTracking({ clear = true } = {}) {
    trackingActive = false;
    generation++;
    clearTimeout(detectTimer); detectTimer = 0;
    inFlight = false;
    lastStepFrameKey = '';
    if (worker && workerState === 'ready') {
      try { worker.postMessage({ type: 'reset' }); } catch { /* Ignore. */ }
    }
    if (clear) clearTracks();
  }

  function resetForNewTeam() {
    syntheticMode = false;
    stopTracking({ clear: true });
    if (workerState === 'auto-off') {
      // Allow a fresh retry on next team if the previous team hit a transient failure.
      workerState = 'idle';
      statusReason = '';
      qualityTier = 1;
      consecutiveErrors = 0;
      slowSamples = 0;
      emitStatus();
    }
  }

  function warmup() {
    if (!config.enabled) return false;
    return ensureWorker();
  }

  function dispatchFrame(video, crop, coordKey, now) {
    if (!trackingActive || syntheticMode || !config.enabled || !config.participantOn) return;
    if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) return;
    if (workerState !== 'ready' || !worker || inFlight) return;

    const interval = qualityTier <= 0 ? DEGRADED_INTERVAL_MS : DEFAULT_INTERVAL_MS;
    if (now - lastDispatchAt < interval) return;

    const sx = Math.floor(crop.ox * video.videoWidth);
    const sy = Math.floor(crop.oy * video.videoHeight);
    const sw = Math.max(2, Math.floor(crop.cx * video.videoWidth));
    const sh = Math.max(2, Math.floor(crop.cy * video.videoHeight));
    const maxDim = qualityTier <= 0 ? 256 : 320;
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const dw = Math.max(16, Math.round(sw * scale / 2) * 2);
    const dh = Math.max(16, Math.round(sh * scale / 2) * 2);

    if (!roiCanvas) {
      roiCanvas = document.createElement('canvas');
      roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!roiCtx) return;
    if (roiCanvas.width !== dw || roiCanvas.height !== dh) {
      roiCanvas.width = dw;
      roiCanvas.height = dh;
    }
    try {
      roiCtx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
    } catch {
      return;
    }

    inFlight = true;
    lastDispatchAt = now;
    const myGen = generation;
    const myFrameId = ++frameSeq;

    clearTimeout(detectTimer);
    detectTimer = setTimeout(() => {
      if (!inFlight || myGen !== generation) return;
      inFlight = false;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        triggerAutoOff('얼굴 검출 응답 지연으로 보정을 일시 해제했어요.');
      }
    }, INFERENCE_TIMEOUT_MS);

    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
      createImageBitmap(roiCanvas).then(bitmap => {
        if (!inFlight || myGen !== generation || !worker || !trackingActive) {
          try { bitmap.close(); } catch { /* Ignore. */ }
          if (myGen === generation) { clearTimeout(detectTimer); detectTimer = 0; inFlight = false; }
          return;
        }
        try {
          worker.postMessage({
            type: 'detect',
            generation: myGen,
            frameId: myFrameId,
            capturedAt: now,
            timestampMs: now,
            coordKey,
            bitmap
          }, [bitmap]);
        } catch {
          try { bitmap.close(); } catch { /* Ignore. */ }
          clearTimeout(detectTimer); detectTimer = 0; inFlight = false;
        }
      }).catch(() => {
        if (myGen === generation) { clearTimeout(detectTimer); detectTimer = 0; inFlight = false; }
      });
    } else {
      try {
        const imageData = roiCtx.getImageData(0, 0, dw, dh);
        worker.postMessage({
          type: 'detect',
          generation: myGen,
          frameId: myFrameId,
          capturedAt: now,
          timestampMs: now,
          coordKey,
          imageData
        }, [imageData.data.buffer]);
      } catch {
        clearTimeout(detectTimer); detectTimer = 0; inFlight = false;
      }
    }
  }

  // Called by camera-effects draw(). Advances fade/staleness ONLY when video frame advances,
  // preventing snapshot() synchronous redraws from double-stepping smoothing or altering coordinates.
  function stepFrame({ video, crop, coordKey, frameKey, now = performance.now(), allowDispatch = true }) {
    if (!config.enabled || !config.participantOn || workerState === 'auto-off' || workerState === 'unsupported') {
      return getRenderPacket();
    }

    if (coordKey && coordKey !== currentCoordKey) {
      currentCoordKey = coordKey;
      generation++;
      if (!syntheticMode) clearTracks();
    }

    const isNewFrame = frameKey !== lastStepFrameKey;
    if (isNewFrame) {
      const dtMs = lastStepNow > 0 ? clamp(now - lastStepNow, 0, 120) : 33;
      lastStepFrameKey = frameKey;
      lastStepNow = now;

      if (!syntheticMode && tracks.length) {
        let changed = false;
        for (let i = tracks.length - 1; i >= 0; i--) {
          const tr = tracks[i];
          const age = now - tr.lastSeenAt;
          if (!tr.seen || age > MAX_RESULT_AGE_MS) {
            const nextOp = clamp(tr.opacity - dtMs / FADE_OUT_MS, 0, 1);
            if (nextOp !== tr.opacity) { tr.opacity = nextOp; changed = true; }
            if (nextOp <= 0.005 || age > STALE_CLEAR_MS) { tracks.splice(i, 1); changed = true; }
          } else if (tr.opacity < 1) {
            const nextOp = clamp(tr.opacity + dtMs / FADE_IN_MS, 0, 1);
            if (nextOp !== tr.opacity) { tr.opacity = nextOp; changed = true; }
          }
        }
        if (changed) refreshOutputs();
      }

      if (allowDispatch && !syntheticMode) {
        dispatchFrame(video, crop, currentCoordKey, now);
      }
    }

    return getRenderPacket();
  }

  function getRenderPacket() {
    return {
      profile: currentProfile,
      maskSize: MASK_SIZE,
      maskPixels: rasterizer.pixels,
      maskVersion,
      uniforms: currentUniforms
    };
  }

  // Deterministic synthetic landmark injection for automated shader pixel & coordinate tests.
  function setSyntheticFaces(faces, { now = performance.now() } = {}) {
    if (faces === null) {
      syntheticMode = false;
      clearTracks();
      return;
    }
    syntheticMode = true;
    trackingActive = true;
    if (workerState === 'idle' || workerState === 'loading') {
      workerState = 'ready';
      statusReason = '';
    }
    tracks.length = 0;
    const list = Array.isArray(faces) ? faces.slice(0, MAX_RETOUCH_FACES) : [];
    for (const face of list) {
      tracks.push({
        id: nextTrackId++,
        face: cloneFace(face),
        opacity: 1,
        lastSeenAt: now,
        seen: true
      });
    }
    refreshOutputs();
    emitStatus();
  }

  function dispose() {
    syntheticMode = false;
    trackingActive = false;
    generation++;
    clearTracks();
    releaseWorker();
    rasterizer.dispose();
  }

  return {
    configure,
    startTracking,
    stopTracking,
    resetForNewTeam,
    warmup,
    stepFrame,
    getRenderPacket,
    getStatus,
    releaseWorker,
    setSyntheticFaces,
    triggerAutoOff,
    dispose
  };
}
