import { expect } from '@playwright/test';
import { test, storageTest, syntheticCamera, pair, openSettings, welcome, design, chooseCamera, noOverflow, errorsOn } from './helpers.js';

async function fastCaptureToSelect(page, layout = 'grid') {
  await design(page, layout);
  await chooseCamera(page);
  await page.locator('#capture-start').click();
  await expect(page.locator('#select-screen')).toBeVisible({ timeout: 55000 });
  await expect(page.locator('.shot-choice')).toHaveCount(6);
}

test('restored welcome screen omits welcome-demo, preserves centered copy, touch cue, and 6-object hero3D without overflow', async ({ page, browserName }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  await expect(page.locator('#welcome-demo')).toHaveCount(0);
  await expect(page.locator('.welcome-copy .eyebrow')).toHaveText('PHOTO BOOTH');
  await expect(page.locator('.welcome-copy h1')).toHaveText('화면을 눌러 주세요.');
  await expect(page.locator('.touch-cue')).toBeVisible();

  for (const size of [{ width: 1180, height: 820 }, { width: 932, height: 600 }]) {
    await page.setViewportSize(size);
    await noOverflow(page);
  }
  await page.setViewportSize({ width: 1180, height: 820 });

  if (browserName === 'chromium') {
    await expect(page.locator('#hero-stage')).toHaveAttribute('data-object-count', '6');
    await expect.poll(async () => Number(await page.locator('#hero-stage').getAttribute('data-frames') || '0')).toBeGreaterThan(1);
    await page.screenshot({ path: 'docs/evidence/welcome.png' });
  }

  // Full-screen touch still begins the booth cleanly.
  await page.mouse.click(240, 500);
  await expect(page.locator('#design-screen')).toBeVisible();
  expect(errors).toEqual([]);
});

storageTest('restored camera controls keep simple 3-division guide toggle, omit pose guides, and safely ignore legacy guideMode', async ({ page, browserName }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);

  // Seed legacy local settings with removed guideMode='duo' to verify safe ignore without errors.
  await page.goto('/about.html');
  await page.evaluate(async () => {
    await new Promise(resolve => {
      const del = indexedDB.deleteDatabase('school-photobooth');
      del.onsuccess = del.onerror = del.onblocked = resolve;
    });
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('school-photobooth', 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('settings');
        db.createObjectStore('frames', { keyPath: 'id' });
        db.createObjectStore('uploadQueue', { keyPath: 'uploadId' });
        db.createObjectStore('recoveryLog', { keyPath: 'uploadId' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put({ school: '', captureMode: 'pick6', guideMode: 'duo', showGuideGrid: false }, 'booth');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  });

  await page.goto('/');
  await pair(page);
  await design(page, 'grid');
  await chooseCamera(page);

  await expect(page.locator('#camera-pose-guide, #camera-guide-controls, [data-guide-mode]')).toHaveCount(0);
  await expect(page.locator('#guide-grid-toggle')).toBeVisible();
  await expect(page.locator('#guide-grid-toggle')).toHaveText('구도 가이드');
  await expect(page.locator('#guide-grid-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#camera-guide-grid')).toBeHidden();

  await page.locator('#guide-grid-toggle').click();
  await expect(page.locator('#guide-grid-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#camera-guide-grid')).toBeVisible();

  for (const size of [{ width: 1180, height: 820 }, { width: 932, height: 600 }]) {
    await page.setViewportSize(size);
    await noOverflow(page);
  }
  await page.setViewportSize({ width: 1180, height: 820 });
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/camera.png' });
  }

  // Persists simple showGuideGrid cleanly across reload.
  await page.reload();
  await design(page, 'strip');
  await chooseCamera(page);
  await expect(page.locator('#guide-grid-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#camera-guide-grid')).toBeVisible();
  expect(errors).toEqual([]);
});

test('4-cut live preview supports tap-to-swap, drag-to-swap, keyboard Enter/Escape, keeps 60s timer intact, handles 60s race, and maps final PNG', async ({ page, browserName }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);
  await openSettings(page);
  await page.locator('#setting-capture-mode').selectOption('pick6');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();

  await fastCaptureToSelect(page, 'grid');
  // Select 4 shots in order [2, 0, 5, 1]
  for (const idx of [2, 0, 5, 1]) {
    await page.locator('.shot-choice').nth(idx).click();
  }
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '2,0,5,1');

  // Record 60s timer remaining before swaps — swapping must NOT reset 60s timer!
  await page.waitForTimeout(1100);
  const remBefore = Number(await page.locator('#step-timer-hud').getAttribute('data-remaining-ms'));
  expect(remBefore).toBeLessThan(59500);

  // 1) Tap-to-swap: slot 0 <-> slot 2 => [5, 0, 2, 1]
  await page.locator('.slot-hit[data-slot-index="0"]').click();
  await expect(page.locator('.slot-hit[data-slot-index="0"]')).toHaveAttribute('data-swap-selected', 'true');
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/select-slot-swap.png' });
  }
  await page.locator('.slot-hit[data-slot-index="2"]').click();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '5,0,2,1');
  await expect(page.locator('.shot-choice').nth(5).locator('.selection-order')).toHaveText('1');
  await expect(page.locator('.shot-choice').nth(2).locator('.selection-order')).toHaveText('3');

  // Verify timer did NOT reset.
  const remAfterTap = Number(await page.locator('#step-timer-hud').getAttribute('data-remaining-ms'));
  expect(remAfterTap).toBeLessThanOrEqual(remBefore);

  // 2) Pointer drag-and-drop: slot 1 -> slot 3 => [5, 1, 2, 0]
  const box1 = await page.locator('.slot-hit[data-slot-index="1"]').boundingBox();
  const box3 = await page.locator('.slot-hit[data-slot-index="3"]').boundingBox();
  await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2);
  await page.mouse.down();
  await page.mouse.move(box3.x + box3.width / 2, box3.y + box3.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '5,1,2,0');

  // 3) Keyboard Enter select + Escape cancel (no accidental swap)
  await page.locator('.slot-hit[data-slot-index="0"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.slot-hit[data-slot-index="0"]')).toHaveAttribute('data-swap-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator('.slot-hit[data-slot-index="0"]')).toHaveAttribute('data-swap-selected', 'false');
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '5,1,2,0');

  // 4) Dropping on same slot / outside must not lose or duplicate entries.
  const box0 = await page.locator('.slot-hit[data-slot-index="0"]').boundingBox();
  await page.mouse.move(box0.x + box0.width / 2, box0.y + box0.height / 2);
  await page.mouse.down();
  await page.mouse.move(box0.x - 60, box0.y - 40, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '5,1,2,0');

  // Capture expected colors for swapped order [5, 1, 2, 0] and confirm final PNG matches!
  const expectedColors = await page.locator('.shot-choice canvas').evaluateAll(canvases =>
    [5, 1, 2, 0].map(i => {
      const c = canvases[i];
      return Array.from(c.getContext('2d').getImageData(Math.floor(c.width * 0.2), Math.floor(c.height * 0.15), 1, 1).data).slice(0, 3);
    })
  );
  await page.locator('#selection-confirm').click();
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 30000 });
  const finalColors = await page.locator('#result-image').evaluate(async img => {
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const g = (await import('/js/compositor.js')).geometry('grid');
    return g.slots.map(s => Array.from(ctx.getImageData(Math.floor(s.x + g.photoWidth * 0.2), Math.floor(s.y + g.photoHeight * 0.15), 1, 1).data).slice(0, 3));
  });
  finalColors.forEach((rgb, i) => rgb.forEach((ch, j) => expect(Math.abs(ch - expectedColors[i][j])).toBeLessThan(6)));
  expect(errors).toEqual([]);
});

test('60s selection expiry during pending slot swap cancels highlight cleanly and auto-fills remaining slots with zero duplicates', async ({ page }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await page.clock.install();
  await syntheticCamera(page);
  await pair(page);
  await openSettings(page);
  await page.locator('#setting-capture-mode').selectOption('pick6');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();

  await design(page, 'strip');
  await chooseCamera(page);
  await page.locator('#capture-start').click();
  // Advance past 2s intro + 6 shots (~38s total) using fast-forward ticks so capture completes cleanly.
  for (let i = 0; i < 45; i++) {
    await page.clock.runFor(1000);
    if (await page.locator('#select-screen').isVisible()) break;
  }
  await expect(page.locator('#select-screen')).toBeVisible({ timeout: 15000 });
  // Pick 2 shots [3, 1] and leave slot 0 highlighted as pending swap when 60s timer expires!
  await page.locator('.shot-choice').nth(3).click();
  await page.locator('.shot-choice').nth(1).click();
  await page.locator('.slot-hit[data-slot-index="0"]').click();
  await expect(page.locator('.slot-hit[data-slot-index="0"]')).toHaveAttribute('data-swap-selected', 'true');

  // Expire 60s timer while pending swap is active -> must auto-fill [3, 1, 0, 2] cleanly and reach result screen with zero errors!
  await page.clock.runFor(61000);
  await expect(page.locator('#select-screen')).toBeHidden({ timeout: 15000 });
  for (let i = 0; i < 20; i++) {
    if (await page.locator('#result-screen').isVisible()) break;
    await page.clock.runFor(500);
  }
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 25000 });
  expect(errors).toEqual([]);
});

storageTest('IndexedDB v2->v3 upgrade preserves settings/frames, queues offline/failed outputs safely without silent eviction, handles 401/4xx/video-only/250MiB cap, and isolates next team', async ({ page, browserName }) => {
  test.setTimeout(150000);
  const errors = errorsOn(page);
  await syntheticCamera(page);

  // 1) Seed an authentic v2 IndexedDB on a static page (no open app DB handle) BEFORE opening the app!
  await page.goto('/about.html');
  await page.evaluate(async () => {
    await new Promise(resolve => {
      const del = indexedDB.deleteDatabase('school-photobooth');
      del.onsuccess = del.onerror = del.onblocked = resolve;
    });
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('school-photobooth', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('settings');
        db.createObjectStore('frames', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['settings', 'frames'], 'readwrite');
        tx.objectStore('settings').put({ school: '기존학교 V2', captureMode: 'quick4', showGuideGrid: true }, 'booth');
        tx.objectStore('frames').put({ id: 'legacy-frame-1', name: 'V2프레임', layout: 'strip', showCaption: true, blob: new Blob(['png-bytes'], { type: 'image/png' }) });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  });

  // Open kiosk app to trigger authentic v2 -> v3 upgrade automatically.
  await page.goto('/');
  await expect(page.locator('#welcome-screen')).toBeVisible();
  const upgraded = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('school-photobooth');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const version = db.version;
    const stores = Array.from(db.objectStoreNames).sort();
    const booth = await new Promise(res => { const q = db.transaction('settings').objectStore('settings').get('booth'); q.onsuccess = () => res(q.result); });
    const frames = await new Promise(res => { const q = db.transaction('frames').objectStore('frames').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    return { version, stores, school: booth?.school, frameCount: frames.length, frameIsBlob: frames[0]?.blob instanceof Blob };
  });
  expect(upgraded.version).toBe(3);
  expect(upgraded.stores).toEqual(['frames', 'recoveryLog', 'settings', 'uploadQueue']);
  expect(upgraded.school).toBe('기존학교 V2');
  expect(upgraded.frameCount).toBe(1);
  expect(upgraded.frameIsBlob).toBe(true);

  await pair(page);

  // 2) Simulate photo upload failure (503) -> persists PNG in uploadQueue, shows honest offline-saved result (NO fake QR!), survives reload!
  let failPhoto = true;
  const seenPhotoUploadIds = [];
  await page.route('**/api/photos', async route => {
    if (route.request().method() === 'POST') {
      seenPhotoUploadIds.push(route.request().headers()['x-upload-id']);
      if (failPhoto) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '일시적 서버 점검 중이에요.' }) });
        return;
      }
    }
    await route.continue();
  });

  await design(page, 'strip');
  await chooseCamera(page);
  await page.locator('#capture-start').click();
  await expect(page.locator('#processing-error')).toBeVisible({ timeout: 55000 });
  await expect(page.locator('#offline-save-next')).toBeVisible();
  await page.locator('#offline-save-next').click();

  // Honest offline result screen: NO fake QR, clear operator notice, allows moving to next team.
  await expect(page.locator('#result-screen')).toBeVisible();
  await expect(page.locator('#qr-area')).toBeHidden();
  await expect(page.locator('#offline-result-box')).toBeVisible();
  await expect(page.locator('#offline-result-box')).toContainText('기기에 보관했어요.');
  await page.locator('#next-team').click();
  await expect(page.locator('#welcome-screen')).toBeVisible();

  // Reload while still failing -> item remains persisted in IDB and visible in operator '전송 대기' list!
  await page.reload();
  await openSettings(page);
  await page.getByRole('tab', { name: '운영 현황' }).click();
  await expect(page.locator('.ops-queue-item')).toHaveCount(1);
  await expect(page.locator('#ops-queue-summary')).toContainText('전송 대기 1/20팀');
  if (browserName === 'chromium') {
    await page.locator('.ops-queue-item').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'docs/evidence/ops-queue-recovery.png' });
  }

  // 3) Re-enable server and test session isolation: move student to design screen while background queue drains -> student UI is NEVER overwritten!
  await page.locator('#settings-close').click();
  await welcome(page);
  await expect(page.locator('#design-screen')).toBeVisible();

  failPhoto = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  // Wait for background drain to clear uploadQueue and populate recoveryLog.
  await expect.poll(async () => page.evaluate(async () => {
    const db = await new Promise(res => { const r = indexedDB.open('school-photobooth'); r.onsuccess = () => res(r.result); });
    const q = await new Promise(res => { const r = db.transaction('uploadQueue').objectStore('uploadQueue').getAll(); r.onsuccess = () => res(r.result); });
    const log = await new Promise(res => { const r = db.transaction('recoveryLog').objectStore('recoveryLog').getAll(); r.onsuccess = () => res(r.result); });
    db.close();
    return { pending: q.length, recovered: log.length, hasQr: Boolean(log[0]?.qrDataUrl) };
  }), { timeout: 15000 }).toEqual({ pending: 0, recovered: 1, hasQr: true });

  // Student is STILL cleanly on #design-screen (NOT overwritten by background completion!).
  await expect(page.locator('#design-screen')).toBeVisible();
  // Same uploadId was reused idempotently!
  expect(seenPhotoUploadIds.length).toBeGreaterThanOrEqual(2);
  expect(new Set(seenPhotoUploadIds).size).toBe(1);

  // Verify operator can reopen QR and expired QR is clearly labeled '만료됨'.
  await page.evaluate(async () => {
    const db = await new Promise(res => { const r = indexedDB.open('school-photobooth'); r.onsuccess = () => res(r.result); });
    const tx = db.transaction('recoveryLog', 'readwrite');
    tx.objectStore('recoveryLog').put({
      uploadId: 'expired-demo-id-0001',
      createdAt: Date.now() - 100000,
      completedAt: Date.now() - 90000,
      resultUrl: 'http://127.0.0.1/p/expired',
      qrDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      expiresAt: Date.now() - 5000,
      hasVideo: false
    });
    await new Promise(res => { tx.oncomplete = res; });
    db.close();
  });
  await openSettings(page);
  await page.getByRole('tab', { name: '운영 현황' }).click();
  await expect(page.locator('.ops-recovery-item[data-expired="true"]')).toContainText('만료됨');
  await page.locator('.ops-recovery-item[data-expired="false"] button').first().click();
  await expect(page.locator('#recovery-qr-dialog')).toBeVisible();
  await expect(page.locator('#recovery-qr-status')).toHaveText('유효한 QR코드');
  await page.locator('#recovery-qr-done').click();
  await page.locator('#settings-close').click();

  // 4) Direct module checks for photo-ok/video-fail, 401 pause, 400 permanent stop, and 250MiB cap with ZERO silent eviction!
  const edgeChecks = await page.evaluate(async () => {
    const { createUploadQueue } = await import('/js/upload-queue.js');
    let authExpiredCalls = 0;
    const origFetch = window.fetch;
    let photoPosts = 0;
    let videoPosts = 0;
    let mode = 'video-only';

    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/photos') && opts?.method === 'POST') {
        photoPosts++;
        if (mode === '401') return new Response(JSON.stringify({ error: 'PIN 필요' }), { status: 401 });
        if (mode === '400') return new Response(JSON.stringify({ error: '잘못된 PNG' }), { status: 400 });
        return new Response(JSON.stringify({ url: 'http://127.0.0.1/p/ok', qr: 'data:image/png;base64,AA==', expiresAt: Date.now() + 60000 }), { status: 201 });
      }
      if (String(url).includes('/api/videos') && opts?.method === 'POST') {
        videoPosts++;
        return new Response(JSON.stringify({ ready: true }), { status: 201 });
      }
      return origFetch(url, opts);
    };

    try {
      const q = createUploadQueue({
        getSession: () => ({ paired: true, uploadMode: 'file' }),
        isTestMode: () => false,
        onAuthExpired: () => { authExpiredCalls++; }
      });

      // A) Photo already uploaded, only video pending -> retry sends ONLY /api/videos (0 photo posts!)
      await q.saveRecord({
        uploadId: 'video-only-team-0001',
        status: 'pending_video',
        photoUploaded: true,
        videoExpected: true,
        videoUploaded: false,
        videoBlob: new Blob(['webm'], { type: 'video/webm' }),
        resultUrl: 'http://127.0.0.1/p/vidonly',
        qrDataUrl: 'data:image/png;base64,AA==',
        expiresAt: Date.now() + 60000
      });
      await q.drain({ manual: true, targetUploadId: 'video-only-team-0001' });
      const videoOnlyPhotoPosts = photoPosts;
      const videoOnlyVideoPosts = videoPosts;

      // B) HTTP 401 -> transitions to needs_auth and stops cleanly
      mode = '401';
      await q.saveRecord({
        uploadId: 'auth-401-team-0001',
        status: 'pending_photo',
        photoBlob: new Blob(['png'], { type: 'image/png' }),
        videoExpected: false
      });
      await q.drain({ manual: true, targetUploadId: 'auth-401-team-0001' });
      const rec401 = await q.readRecord('auth-401-team-0001');

      // C) HTTP 400 -> transitions to failed_permanent (no infinite auto-retry)
      mode = '400';
      await q.saveRecord({
        uploadId: 'perm-400-team-0001',
        status: 'pending_photo',
        photoBlob: new Blob(['bad'], { type: 'image/png' }),
        videoExpected: false
      });
      await q.drain({ manual: true, targetUploadId: 'perm-400-team-0001' });
      const rec400 = await q.readRecord('perm-400-team-0001');

      // D) 250 MiB cap -> rejects new item WITHOUT silently deleting existing items!
      await q.saveRecord({
        uploadId: 'heavy-existing-0001',
        status: 'pending_photo',
        photoBlob: new Blob(['x'], { type: 'image/png' }),
        totalBytes: 249 * 1024 * 1024
      });
      const capAttempt = await q.saveRecord({
        uploadId: 'overflow-new-0002',
        status: 'pending_photo',
        photoBlob: new Blob(['y'], { type: 'image/png' }),
        totalBytes: 5 * 1024 * 1024
      });
      const existingStillThere = Boolean(await q.readRecord('heavy-existing-0001'));

      await q.removePending('auth-401-team-0001');
      await q.removePending('perm-400-team-0001');
      await q.removePending('heavy-existing-0001');
      q.dispose();
      return {
        videoOnlyPhotoPosts,
        videoOnlyVideoPosts,
        authExpiredCalls,
        status401: rec401?.status,
        status400: rec400?.status,
        capSaved: capAttempt.saved,
        capCode: capAttempt.code,
        existingStillThere
      };
    } finally {
      window.fetch = origFetch;
    }
  });

  expect(edgeChecks.videoOnlyPhotoPosts).toBe(0);
  expect(edgeChecks.videoOnlyVideoPosts).toBe(1);
  expect(edgeChecks.authExpiredCalls).toBe(1);
  expect(edgeChecks.status401).toBe('needs_auth');
  expect(edgeChecks.status400).toBe('failed_permanent');
  expect(edgeChecks.capSaved).toBe(false);
  expect(edgeChecks.capCode).toBe('QUEUE_BYTES_CAP');
  expect(edgeChecks.existingStillThere).toBe(true);

  await page.unroute('**/api/photos');
  expect(errors).toEqual([]);
});

test('operator preflight runs only on explicit click, reports honest local-mode scope without disrupting active camera, and keeps student screens clean', async ({ page, browserName }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Student screens must NEVER display preflight debug UI.
  await expect(page.locator('#ops-preflight-box')).toBeHidden();

  // Warm local camera first so preflight can inspect a live stream without stopping it.
  await design(page, 'strip');
  await chooseCamera(page);

  await openSettings(page);
  await page.getByRole('tab', { name: '운영 현황' }).click();
  await expect(page.locator('#ops-preflight-box')).toBeHidden();

  let preflightCalls = 0;
  page.on('request', req => {
    if (req.url().endsWith('/api/ops/preflight') && req.method() === 'POST') preflightCalls++;
  });

  await page.locator('#ops-preflight-run').click();
  await expect(page.locator('#ops-preflight-box')).toBeVisible();
  await expect(page.locator('#ops-preflight-summary')).toContainText('점검 완료', { timeout: 10000 });
  expect(preflightCalls).toBe(1);

  await expect(page.locator('[data-preflight-id="auth"]')).toHaveAttribute('data-status', 'ok');
  await expect(page.locator('[data-preflight-id="storage"]')).toHaveAttribute('data-status', 'ok');
  await expect(page.locator('[data-preflight-id="storage"]')).toContainText('실제 쓰기 미검증');
  await expect(page.locator('[data-preflight-id="drive"]')).toHaveAttribute('data-status', 'unconfigured');
  await expect(page.locator('[data-preflight-id="drive"]')).toContainText('로컬 파일 모드');
  await expect(page.locator('[data-preflight-id="gateway"]')).toHaveAttribute('data-status', 'unconfigured');
  await expect(page.locator('[data-preflight-id="camera"]')).toHaveAttribute('data-status', 'ok');
  await expect(page.locator('[data-preflight-id="localQueue"]')).toHaveAttribute('data-status', 'ok');

  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/ops-preflight.png' });
  }

  // Preflight must NOT have stopped any camera tracks!
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);
  expect(errors).toEqual([]);
});
