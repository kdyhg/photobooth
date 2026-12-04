import { expect } from '@playwright/test';
import { test, storageTest, syntheticCamera, pair, openSettings, design, chooseCamera, noOverflow, errorsOn } from './helpers.js';

async function syntheticPhoneRearCamera(page) {
  await page.addInitScript(() => {
    const mediaDevices = navigator.mediaDevices || {};
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
    Object.defineProperty(mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 960;
        canvas.height = 540;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        function paint() {
          ctx.fillStyle = '#189e68';
          ctx.fillRect(0, 0, 960, 540);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(80 + (frame % 32) * 20, 360, 70, 90);
          frame++;
        }
        paint();
        const timer = setInterval(paint, 100);
        const stream = canvas.captureStream(15);
        const track = stream.getVideoTracks()[0];
        const origStop = track.stop.bind(track);
        track.stop = () => { clearInterval(timer); origStop(); };
        return stream;
      }
    });
  });
}

storageTest('Fix 1 (browser): PIN re-pair preserves same-device queued video attachment onto original QR', async ({ page }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Pair succeeds -> upload a photo -> unpair & re-pair via PIN -> queued video attaches to the SAME QR with videoStatus === 'ready'!
  const result = await page.evaluate(async () => {
    const { compose } = await import('/js/compositor.js');
    const { createUploadQueue } = await import('/js/upload-queue.js');

    const canvas = await compose({
      layout: 'strip',
      themeId: 'cream',
      overlayId: 'classic',
      message: '',
      school: '',
      shots: [null, null, null, null]
    }, document.createElement('canvas'));
    const pngBlob = await new Promise(res => canvas.toBlob(res, 'image/png'));
    const uploadId = `repair-browser-id-${Date.now()}`;

    // 1) Upload photo under initial session A.
    const photoRes = await fetch('/api/photos', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Upload-Id': uploadId, 'X-Expect-Video': '1' },
      body: pngBlob
    });
    if (photoRes.status !== 201) return { step: 'photo', status: photoRes.status };
    const photo = await photoRes.json();
    const token = photo.url.split('/').at(-1);

    // 2) Queue delayed video as pending_video (simulating video finishing after session expiry / 401).
    const mp4 = new Uint8Array(128);
    mp4.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4);
    const videoBlob = new Blob([mp4], { type: 'video/mp4' });

    const q = createUploadQueue({
      getSession: () => ({ paired: true, uploadMode: 'file' }),
      isTestMode: () => false
    });
    await q.saveRecord({
      uploadId,
      status: 'pending_video',
      photoUploaded: true,
      videoExpected: true,
      videoUploaded: false,
      videoBlob,
      videoContentType: 'video/mp4',
      resultUrl: photo.url,
      qrDataUrl: photo.qr,
      continuationToken: photo.continuationToken || null,
      expiresAt: photo.expiresAt
    });

    // 3) Unpair and re-pair with PIN (new booth_session nonce, same booth_device cookie).
    await fetch('/api/unpair', { method: 'POST' });
    const repairRes = await fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'automated-test-pin' })
    });
    if (!repairRes.ok) return { step: 'repair', status: repairRes.status };

    // 4) Drain queued video -> must succeed on the ORIGINAL QR!
    await q.drain({ manual: true, targetUploadId: uploadId });
    const afterRecord = await q.readRecord(uploadId);
    const meta = await (await fetch(`/api/photos/${token}`)).json();
    q.dispose();
    return {
      step: 'done',
      hasContinuation: Boolean(photo.continuationToken),
      remainingRecord: Boolean(afterRecord),
      videoStatus: meta.videoStatus
    };
  });

  expect(result).toEqual({
    step: 'done',
    hasContinuation: true,
    remainingRecord: false,
    videoStatus: 'ready'
  });
  expect(errors).toEqual([]);
});

storageTest('Fix 2 & Fix 4: late video cap rejection retains memory blob without discard, blocks foreground double-upload, and recovers after >8 upstream failures without online event', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await page.goto('/');
  await expect(page.locator('#welcome-screen')).toBeVisible();

  const checks = await page.evaluate(async () => {
    const { createUploadQueue } = await import('/js/upload-queue.js');
    const origFetch = window.fetch;
    let photoCalls = 0;
    let videoCalls = 0;
    let failCount = 0;
    let currentForegroundId = null;

    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/photos') && opts?.method === 'POST') {
        photoCalls++;
        if (failCount > 0) {
          failCount--;
          return new Response(JSON.stringify({ error: '일시적 업스트림 장애' }), { status: 503 });
        }
        return new Response(JSON.stringify({
          url: 'http://127.0.0.1/p/recovered-after-8',
          qr: 'data:image/png;base64,AA==',
          expiresAt: Date.now() + 86400000
        }), { status: 201 });
      }
      if (String(url).includes('/api/videos') && opts?.method === 'POST') {
        videoCalls++;
        return new Response(JSON.stringify({ ready: true }), { status: 201 });
      }
      return origFetch(url, opts);
    };

    try {
      // A) Fix 2: Tight queue cap rejects late videoBlob -> retained in memory, NOT discarded as videoUnavailable!
      const qCap = createUploadQueue({
        getSession: () => ({ paired: true, uploadMode: 'file' }),
        isTestMode: () => false,
        getForegroundUploadId: () => currentForegroundId,
        maxBytes: 100
      });

      const idCap = `late-cap-id-${Date.now()}`;
      const pngSave = await qCap.saveRecord({
        uploadId: idCap,
        status: 'encoding_video',
        photoUploaded: true,
        videoExpected: true,
        videoUploaded: false,
        resultUrl: 'http://127.0.0.1/p/cap-test',
        qrDataUrl: 'data:image/png;base64,AA==',
        expiresAt: Date.now() + 3600000,
        totalBytes: 20
      });
      // Late video exceeds 100-byte cap!
      const lateBlob = new Blob([new Uint8Array(500)], { type: 'video/mp4' });
      const attachRes = await qCap.attachLateVideo(idCap, lateBlob, 'video/mp4');
      const recAfterCap = await qCap.readRecord(idCap);
      const summaryAfterCap = await qCap.getSummary();
      const itemSummary = summaryAfterCap.items.find(i => i.uploadId === idCap);

      // Foreground race guard: while uploadId is foreground, non-manual drain skips it!
      currentForegroundId = idCap;
      await qCap.drain({ manual: false });
      const videoCallsWhileForeground = videoCalls;

      // Once foreground moves on, drain uploads the in-memory video cleanly without losing it!
      currentForegroundId = null;
      await qCap.drain({ manual: true, targetUploadId: idCap });
      const videoCallsAfterDrain = videoCalls;
      const hasInMemAfterDrain = qCap.hasInMemoryVideo(idCap);
      await qCap.removePending(idCap).catch(() => {});
      qCap.dispose();

      // B) Fix 4: >8 consecutive 503 failures WITHOUT 'online' event -> transitions to slow recovery probe and recovers!
      const qRec = createUploadQueue({
        getSession: () => ({ paired: true, uploadMode: 'file' }),
        isTestMode: () => false,
        baseBackoffMs: 5,
        maxFastBackoffMs: 10,
        slowBackoffMs: 20,
        minWakeupMs: 5
      });

      failCount = 10; // More than old hard cap of 8!
      photoCalls = 0;
      const idSlow = `slow-recover-id-${Date.now()}`;
      await qRec.saveRecord({
        uploadId: idSlow,
        status: 'pending_photo',
        photoBlob: new Blob(['png'], { type: 'image/png' }),
        videoExpected: false
      });
      await qRec.drain({ manual: false });
      // Wait up to 12s for >10 retry cycles to complete and auto-recover!
      const deadline = Date.now() + 12000;
      let recoveredRecord = await qRec.readRecord(idSlow);
      while (recoveredRecord && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 40));
        recoveredRecord = await qRec.readRecord(idSlow);
      }

      // Expired 24h QR stays terminal (failed_permanent) and does NOT infinite-loop!
      const idExpired = `expired-qr-id-${Date.now()}`;
      await qRec.saveRecord({
        uploadId: idExpired,
        status: 'pending_video',
        photoUploaded: true,
        videoExpected: true,
        videoUploaded: false,
        videoBlob: new Blob(['vid'], { type: 'video/mp4' }),
        expiresAt: Date.now() - 5000
      });
      await qRec.drain({ manual: true, targetUploadId: idExpired });
      const expiredRec = await qRec.readRecord(idExpired);
      await qRec.removePending(idExpired).catch(() => {});
      qRec.dispose();

      return {
        pngSaved: pngSave.saved,
        attachSaved: attachRes.saved,
        attachCode: attachRes.code,
        attachRetainedInMemory: attachRes.inMemory,
        videoUnavailableAfterCap: Boolean(recAfterCap?.videoUnavailable),
        itemHasInMemoryVideo: Boolean(itemSummary?.hasInMemoryVideo),
        videoCallsWhileForeground,
        videoCallsAfterDrain,
        hasInMemAfterDrain,
        slowRecovered: recoveredRecord === null,
        slowPhotoCalls: photoCalls,
        expiredStatus: expiredRec?.status,
        expiredCode: expiredRec?.lastErrorCode
      };
    } finally {
      window.fetch = origFetch;
    }
  });

  expect(checks.pngSaved).toBe(true);
  expect(checks.attachSaved).toBe(false);
  expect(checks.attachCode).toBe('QUEUE_BYTES_CAP');
  expect(checks.attachRetainedInMemory).toBe(true);
  expect(checks.videoUnavailableAfterCap).toBe(false);
  expect(checks.itemHasInMemoryVideo).toBe(true);
  expect(checks.videoCallsWhileForeground).toBe(0);
  expect(checks.videoCallsAfterDrain).toBe(1);
  expect(checks.hasInMemAfterDrain).toBe(false);
  expect(checks.slowRecovered).toBe(true);
  expect(checks.slowPhotoCalls).toBe(11);
  expect(checks.expiredStatus).toBe('failed_permanent');
  expect(checks.expiredCode).toBe('QR_EXPIRED');
  expect(errors).toEqual([]);
});

test('Fix 3: IndexedDB SecurityError never throws out of saveRecord, keeps direct download escape hatch with loss warning, and surfaces IDB failure in ops & preflight', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);

  // Block IndexedDB completely before page loads (simulating iOS/Safari Private Mode / SecurityError).
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      get() {
        return {
          open() {
            const err = new DOMException('IndexedDB blocked in test', 'SecurityError');
            throw err;
          }
        };
      }
    });
  });

  await syntheticCamera(page);
  await page.goto('/');
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state', 'initializing');
  await openSettings(page);
  await page.getByLabel('운영 PIN', { exact: true }).fill('automated-test-pin');
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/pair') && r.status() === 200),
    page.getByRole('button', { name: '기기 연결', exact: true }).click()
  ]);
  await expect(page.locator('#pair-status')).toContainText('연결되어');

  // 1) Check operator queue UI & preflight clearly show IDB error (NOT fake 0/20 ok!).
  await page.getByRole('tab', { name: '운영 현황' }).click();
  await expect(page.locator('#ops-queue-summary')).toHaveAttribute('data-storage-error', 'true');
  await expect(page.locator('#ops-queue-summary')).toContainText('확인 불가');
  await page.locator('#ops-preflight-run').click();
  await expect(page.locator('[data-preflight-id="localQueue"]')).toHaveAttribute('data-status', 'fail', { timeout: 10000 });
  await page.locator('#settings-close').click();

  // 2) Simulate photo upload 503 while IDB is broken -> MUST NOT crash, MUST show direct '#local-download-photo' with honest loss warning (NO fake '기기에 보관했어요')!
  await page.route('**/api/photos', async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '서버 점검' }) });
      return;
    }
    await route.continue();
  });

  await design(page, 'strip');
  await chooseCamera(page);
  await page.locator('#capture-start').click();
  // Default captureMode is pick6 when IDB settings are unavailable; select 4 shots once #select-screen appears.
  await expect(page.locator('#select-screen')).toBeVisible({ timeout: 55000 });
  for (const idx of [0, 1, 2, 3]) {
    await page.locator('.shot-choice').nth(idx).click();
  }
  await page.locator('#selection-confirm').click();
  await expect(page.locator('#processing-error')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('#local-download-photo')).toBeVisible();
  await expect(page.locator('#offline-save-next')).toBeHidden();
  await expect(page.locator('#processing-error-message')).toContainText('사라지니');
  await expect(page.locator('#processing-error-message')).not.toContainText('기기에 보관했어요');
  await page.unroute('**/api/photos');
  expect(errors).toEqual([]);
});

test('Fix 5: pickup page refreshes expired 15-min gateway cap once on 401/retry and shows expired screen cleanly on real 24h 404', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Create a real photo + video record on the local test server.
  const created = await page.evaluate(async () => {
    const { compose } = await import('/js/compositor.js');
    const canvas = await compose({ layout: 'strip', themeId: 'cream', overlayId: 'classic', message: '', school: '', shots: [null, null, null, null] }, document.createElement('canvas'));
    const pngBlob = await new Promise(res => canvas.toBlob(res, 'image/png'));
    const uploadId = `pickup-cap-test-${Date.now()}`;
    const pRes = await fetch('/api/photos', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Upload-Id': uploadId, 'X-Expect-Video': '1' },
      body: pngBlob
    });
    const photo = await pRes.json();
    const mp4 = new Uint8Array(128);
    mp4.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4);
    await fetch('/api/videos', {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId },
      body: new Blob([mp4], { type: 'video/mp4' })
    });
    return { url: photo.url, token: photo.url.split('/').at(-1) };
  });

  // Intercept /api/photos/:token to return versioned videoUrl simulating 15-min gateway cap rotation!
  let metaCalls = 0;
  let staleVideo401Calls = 0;
  let freshVideoOkCalls = 0;
  let force404 = false;

  await page.route(`**/api/photos/${created.token}`, async route => {
    metaCalls++;
    if (force404) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: '만료됨' }) });
      return;
    }
    const resp = await route.fetch();
    const json = await resp.json();
    // 1st call returns stale cap=v1; 2nd+ call returns fresh cap=v2!
    json.videoUrl = `${json.videoUrl}?cap=${metaCalls === 1 ? 'stale-v1' : 'fresh-v2'}`;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
  });

  await page.route(`**/p/${created.token}/video*`, async route => {
    const reqUrl = route.request().url();
    if (reqUrl.includes('cap=stale-v1')) {
      staleVideo401Calls++;
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Capability expired' }) });
      return;
    }
    freshVideoOkCalls++;
    await route.continue();
  });

  // Open pickup page (initially loads photo tab with cap=stale-v1 metadata).
  await page.goto(created.url);
  await expect(page.locator('#pickup-image')).toBeVisible({ timeout: 15000 });
  expect(metaCalls).toBe(1);

  // Switch to video tab -> stale-v1 returns 401 -> pickup.js auto-refreshes /api/photos/:token ONCE -> fetches fresh-v2 -> succeeds!
  await page.locator('#pickup-video-tab').click();
  await expect(page.locator('#pickup-video')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#pickup-video-retry')).toBeHidden();
  expect(staleVideo401Calls).toBe(1);
  expect(metaCalls).toBe(2);
  expect(freshVideoOkCalls).toBe(1);

  // Now simulate real 24h expiration (404) on a second visit -> shows #pickup-missing cleanly without looping!
  force404 = true;
  await page.goto(created.url);
  await expect(page.locator('#pickup-missing')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#pickup-content')).toBeHidden();
  expect(errors).toEqual([]);
});

test('iPhone 4h expiry HUD displays cleanly only when remote camera is connected, avoids overlap across iPad viewports, and hides on local/capture/disconnect', async ({ page, context, browserName }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Default local camera: HUD MUST be hidden!
  await expect(page.locator('#remote-expiry-hud')).toBeHidden();

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) {
    // WebKit on Windows lacks RTCPeerConnection; still verify local state stays hidden with zero errors.
    expect(browserName).toBe('webkit');
    expect(errors).toEqual([]);
    return;
  }

  // Pair an iPhone remote camera room -> verify 4h expiry text in settings and subtle HUD on kiosk screen!
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  const roomResp = page.waitForResponse(r => r.url().endsWith('/api/camera/rooms') && r.request().method() === 'POST');
  await page.locator('#remote-create').click();
  const room = await (await roomResp).json();
  expect(room.expiresAt - room.createdAt).toBe(4 * 3600_000);

  const senderUrl = await page.locator('#remote-url').inputValue();
  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await syntheticPhoneRearCamera(phone);
  await phone.goto(senderUrl);
  await phone.locator('#sender-start').click();
  await expect(page.locator('#remote-badge')).toHaveText('연결됨', { timeout: 20000 });
  await expect(page.locator('#remote-expiry')).toContainText('만료');
  await page.locator('#settings-close').click();

  // Move to design screen (where 30s #step-timer-hud is also visible!) and verify ZERO overlap across 932x600, 1180x820, 1366x1024!
  await page.mouse.click(240, 500);
  await expect(page.locator('#design-screen')).toBeVisible();
  await expect(page.locator('#remote-expiry-hud')).toBeVisible();
  await expect(page.locator('#remote-expiry-hud')).toHaveText(/^아이폰 · (?:\d{1,2}\/\d{1,2} )?\d{2}:\d{2} 만료$/);
  await expect(page.locator('#step-timer-hud')).toBeVisible();

  const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  for (const vp of [{ width: 932, height: 600 }, { width: 1180, height: 820 }, { width: 1366, height: 1024 }]) {
    await page.setViewportSize(vp);
    await noOverflow(page);
    const hudBox = await page.locator('#remote-expiry-hud').boundingBox();
    const timerBox = await page.locator('#step-timer-hud').boundingBox();
    const stepperBox = await page.locator('.stepper').boundingBox();
    const settingsBox = await page.locator('#settings-open').boundingBox();
    expect(hudBox).not.toBeNull();
    expect(overlaps(hudBox, timerBox)).toBe(false);
    expect(overlaps(hudBox, stepperBox)).toBe(false);
    expect(overlaps(hudBox, settingsBox)).toBe(false);
    const pe = await page.locator('#remote-expiry-hud').evaluate(el => getComputedStyle(el).pointerEvents);
    expect(pe).toBe('none');
  }
  await page.setViewportSize({ width: 1180, height: 820 });
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/remote-expiry-hud.png' });
  }

  // Switch back to local camera -> HUD hides immediately!
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('local');
  await page.locator('#settings-close').click();
  await expect(page.locator('#remote-expiry-hud')).toBeHidden();

  // Switch back to remote, then disconnect -> HUD hides cleanly!
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('remote');
  await page.locator('#settings-close').click();
  await expect(page.locator('#remote-expiry-hud')).toBeVisible();

  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-disconnect').click();
  await page.locator('#settings-close').click();
  await expect(page.locator('#remote-expiry-hud')).toBeHidden();

  await phone.close();
  expect(errors).toEqual([]);
});

test('Perf A: timelapse pre-renders static date in O(1) getImageData reads, preserves exact VIDEO_TIMING, and matches compositor date contrast', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await page.goto('/');
  await expect(page.locator('#welcome-screen')).toBeVisible();

  const perfResult = await page.evaluate(async () => {
    const { VIDEO_TIMING } = await import('/js/timelapse.js');
    const { compose, drawCaptureDate, geometry } = await import('/js/compositor.js');

    // Verify VIDEO_TIMING invariant is untouched.
    const timing = { ...VIDEO_TIMING };

    // Verify drawCaptureDate sampleCtx parity across light, dark, poster (top-center), and hidden!
    const cases = [
      { name: 'white-bottom', layout: 'strip', themeId: 'white', overlayId: 'none', dateMode: 'auto' },
      { name: 'black-bottom', layout: 'strip', themeId: 'black', overlayId: 'none', dateMode: 'auto' },
      { name: 'poster-top', layout: 'strip', themeId: 'cream', overlayId: 'poster', dateMode: 'auto' },
      { name: 'hidden', layout: 'strip', themeId: 'cream', overlayId: 'none', dateMode: 'off' }
    ];
    const parity = [];
    for (const c of cases) {
      const cfg = {
        layout: c.layout,
        themeId: c.themeId,
        overlayId: c.overlayId,
        dateMode: c.dateMode,
        capturedAt: Date.parse('2026-12-04T12:00:00+09:00'),
        message: '',
        school: '',
        shots: [null, null, null, null]
      };
      const scale = 0.5;
      const g = geometry(c.layout);
      const w = Math.round(g.width * scale);
      const h = Math.round(g.height * scale);

      // Reference: draw directly onto full composed canvas
      const refCanvas = await compose(cfg, document.createElement('canvas'), w);
      const refCtx = refCanvas.getContext('2d');

      // Optimized: static background without date, then drawCaptureDate onto separate foreground using sampleCtx
      const baseCanvas = await compose({ ...cfg, dateMode: 'off' }, document.createElement('canvas'), w);
      const fgCanvas = document.createElement('canvas');
      fgCanvas.width = w; fgCanvas.height = h;
      const fgCtx = fgCanvas.getContext('2d');

      let readCount = 0;
      const origGet = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        readCount++;
        return origGet.apply(this, args);
      };
      try {
        drawCaptureDate(fgCtx, cfg, scale, { sampleCtx: baseCanvas.getContext('2d') });
      } finally {
        CanvasRenderingContext2D.prototype.getImageData = origGet;
      }

      const merged = document.createElement('canvas');
      merged.width = w; merged.height = h;
      const mCtx = merged.getContext('2d');
      mCtx.drawImage(baseCanvas, 0, 0);
      mCtx.drawImage(fgCanvas, 0, 0);

      // Compare pixels in the date band!
      const refData = refCtx.getImageData(0, 0, w, h).data;
      const mergedData = mCtx.getImageData(0, 0, w, h).data;
      let maxDiff = 0;
      for (let i = 0; i < refData.length; i += 4) {
        const d = Math.max(
          Math.abs(refData[i] - mergedData[i]),
          Math.abs(refData[i + 1] - mergedData[i + 1]),
          Math.abs(refData[i + 2] - mergedData[i + 2])
        );
        if (d > maxDiff) maxDiff = d;
      }
      parity.push({
        name: c.name,
        readCount,
        maxDiff
      });
    }

    // Verify source of timelapse.js calls drawCaptureDate ONCE (outside per-frame draw())!
    const tlSrc = await (await fetch('/js/timelapse.js')).text();
    const drawDateMatches = (tlSrc.match(/drawCaptureDate\(/g) || []).length;

    return { timing, parity, drawDateMatches };
  });

  expect(perfResult.timing).toEqual({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 });
  expect(perfResult.drawDateMatches).toBe(1); // single pre-render call (NOT inside per-frame draw loop)
  for (const row of perfResult.parity) {
    expect(row.readCount).toBeLessThanOrEqual(5);
    expect(row.maxDiff).toBeLessThanOrEqual(2);
  }
  expect(errors).toEqual([]);
});

test('Perf B: renderFrames preserves DOM/scroll/focus on Step 2-2, performs 0 thumbnail re-composes on overlay click, and updates only 5 overlays on theme click', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Move to Step 2-1 -> Step 2-2 (theme/overlay selection)
  await page.mouse.click(240, 500);
  await expect(page.locator('#design-screen')).toBeVisible();
  await page.locator('#shape-next').click();
  await expect(page.locator('[data-design-step="2"]')).toBeVisible();
  await expect(page.locator('#frame-options .frame-option')).toHaveCount(6);
  await expect(page.locator('#overlay-options .frame-option.overlay-option')).toHaveCount(5);

  const perfCheck = await page.evaluate(async () => {
    const themeBtnsBefore = Array.from(document.querySelectorAll('#frame-options .frame-option'));
    const overlayBtnsBefore = Array.from(document.querySelectorAll('#overlay-options .frame-option.overlay-option'));
    const overlayBox = document.querySelector('#overlay-options');

    // Wait for initial thumbnails to settle before spying.
    await new Promise(r => setTimeout(r, 300));

    // Count canvas drawImage calls specifically targeting thumbnail canvases inside #frame-options / #overlay-options!
    let themeThumbDraws = 0;
    let overlayThumbDraws = 0;
    const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      const c = this.canvas;
      if (c?.closest?.('#frame-options')) themeThumbDraws++;
      if (c?.closest?.('#overlay-options')) overlayThumbDraws++;
      return origDrawImage.apply(this, args);
    };

    try {
      // 1) Click an overlay button -> 0 theme/overlay thumbnail re-composes, DOM nodes & focus preserved!
      const targetOverlay = overlayBtnsBefore[2];
      targetOverlay.focus();
      targetOverlay.click();
      await new Promise(r => setTimeout(r, 150));

      const afterOverlayClick = {
        themeDraws: themeThumbDraws,
        overlayDraws: overlayThumbDraws,
        sameThemeNodes: themeBtnsBefore.every((n, i) => n === document.querySelectorAll('#frame-options .frame-option')[i]),
        sameOverlayNodes: overlayBtnsBefore.every((n, i) => n === document.querySelectorAll('#overlay-options .frame-option.overlay-option')[i]),
        focusPreserved: document.activeElement === targetOverlay,
        pressed: targetOverlay.getAttribute('aria-pressed')
      };

      // 2) Click a theme button -> preserves ALL 11 DOM buttons + focus, updates ONLY the 5 overlay thumbnails (0 theme thumbnail re-renders)!
      themeThumbDraws = 0;
      overlayThumbDraws = 0;
      const targetTheme = document.querySelector('#frame-options [data-theme-id="black"]');
      targetTheme.focus();
      targetTheme.click();
      await new Promise(r => setTimeout(r, 300));

      // Verify overlay thumbnail pixel actually turned dark (black theme)!
      const sampleCanvas = document.querySelector('#overlay-options .frame-option.overlay-option canvas');
      const px = Array.from(sampleCanvas.getContext('2d').getImageData(2, 2, 1, 1).data).slice(0, 3);

      const afterThemeClick = {
        themeDraws: themeThumbDraws,
        overlayDraws: overlayThumbDraws,
        sameThemeNodes: themeBtnsBefore.every((n, i) => n === document.querySelectorAll('#frame-options .frame-option')[i]),
        sameOverlayNodes: overlayBtnsBefore.every((n, i) => n === document.querySelectorAll('#overlay-options .frame-option.overlay-option')[i]),
        focusPreserved: document.activeElement === targetTheme,
        pressed: targetTheme.getAttribute('aria-pressed'),
        overlayPixelMax: Math.max(...px)
      };

      return { afterOverlayClick, afterThemeClick, hasOverlayBox: Boolean(overlayBox) };
    } finally {
      CanvasRenderingContext2D.prototype.drawImage = origDrawImage;
    }
  });

  expect(perfCheck.afterOverlayClick).toEqual({
    themeDraws: 0,
    overlayDraws: 0,
    sameThemeNodes: true,
    sameOverlayNodes: true,
    focusPreserved: true,
    pressed: 'true'
  });
  expect(perfCheck.afterThemeClick.themeDraws).toBe(0);
  expect(perfCheck.afterThemeClick.overlayDraws).toBeGreaterThan(0);
  expect(perfCheck.afterThemeClick.sameThemeNodes).toBe(true);
  expect(perfCheck.afterThemeClick.sameOverlayNodes).toBe(true);
  expect(perfCheck.afterThemeClick.focusPreserved).toBe(true);
  expect(perfCheck.afterThemeClick.pressed).toBe('true');
  expect(perfCheck.afterThemeClick.overlayPixelMax).toBeLessThan(60);
  expect(errors).toEqual([]);
});
