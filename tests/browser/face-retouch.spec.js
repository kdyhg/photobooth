import { expect } from '@playwright/test';
import { test, storageTest, syntheticCamera, pair, openSettings, design, chooseCamera, noOverflow, errorsOn } from './helpers.js';

// Helper injected into page.evaluate to construct a realistic canonical synthetic face geometry
// matching the exact compact structure emitted by public/js/face-worker.js.
function makeSyntheticFaceFn() {
  return function makeSyntheticFace({ cx = 0.5, cy = 0.5, bw = 0.36, bh = 0.52, poseTrust = 1, sizeTrust = 1, borderTrust = 1 } = {}) {
    const oval = [];
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * Math.PI * 2 - Math.PI / 2;
      oval.push(cx + Math.cos(a) * (bw * 0.5), cy + Math.sin(a) * (bh * 0.5));
    }
    const eyeY = cy - bh * 0.14;
    const eyeRx = bw * 0.11, eyeRy = bh * 0.042;
    const lEyeCx = cx + bw * 0.19, rEyeCx = cx - bw * 0.19;
    function ellipsePts(ex, ey, rx, ry, count = 16) {
      const pts = [];
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2;
        pts.push(ex + Math.cos(a) * rx, ey + Math.sin(a) * ry);
      }
      return pts;
    }
    function lowerArc(ex, ey, rx, ry, count = 9) {
      const pts = [];
      for (let i = 0; i < count; i++) {
        const a = (i / (count - 1)) * Math.PI;
        pts.push(ex - Math.cos(a) * rx, ey + Math.sin(a) * ry);
      }
      return pts;
    }
    const leftEye = ellipsePts(lEyeCx, eyeY, eyeRx, eyeRy, 16);
    const rightEye = ellipsePts(rEyeCx, eyeY, eyeRx, eyeRy, 16);
    const leftEyeLower = lowerArc(lEyeCx, eyeY, eyeRx, eyeRy, 9);
    const rightEyeLower = lowerArc(rEyeCx, eyeY, eyeRx, eyeRy, 9);
    const leftBrow = ellipsePts(lEyeCx, eyeY - bh * 0.095, eyeRx * 1.15, bh * 0.022, 10);
    const rightBrow = ellipsePts(rEyeCx, eyeY - bh * 0.095, eyeRx * 1.15, bh * 0.022, 10);
    const lips = ellipsePts(cx, cy + bh * 0.22, bw * 0.19, bh * 0.055, 20);
    const nostrils = ellipsePts(cx, cy + bh * 0.055, bw * 0.085, bh * 0.032, 8);

    const jawLAnchorX = cx + bw * 0.44, jawLAnchorY = cy + bh * 0.18;
    const jawRAnchorX = cx - bw * 0.44, jawRAnchorY = cy + bh * 0.18;
    const jawRadius = Math.max(bw, bh) * 0.34;
    return {
      box: [cx - bw * 0.5, cy - bh * 0.5, cx + bw * 0.5, cy + bh * 0.5],
      center: [cx, cy],
      size: [bw, bh],
      down: [0, 1],
      oval,
      leftEye,
      rightEye,
      leftEyeLower,
      rightEyeLower,
      leftBrow,
      rightBrow,
      lips,
      nostrils,
      eyeL: [lEyeCx, eyeY, eyeRx * 1.5],
      eyeR: [rEyeCx, eyeY, eyeRx * 1.5],
      jawL: [jawLAnchorX, jawLAnchorY, jawRadius, -0.94, 0.34],
      jawR: [jawRAnchorX, jawRAnchorY, jawRadius, 0.94, 0.34],
      poseTrust,
      sizeTrust,
      borderTrust
    };
  };
}

test('real MediaPipe FaceLandmarker Classic Worker boots under strict CSP, runs detectForVideo, and makes zero external requests', async ({ page, browserName }) => {
  const errors = errorsOn(page);
  const externalRequests = [];
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push({ directive: e.violatedDirective, blockedURI: e.blockedURI });
    });
  });

  await page.goto('/');
  const origin = new URL(page.url()).origin;
  page.on('request', req => {
    const u = req.url();
    if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });

  const smoke = await page.evaluate(async () => {
    // Draw a non-personal procedural shaded portrait fixture (no real person data).
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#38404a'; ctx.fillRect(0, 0, 256, 256);
    const faceGrad = ctx.createRadialGradient(128, 118, 16, 128, 128, 78);
    faceGrad.addColorStop(0, '#e3ba9e'); faceGrad.addColorStop(1, '#b58468');
    ctx.fillStyle = faceGrad;
    ctx.beginPath(); ctx.ellipse(128, 128, 56, 74, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#2b1e1a';
    ctx.beginPath(); ctx.ellipse(106, 112, 9, 5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(150, 112, 9, 5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#a35652';
    ctx.beginPath(); ctx.ellipse(128, 160, 18, 6, 0, 0, Math.PI * 2); ctx.fill();

    const worker = new Worker('/js/face-worker.js');
    const waitAny = pred => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Worker timeout')), 15000);
      worker.onmessage = ev => {
        if (pred(ev.data)) { clearTimeout(timer); resolve(ev.data); }
      };
      worker.onerror = err => { clearTimeout(timer); reject(new Error(err.message || 'Worker error')); };
    });

    const initPromise = waitAny(m => m.type === 'ready' || m.type === 'error');
    worker.postMessage({
      type: 'init',
      initId: 1,
      maxFaces: 4,
      delegate: 'CPU',
      bundlePath: '/vendor/mediapipe/vision_bundle.js',
      wasmPath: '/vendor/mediapipe/wasm',
      modelPath: '/vendor/mediapipe/models/face_landmarker.task'
    });
    const initRes = await initPromise;
    if (initRes.type === 'error' && initRes.unsupported) {
      worker.terminate();
      c.width = 0;
      return { unsupported: true, code: initRes.code };
    }
    if (initRes.type === 'error') {
      worker.terminate();
      c.width = 0;
      throw new Error(initRes.message || 'Unexpected worker init error');
    }

    const imageData = ctx.getImageData(0, 0, 256, 256);
    const detectPromise = waitAny(m => m.type === 'result' || m.type === 'error');
    worker.postMessage({
      type: 'detect',
      generation: 1,
      frameId: 1,
      capturedAt: performance.now(),
      timestampMs: performance.now(),
      coordKey: '256x256:1.0000:0',
      imageData
    }, [imageData.data.buffer]);
    const result = await detectPromise;
    if (result.type === 'error') throw new Error(result.message);

    const closePromise = waitAny(m => m.type === 'closed');
    worker.postMessage({ type: 'close' });
    await closePromise;
    worker.terminate();
    c.width = 0;
    return {
      unsupported: false,
      ready: initRes,
      result: { generation: result.generation, skipped: Boolean(result.skipped), inferenceMs: result.inferenceMs, faceCount: result.faces.length }
    };
  });

  const violations = await page.evaluate(() => window.__cspViolations || []);
  expect(externalRequests).toEqual([]);
  expect(violations).toEqual([]);
  expect(errors).toEqual([]);
  if (smoke.unsupported) {
    // Desktop Windows Playwright WebKit lacks OffscreenCanvas WebGL inside Workers (unlike iPadOS 17+ Safari).
    expect(browserName).toBe('webkit');
    expect(smoke.code).toBe('OFFSCREEN_WEBGL_UNSUPPORTED');
    return;
  }
  expect(smoke.ready.delegate).toBe('CPU');
  expect(smoke.ready.maxFaces).toBe(4);
  expect(smoke.result.skipped).toBe(false);
  expect(smoke.result.inferenceMs).toBeGreaterThanOrEqual(0);
});

test('all five retouch effects, strong=false warp clamp, off/no-face bit-identity, and grain preservation pass real shader pixel verification', async ({ page, browserName }) => {
  await page.goto('/');
  const res = await page.evaluate(async makeFaceSrc => {
    const makeFace = eval(`(${makeFaceSrc})`);
    const { createCameraEffects } = await import('/js/camera-effects.js');
    const { createFaceRetouchController, resolveRetouchProfile } = await import('/js/face-retouch.js');

    // Verify ctx.filter is never assigned anywhere during retouch rasterization/capture.
    const filterDesc = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'filter');
    let ctxFilterWrites = 0;
    if (filterDesc?.set) {
      Object.defineProperty(CanvasRenderingContext2D.prototype, 'filter', {
        configurable: true,
        get: filterDesc.get,
        set(v) { ctxFilterWrites++; return filterDesc.set.call(this, v); }
      });
    }

    try {
      // 1) Runtime strong=false enforcement unit check.
      const normalProf = resolveRetouchProfile({ enabled: true, participantOn: true, strongAllowed: false, preset: 'balanced' });
      const strongProf = resolveRetouchProfile({ enabled: true, participantOn: true, strongAllowed: true, preset: 'balanced' });
      const offProf = resolveRetouchProfile({ enabled: true, participantOn: false, strongAllowed: true, preset: 'balanced' });

      const size = 256;
      const src = document.createElement('canvas');
      src.width = src.height = size;
      Object.defineProperties(src, { videoWidth: { value: size }, videoHeight: { value: size }, readyState: { value: 4 }, currentTime: { value: 1 } });
      const sctx = src.getContext('2d');

      // Paint rich synthetic face test canvas:
      // - Neutral background outside face
      // - Warm dark-medium skin tone inside face with fine noisy cheek texture
      // - Crisp black/white stripes in right eye & lips (must stay crisp!)
      // - Dark under-eye shadow crescent right under left eye + brighter cheek below it
      // - Isolated 3x3 dark/red blemish spot on right cheek + sharp vertical hair/glasses edge line nearby
      // - High-contrast jaw boundary & left eye ring markers for warp coordinate measurement
      sctx.fillStyle = 'rgb(70, 82, 96)';
      sctx.fillRect(0, 0, size, size);

      // Face base (warm darker skin tone rgb(128, 86, 64) to test dark-skin hue preservation)
      sctx.fillStyle = 'rgb(128, 86, 64)';
      sctx.beginPath(); sctx.ellipse(128, 128, 50, 70, 0, 0, Math.PI * 2); sctx.fill();

      // Fine skin texture noise on left cheek (x: 146..164, y: 126..144)
      for (let y = 126; y < 144; y++) {
        for (let x = 146; x < 164; x++) {
          const delta = ((x + y) % 2 === 0) ? 14 : -14;
          sctx.fillStyle = `rgb(${128 + delta}, ${86 + Math.round(delta * 0.7)}, ${64 + Math.round(delta * 0.5)})`;
          sctx.fillRect(x, y, 1, 1);
        }
      }

      // Smooth right cheek (x: 92..114, y: 128..150) with an isolated 3x3 dark-red blemish at (103, 139)
      sctx.fillStyle = 'rgb(155, 112, 92)';
      sctx.fillRect(90, 126, 26, 26);
      sctx.fillStyle = 'rgb(128, 72, 62)';
      sctx.fillRect(102, 138, 3, 3);

      // Sharp dark vertical line (glasses rim / hair edge) at x=94 inside cheek -> blemish smoothGuard must preserve it!
      sctx.fillStyle = 'rgb(22, 20, 20)';
      sctx.fillRect(94, 126, 2, 26);

      // High-contrast eye stripes inside right eye (cx - 0.19*bw = 128 - 18 = 110, eyeY = 128 - 19 = 109)
      for (let x = 103; x <= 117; x += 2) {
        sctx.fillStyle = (x % 4 === 1) ? '#101010' : '#f0f0f0';
        sctx.fillRect(x, 106, 2, 7);
      }
      // Crisp left eye ring at (146, 109) for eye enlargement displacement test
      sctx.strokeStyle = '#ffffff';
      sctx.lineWidth = 2;
      sctx.beginPath(); sctx.arc(146, 109, 6, 0, Math.PI * 2); sctx.stroke();

      // Dark under-eye shadow crescent right under left eye (y: 118..122, x: 141..151) + brighter cheek at y: 127..132
      sctx.fillStyle = 'rgb(96, 66, 52)';
      sctx.fillRect(140, 118, 12, 4);
      sctx.fillStyle = 'rgb(150, 110, 88)';
      sctx.fillRect(140, 126, 12, 8);

      // Sharp jaw vertical edge marker on left jaw anchor (~x=169, y=151)
      sctx.fillStyle = '#00e0ff';
      sctx.fillRect(168, 144, 4, 16);

      // Outer border marker at x=4, y=128 (must stay pinned even under strong warp!)
      sctx.fillStyle = '#ff00ff';
      sctx.fillRect(4, 124, 4, 8);

      const face = makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.52 });

      const baseCanvas = document.createElement('canvas');
      const baseEffects = createCameraEffects(src, baseCanvas, { ratio: 1, mirror: false, filterId: 'natural' });
      if (!baseEffects) return { available: false };
      const baseSnap = baseEffects.snapshot(size);
      const baseImg = baseSnap.getContext('2d').getImageData(0, 0, size, size).data;

      const retouch = createFaceRetouchController();
      const rtCanvas = document.createElement('canvas');
      const rtEffects = createCameraEffects(src, rtCanvas, { ratio: 1, mirror: false, filterId: 'natural', retouch });

      // (a) Participant OFF -> bit-identical to baseline.
      retouch.configure({ enabled: true, participantOn: false, strongAllowed: true, preset: 'balanced' });
      retouch.setSyntheticFaces([face]);
      const offSnap = rtEffects.snapshot(size);
      const offImg = offSnap.getContext('2d').getImageData(0, 0, size, size).data;
      let maxOffDiff = 0;
      for (let i = 0; i < baseImg.length; i++) maxOffDiff = Math.max(maxOffDiff, Math.abs(baseImg[i] - offImg[i]));

      // (a2) Participant ON but NO FACE -> bit-identical to baseline.
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: true, preset: 'balanced' });
      retouch.setSyntheticFaces([]);
      const noFaceSnap = rtEffects.snapshot(size);
      const noFaceImg = noFaceSnap.getContext('2d').getImageData(0, 0, size, size).data;
      let maxNoFaceDiff = 0;
      for (let i = 0; i < baseImg.length; i++) maxNoFaceDiff = Math.max(maxNoFaceDiff, Math.abs(baseImg[i] - noFaceImg[i]));

      // Helper stats
      const px = (img, x, y) => { const o = (y * size + x) * 4; return [img[o], img[o + 1], img[o + 2]]; };
      const luma = rgb => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
      const patchVar = (img, x0, y0, w, h) => {
        const ys = [];
        for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) ys.push(luma(px(img, x, y)));
        const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
        return ys.reduce((s, v) => s + (v - mean) ** 2, 0) / ys.length;
      };
      const cyanCentroidX = img => {
        let sx = 0, w = 0;
        for (let y = 144; y < 160; y++) {
          for (let x = 152; x < 185; x++) {
            const [r, g, b] = px(img, x, y);
            const score = Math.max(0, (g + b) * 0.5 - r - 60);
            sx += x * score; w += score;
          }
        }
        return w > 0 ? sx / w : 0;
      };
      const eyeRingRadius = img => {
        let sr = 0, w = 0;
        for (let y = 96; y <= 122; y++) {
          for (let x = 133; x <= 159; x++) {
            const yVal = luma(px(img, x, y));
            if (yVal > 180) {
              const r = Math.hypot(x - 146, y - 109);
              sr += r * yVal; w += yVal;
            }
          }
        }
        return w > 0 ? sr / w : 0;
      };

      // (b..f) Normal mode (strongAllowed = false): skin + tone + underEye + blemish active, warp = 0!
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: false, preset: 'balanced' });
      retouch.setSyntheticFaces([face]);
      const normSnap = rtEffects.snapshot(size);
      const normImg = normSnap.getContext('2d').getImageData(0, 0, size, size).data;

      // (f2) Strong mode (strongAllowed = true): eye enlargement + jaw inward pull active!
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: true, preset: 'balanced' });
      retouch.setSyntheticFaces([face]);
      const strongSnap = rtEffects.snapshot(size);
      const strongImg = strongSnap.getContext('2d').getImageData(0, 0, size, size).data;

      // (d2) Side pose (poseTrust = 0): under-eye & warp fade out!
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: true, preset: 'balanced' });
      retouch.setSyntheticFaces([makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.52, poseTrust: 0 })]);
      const sideSnap = rtEffects.snapshot(size);
      const sideImg = sideSnap.getContext('2d').getImageData(0, 0, size, size).data;

      // (f3) Overlapping two faces -> warp automatically damped to 0!
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: true, preset: 'balanced' });
      retouch.setSyntheticFaces([
        makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.52 }),
        makeFace({ cx: 0.56, cy: 0.51, bw: 0.36, bh: 0.52 })
      ]);
      const overlapSnap = rtEffects.snapshot(size);
      const overlapImg = overlapSnap.getContext('2d').getImageData(0, 0, size, size).data;

      // (g) Grain preservation on vintage filter after retouch
      rtEffects.setFilter('vintage');
      retouch.configure({ enabled: true, participantOn: true, strongAllowed: false, preset: 'subtle' });
      retouch.setSyntheticFaces([face]);
      const vintageSnap = rtEffects.snapshot(size);
      const vintageImg = vintageSnap.getContext('2d').getImageData(0, 0, size, size).data;

      const results = {
        available: true,
        ctxFilterWrites,
        normalProf,
        strongProf,
        offProf,
        maxOffDiff,
        maxNoFaceDiff,
        outsideBgDiff: Math.abs(luma(px(baseImg, 12, 12)) - luma(px(normImg, 12, 12))),
        cheekVarBase: patchVar(baseImg, 148, 128, 14, 14),
        cheekVarNorm: patchVar(normImg, 148, 128, 14, 14),
        eyeStripeVarBase: patchVar(baseImg, 104, 107, 12, 5),
        eyeStripeVarNorm: patchVar(normImg, 104, 107, 12, 5),
        darkSkinBase: px(baseImg, 128, 86),
        darkSkinNorm: px(normImg, 128, 86),
        underEyeBaseLuma: luma(px(baseImg, 146, 120)),
        underEyeNormLuma: luma(px(normImg, 146, 120)),
        underEyeSideLuma: luma(px(sideImg, 146, 120)),
        blemishSpotBaseLuma: luma(px(baseImg, 103, 139)),
        blemishSpotNormLuma: luma(px(normImg, 103, 139)),
        blemishSurroundBaseLuma: luma(px(baseImg, 108, 139)),
        blemishSurroundNormLuma: luma(px(normImg, 108, 139)),
        hairEdgeBaseLuma: luma(px(baseImg, 95, 139)),
        hairEdgeNormLuma: luma(px(normImg, 95, 139)),
        jawXBase: cyanCentroidX(baseImg),
        jawXNorm: cyanCentroidX(normImg),
        jawXStrong: cyanCentroidX(strongImg),
        jawXSide: cyanCentroidX(sideImg),
        jawXOverlap: cyanCentroidX(overlapImg),
        eyeRBase: eyeRingRadius(baseImg),
        eyeRNorm: eyeRingRadius(normImg),
        eyeRStrong: eyeRingRadius(strongImg),
        borderBase: px(baseImg, 5, 128),
        borderStrong: px(strongImg, 5, 128),
        vintageSmoothCheekVar: patchVar(vintageImg, 96, 128, 14, 8)
      };

      for (const c of [baseSnap, offSnap, noFaceSnap, normSnap, strongSnap, sideSnap, overlapSnap, vintageSnap, src]) c.width = 0;
      baseEffects.dispose();
      rtEffects.dispose();
      retouch.dispose();
      return results;
    } finally {
      if (filterDesc?.set) Object.defineProperty(CanvasRenderingContext2D.prototype, 'filter', filterDesc);
    }
  }, makeSyntheticFaceFn().toString());

  if (!res.available) { expect(browserName).toBe('webkit'); return; }

  expect(res.ctxFilterWrites).toBe(0);
  // Runtime profile enforcement
  expect(res.offProf.active).toBe(false);
  expect(res.normalProf.eyeScale).toBe(0);
  expect(res.normalProf.jawSlim).toBe(0);
  expect(res.normalProf.strongActive).toBe(false);
  expect(res.strongProf.eyeScale).toBeGreaterThan(0.08);
  expect(res.strongProf.jawSlim).toBeGreaterThan(0.02);

  // OFF & no-face bit-identical, background untouched
  expect(res.maxOffDiff).toBe(0);
  expect(res.maxNoFaceDiff).toBe(0);
  expect(res.outsideBgDiff).toBeLessThanOrEqual(1);

  // Skin smoothing reduces noisy cheek variance while preserving sharp eye stripes
  expect(res.cheekVarNorm).toBeLessThan(res.cheekVarBase * 0.82);
  expect(res.eyeStripeVarNorm).toBeGreaterThan(res.eyeStripeVarBase * 0.90);

  // Dark/warm skin lifts smoothly while preserving warm hue (R > G > B, no gray washout)
  expect(res.darkSkinNorm[0]).toBeGreaterThan(res.darkSkinBase[0] + 4);
  expect(res.darkSkinNorm[0]).toBeGreaterThan(res.darkSkinNorm[1] + 25);
  expect(res.darkSkinNorm[1]).toBeGreaterThan(res.darkSkinNorm[2] + 15);

  // Under-eye shadow lifts measurably in frontal pose, and fades down when side-profile (poseTrust=0)
  expect(res.underEyeNormLuma).toBeGreaterThan(res.underEyeBaseLuma + 5);
  expect(res.underEyeNormLuma).toBeGreaterThan(res.underEyeSideLuma + 2);

  // Blemish local outlier attenuates significantly MORE than neighboring smooth skin, while sharp dark line is preserved
  const spotGain = res.blemishSpotNormLuma - res.blemishSpotBaseLuma;
  const surroundGain = res.blemishSurroundNormLuma - res.blemishSurroundBaseLuma;
  expect(spotGain).toBeGreaterThan(surroundGain + 5);
  expect(Math.abs(res.hairEdgeNormLuma - res.hairEdgeBaseLuma)).toBeLessThan(8);

  // Warp: strong=false has 0 displacement; strong=true expands eye ring & pulls jaw inward; side/overlap damp warp; border pinned!
  expect(Math.abs(res.jawXNorm - res.jawXBase)).toBeLessThan(0.15);
  expect(Math.abs(res.eyeRNorm - res.eyeRBase)).toBeLessThan(0.15);
  expect(res.jawXStrong).toBeLessThan(res.jawXBase - 1.2); // left jaw (x~170) pulled INWARD toward center (x=128)
  expect(res.eyeRStrong).toBeGreaterThan(res.eyeRBase + 0.3); // eye ring enlarged radially
  expect(Math.abs(res.jawXSide - res.jawXBase)).toBeLessThan(0.25);
  expect(Math.abs(res.jawXOverlap - res.jawXBase)).toBeLessThan(0.25);
  expect(res.borderStrong).toEqual(res.borderBase);

  // Vintage film grain remains crisp on smoothed skin
  expect(res.vintageSmoothCheekVar).toBeGreaterThan(1.5);
});

test('5 layouts x mirror coordinate alignment, multi-face max-blend, snapshot stability, and VIDEO_TIMING invariance hold', async ({ page, browserName }) => {
  await page.goto('/');
  const out = await page.evaluate(async makeFaceSrc => {
    const makeFace = eval(`(${makeFaceSrc})`);
    const { createCameraEffects } = await import('/js/camera-effects.js');
    const { createFaceRetouchController } = await import('/js/face-retouch.js');
    const { LAYOUTS, geometry } = await import('/js/compositor.js');
    const { VIDEO_TIMING } = await import('/js/timelapse.js');

    const src = document.createElement('canvas');
    src.width = 320; src.height = 180;
    Object.defineProperties(src, { videoWidth: { value: 320 }, videoHeight: { value: 180 }, readyState: { value: 4 }, currentTime: { value: 2 } });
    const sctx = src.getContext('2d');
    sctx.fillStyle = 'rgb(110, 80, 68)';
    sctx.fillRect(0, 0, 320, 180);

    const layoutChecks = [];
    for (const layout of LAYOUTS) {
      const ratio = geometry(layout.id).ratio;
      for (const mirror of [false, true]) {
        const retouch = createFaceRetouchController();
        retouch.configure({ enabled: true, participantOn: true, strongAllowed: false, preset: 'balanced' });
        // Place asymmetric face on LEFT half of cropped ROI (cx = 0.28).
        // When mirror=false, bright lifted region must appear on LEFT output (x=0.28);
        // When mirror=true, it must appear on RIGHT output (x=0.72)!
        retouch.setSyntheticFaces([makeFace({ cx: 0.28, cy: 0.5, bw: 0.34, bh: 0.5 })]);
        const canvas = document.createElement('canvas');
        const effects = createCameraEffects(src, canvas, { ratio, mirror, filterId: 'natural', retouch });
        if (!effects) { retouch.dispose(); return { available: false }; }
        const snap1 = effects.snapshot(120);
        const snap2 = effects.snapshot(120); // Repeated synchronous snapshot must stay identical!
        const w = snap1.width, h = snap1.height;
        const p1 = snap1.getContext('2d').getImageData(0, 0, w, h).data;
        const p2 = snap2.getContext('2d').getImageData(0, 0, w, h).data;
        let repeatDiff = 0;
        for (let i = 0; i < p1.length; i++) repeatDiff = Math.max(repeatDiff, Math.abs(p1[i] - p2[i]));
        const readL = nx => {
          const x = Math.round(nx * (w - 1)), y = Math.round(0.5 * (h - 1));
          const o = (y * w + x) * 4;
          return p1[o] * 0.2126 + p1[o + 1] * 0.7152 + p1[o + 2] * 0.0722;
        };
        const leftL = readL(0.28), rightL = readL(0.72);
        layoutChecks.push({ layout: layout.id, mirror, leftL, rightL, repeatDiff });
        snap1.width = snap2.width = 0;
        effects.dispose();
        retouch.dispose();
      }
    }

    // Multi-face max-blend: 2 identical stacked faces must NOT double the brightness lift!
    const rOne = createFaceRetouchController();
    rOne.configure({ enabled: true, participantOn: true, strongAllowed: false, preset: 'balanced' });
    rOne.setSyntheticFaces([makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.5 })]);
    const cOne = document.createElement('canvas');
    const eOne = createCameraEffects(src, cOne, { ratio: 1, mirror: false, filterId: 'natural', retouch: rOne });
    const sOne = eOne.snapshot(100);
    const lOne = sOne.getContext('2d').getImageData(50, 50, 1, 1).data[0];

    rOne.setSyntheticFaces([
      makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.5 }),
      makeFace({ cx: 0.5, cy: 0.5, bw: 0.36, bh: 0.5 })
    ]);
    const sTwo = eOne.snapshot(100);
    const lTwo = sTwo.getContext('2d').getImageData(50, 50, 1, 1).data[0];
    sOne.width = sTwo.width = src.width = 0;
    eOne.dispose();
    rOne.dispose();

    return { available: true, layoutChecks, lOne, lTwo, timing: { ...VIDEO_TIMING }, frozen: Object.isFrozen(VIDEO_TIMING) };
  }, makeSyntheticFaceFn().toString());

  if (!out.available) { expect(browserName).toBe('webkit'); return; }
  for (const row of out.layoutChecks) {
    expect(row.repeatDiff, `${row.layout} mirror=${row.mirror}`).toBe(0);
    if (!row.mirror) expect(row.leftL, `${row.layout} unmirrored`).toBeGreaterThan(row.rightL + 4);
    else expect(row.rightL, `${row.layout} mirrored`).toBeGreaterThan(row.leftL + 4);
  }
  expect(Math.abs(out.lTwo - out.lOne)).toBeLessThanOrEqual(1);
  expect(out.timing).toEqual({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 });
  expect(out.frozen).toBe(true);
});

storageTest('participant toggle sits beside filters, strong defaults OFF and labels honestly, OFF incurs zero ML fetch, and model failure auto-offs without blocking capture', async ({ page, browserName }, info) => {
  const errors = errorsOn(page);
  const mlFetches = [];
  await page.addInitScript(() => {
    window.__workerCreations = 0;
    const NativeWorker = window.Worker;
    if (NativeWorker) {
      window.Worker = class extends NativeWorker {
        constructor(url, opts) {
          if (String(url).includes('face-worker')) window.__workerCreations++;
          super(url, opts);
        }
      };
    }
  });
  page.on('request', req => {
    if (req.url().includes('/vendor/mediapipe/')) mlFetches.push(req.url());
  });

  await syntheticCamera(page);
  await pair(page);

  // Check operator settings defaults (enabled=true, defaultOn=false, strong=false, preset=subtle)
  await openSettings(page);
  await expect(page.locator('#setting-retouch-enabled')).toHaveValue('true');
  await expect(page.locator('#setting-retouch-default')).toHaveValue('false');
  await expect(page.locator('#setting-retouch-strong')).toHaveValue('false');
  await expect(page.locator('#setting-retouch-preset')).toHaveValue('subtle');
  await page.screenshot({ path: info.outputPath('operator-retouch-settings.png') });
  await page.locator('#settings-close').click();

  await design(page);
  await chooseCamera(page);

  // When WebGL is available, toggle sits beside 6 filters with default OFF and ZERO worker/WASM fetches!
  const hasEffects = await page.locator('#camera-filtered').getAttribute('data-render-state') === 'active';
  if (hasEffects) {
    await expect(page.locator('#retouch-controls')).toBeVisible();
    await expect(page.locator('#retouch-off')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#retouch-on')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#retouch-on')).toHaveText('보정 켜기');
    expect(await page.evaluate(() => window.__workerCreations)).toBe(0);
    expect(mlFetches).toEqual([]);

    // Verify clean responsive layout without overflow across standard & compact landscape viewports.
    for (const vp of [{ width: 1180, height: 820 }, { width: 1024, height: 768 }, { width: 932, height: 600 }]) {
      await page.setViewportSize(vp);
      await noOverflow(page);
      await expect(page.locator('#retouch-on')).toBeInViewport();
      await expect(page.locator('#capture-start')).toBeInViewport();
    }
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.screenshot({ path: info.outputPath('camera-filter-retouch-bar.png') });

    // Enable strong retouch in operator settings -> persists across reload & honestly updates label to '보정 켜기 (강하게)'!
    await openSettings(page);
    await page.locator('#setting-retouch-strong').selectOption('true');
    await page.getByRole('button', { name: '설정 저장', exact: true }).click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    await expect(page.locator('#retouch-on')).toHaveText('보정 켜기 (강하게)');
    await page.screenshot({ path: info.outputPath('camera-retouch-strong-label.png') });

    // Reload verifies persistence in IDB v3 settings without storing any face coordinates.
    await page.reload();
    await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state', 'initializing');
    const savedSettings = await page.evaluate(async () => (await import('/js/storage.js')).readSettings());
    expect(savedSettings.retouchStrong).toBe(true);
    expect('landmarks' in savedSettings).toBe(false);
    expect('faces' in savedSettings).toBe(false);

    // Run operator preflight -> shows '실시간 얼굴 보정' row honestly.
    await openSettings(page);
    await page.getByRole('tab', { name: '운영 현황', exact: true }).click();
    await page.locator('#ops-preflight-run').click();
    await expect(page.locator('[data-preflight-id="retouch"]')).toBeVisible();
    await expect(page.locator('[data-preflight-id="retouch"]')).toContainText('강한 성형 허용됨');
    await page.locator('#settings-close').click();

    // Inject model 500 failure -> clicking '보정 켜기' auto-offs retouch cleanly WITHOUT blocking capture!
    await page.route('**/vendor/mediapipe/models/face_landmarker.task', route => route.fulfill({ status: 500, body: 'fail' }));
    await design(page);
    await chooseCamera(page);
    await page.locator('#retouch-on').click();
    await expect(page.locator('#retouch-status')).toContainText('보정 일시 해제');
    await expect(page.locator('#retouch-off')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#camera-error')).toBeHidden();
    await expect(page.locator('#capture-start')).toBeEnabled();

    // Capture proceeds cleanly to result screen despite retouch auto-off!
    await page.locator('#capture-start').click();
    await expect(page.locator('#retouch-controls')).toBeHidden();
    await expect(page.locator('#result-screen')).toBeVisible({ timeout: 45000 });
    await expect(page.locator('#qr-image')).toBeVisible();
  } else {
    expect(browserName).toBe('webkit');
  }
  expect(errors).toEqual([]);
});

test('late/stale worker results, team reset, and full lifecycle cleanup isolate teams and release resources', async ({ page }) => {
  await page.goto('/');
  const res = await page.evaluate(async makeFaceSrc => {
    const makeFace = eval(`(${makeFaceSrc})`);
    const { createFaceRetouchController } = await import('/js/face-retouch.js');

    const NativeWorker = window.Worker;
    let lastMockWorker = null;
    window.Worker = class MockWorker {
      constructor() {
        this.terminated = false;
        this.messages = [];
        lastMockWorker = this;
      }
      postMessage(msg) {
        this.messages.push(msg);
        if (msg.type === 'init') {
          queueMicrotask(() => this.onmessage?.({ data: { type: 'ready', delegate: 'CPU', maxFaces: 4, initId: msg.initId } }));
        }
      }
      terminate() { this.terminated = true; }
    };

    try {
      const ctrl = createFaceRetouchController();
      ctrl.configure({ enabled: true, participantOn: true, strongAllowed: false, preset: 'subtle' });
      ctrl.startTracking();
      await new Promise(r => setTimeout(r, 15));

      const src = document.createElement('canvas');
      src.width = src.height = 128;
      Object.defineProperties(src, { videoWidth: { value: 128 }, videoHeight: { value: 128 }, readyState: { value: 4 }, currentTime: { value: 1 } });

      const now = performance.now();
      ctrl.stepFrame({ video: src, crop: { cx: 1, cy: 1, ox: 0, oy: 0 }, coordKey: '128x128:1.0000:0', frameKey: 'f1', now, allowDispatch: true });
      await new Promise(r => setTimeout(r, 25));

      const detectMsg = lastMockWorker.messages.find(m => m.type === 'detect');
      const face = makeFace();

      lastMockWorker.onmessage?.({
        data: { type: 'result', generation: detectMsg.generation, frameId: detectMsg.frameId, capturedAt: performance.now() - 600, coordKey: '128x128:1.0000:0', faces: [face], inferenceMs: 20 }
      });
      const afterStaleAge = ctrl.getStatus().activeFaces;

      lastMockWorker.onmessage?.({
        data: { type: 'result', generation: detectMsg.generation, frameId: detectMsg.frameId, capturedAt: performance.now(), coordKey: '640x480:0.7630:1', faces: [face], inferenceMs: 20 }
      });
      const afterWrongCoord = ctrl.getStatus().activeFaces;

      lastMockWorker.onmessage?.({
        data: { type: 'result', generation: detectMsg.generation, frameId: detectMsg.frameId, capturedAt: performance.now(), coordKey: '128x128:1.0000:0', faces: [face], inferenceMs: 22 }
      });
      const afterFresh = ctrl.getStatus().activeFaces;

      ctrl.resetForNewTeam();
      const afterReset = ctrl.getStatus().activeFaces;
      ctrl.startTracking();
      lastMockWorker.onmessage?.({
        data: { type: 'result', generation: detectMsg.generation, frameId: detectMsg.frameId, capturedAt: performance.now(), coordKey: '128x128:1.0000:0', faces: [face], inferenceMs: 20 }
      });
      const afterOldTeamLate = ctrl.getStatus().activeFaces;

      ctrl.dispose();
      const sentClose = lastMockWorker.messages.some(m => m.type === 'close');
      const terminated = lastMockWorker.terminated;
      const aliveAfterDispose = ctrl.getStatus().workerAlive;
      src.width = 0;

      return { hasDetect: Boolean(detectMsg), afterStaleAge, afterWrongCoord, afterFresh, afterReset, afterOldTeamLate, sentClose, terminated, aliveAfterDispose };
    } finally {
      window.Worker = NativeWorker;
    }
  }, makeSyntheticFaceFn().toString());

  expect(res.hasDetect).toBe(true);
  expect(res.afterStaleAge).toBe(0);
  expect(res.afterWrongCoord).toBe(0);
  expect(res.afterFresh).toBe(1);
  expect(res.afterReset).toBe(0);
  expect(res.afterOldTeamLate).toBe(0);
  expect(res.sentClose).toBe(true);
  expect(res.terminated).toBe(true);
  expect(res.aliveAfterDispose).toBe(false);
});
