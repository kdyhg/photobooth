import { expect } from '@playwright/test';
import { test, syntheticCamera, pair, openSettings, design, chooseCamera, noOverflow, errorsOn, canRecord } from './helpers.js';

async function syntheticPhoneRearCamera(page) {
  await page.addInitScript(() => {
    window.__senderCameraCalls = 0;
    window.__senderConstraints = null;
    window.__senderStoppedTracks = 0;
    const mediaDevices = navigator.mediaDevices || {};
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
    Object.defineProperty(mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async constraints => {
        window.__senderCameraCalls++;
        window.__senderConstraints = constraints;
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        function paint() {
          // Distinct vivid emerald frame with moving bar to prove real WebRTC video frames reach the iPad.
          ctx.fillStyle = '#189e68';
          ctx.fillRect(0, 0, 1280, 720);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(140 + (frame % 48) * 18, 490, 90, 120);
          ctx.fillStyle = '#0d2b1f';
          ctx.font = '64px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(`IPHONE REAR ${frame++}`, 640, 340);
        }
        paint();
        const timer = setInterval(paint, 100);
        const stream = canvas.captureStream(15);
        const track = stream.getVideoTracks()[0];
        const origStop = track.stop.bind(track);
        track.stop = () => {
          clearInterval(timer);
          window.__senderStoppedTracks++;
          origStop();
        };
        return stream;
      }
    });
    // Expose active peer connection for stalled-frame simulation in tests only.
    const NativePC = window.RTCPeerConnection;
    if (NativePC) {
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) { super(...args); window.__senderPC = this; }
      };
    }
  });
}

test('remote iPhone WebRTC stream feeds iPad filters, capture, timelapse, QR pickup and survives next-team reset', async ({ page, context, browserName }, info) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await expect(page.locator('#settings-remote')).toBeVisible();
  await expect(page.locator('#setting-camera-source')).toHaveValue('local');

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) {
    // Windows Playwright WebKit lacks RTCPeerConnection; verify honest unsupported UI and sender page shell.
    expect(browserName).toBe('webkit');
    await page.locator('#remote-create').click();
    await expect(page.locator('#remote-error')).toContainText('WebRTC');
    await page.locator('#settings-close').click();

    const phone = await context.newPage();
    const phoneErrors = errorsOn(phone);
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto('/camera.html');
    await expect(phone.locator('#sender-badge')).toHaveText('QR 필요');
    await expect(phone.locator('#sender-error')).toContainText('아이패드 운영 설정');
    await phone.close();
    expect(phoneErrors).toEqual([]);
    expect(errors).toEqual([]);
    return;
  }

  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-qr-card')).toBeVisible();
  await expect(page.locator('#remote-badge')).toHaveText('QR 대기 중');
  const senderUrl = await page.locator('#remote-url').inputValue();
  expect(senderUrl).toMatch(/\/camera\.html#room=[a-f0-9]{32}&token=[a-f0-9]{64}$/);
  expect(new URL(senderUrl).search).toBe('');
  expect(senderUrl).not.toContain('automated-test-pin');
  await page.screenshot({ path: info.outputPath('remote-camera-settings.png') });
  // Compact iPad landscape check: settings actions stay reachable without horizontal overflow.
  await page.setViewportSize({ width: 932, height: 600 });
  await expect(page.locator('#remote-qr')).toBeVisible();
  await expect(page.locator('#remote-disconnect')).toBeVisible();
  await page.setViewportSize({ width: 1180, height: 820 });

  const signalPosts = [];
  const captureSignal = req => {
    if (req.method() === 'POST' && /\/api\/camera\/rooms\/[a-f0-9]{32}\/signals$/.test(req.url())) {
      try { signalPosts.push(req.postDataJSON()); } catch { /* ignore */ }
    }
  };
  page.on('request', captureSignal);
  const phone = await context.newPage();
  phone.on('request', captureSignal);
  const phoneErrors = errorsOn(phone);
  await phone.setViewportSize({ width: 390, height: 844 });
  await syntheticPhoneRearCamera(phone);
  await phone.goto(senderUrl);
  // Secret fragment must be scrubbed from the address bar immediately.
  expect(await phone.evaluate(() => location.hash)).toBe('');
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(0);
  await expect(phone.locator('#sender-start')).toBeVisible();

  await phone.locator('#sender-start').click();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 20000 });
  const constraints = await phone.evaluate(() => window.__senderConstraints);
  expect(constraints.audio).toBe(false);
  expect(constraints.video.facingMode).toEqual({ ideal: 'environment' });
  await expect(phone.locator('#sender-diag')).toContainText('신호: 신호 교환 완료');
  const senderDiagText = await phone.locator('#sender-diag').textContent();
  expect(senderDiagText).not.toMatch(/v=0|127\.0\.0\.1|[a-f0-9]{32}/);
  await phone.screenshot({ path: info.outputPath('iphone-sender-streaming.png') });

  await expect(page.locator('#remote-badge')).toHaveText('연결됨', { timeout: 20000 });
  await expect(page.locator('#setting-camera-source')).toHaveValue('remote');
  // Verify bundled initial ICE candidates and generation tags on offer/answer.
  const allPostedMsgs = signalPosts.flatMap(body => body?.messages || []);
  const offerMsg = allPostedMsgs.find(m => m.type === 'offer');
  const answerMsg = allPostedMsgs.find(m => m.type === 'answer');
  expect(offerMsg?.gen).toBe(1);
  expect(answerMsg?.gen).toBe(1);
  expect(offerMsg?.payload?.sdp).toContain('a=candidate:');
  expect(answerMsg?.payload?.sdp).toContain('a=candidate:');
  await page.locator('#settings-close').click();

  // iPad local getUserMedia must never have been invoked while remote iPhone source is selected.
  await design(page, 'strip');
  await page.locator('#message').fill('아이폰 원격 촬영');
  await chooseCamera(page);
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0);
  await expect(page.locator('#camera-source-badge')).toBeVisible();
  await expect(page.locator('#camera-source-badge')).toHaveText('아이폰 카메라');
  await noOverflow(page);

  // Switch live WebGL filter on the remote stream and confirm real pixels arrive.
  await page.locator('#filter-options [data-filter="peach"]').click();
  await expect(page.locator('#camera-filtered')).toHaveAttribute('data-filter', 'peach');

  const photoResp = page.waitForResponse(r => r.url().endsWith('/api/photos') && r.request().method() === 'POST');
  await page.locator('#capture-start').click();
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 55000 });
  const photoData = await (await photoResp).json();

  // Confirm all 4 frames in the composed 600x1800 PNG carry the iPhone synthetic camera's vivid green signature.
  const resultCheck = await page.locator('#result-image').evaluate(async img => {
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { geometry } = await import('/js/compositor.js');
    const g = geometry('strip');
    const samples = g.slots.map(s => Array.from(ctx.getImageData(Math.round(s.x + g.photoWidth * 0.15), Math.round(s.y + g.photoHeight * 0.15), 1, 1).data).slice(0, 3));
    return { size: [c.width, c.height], samples };
  });
  expect(resultCheck.size).toEqual([600, 1800]);
  for (const [r, g, b] of resultCheck.samples) {
    expect(g).toBeGreaterThan(r + 40);
    expect(g).toBeGreaterThan(b + 15);
  }
  if (await canRecord(page)) {
    expect(await page.evaluate(() => window.__recordingAudioTracks)).toEqual([0]);
    const meta = await (await page.request.get(`/api/photos/${photoData.url.split('/').at(-1)}`)).json();
    expect(meta.videoStatus).toBe('ready');
  }

  // Next-team reset must preserve the remote WebRTC connection (entering low-power standby) without requiring a new QR or re-calling getUserMedia.
  await page.locator('#next-team').click();
  await expect(page.locator('#welcome-screen')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(1);
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0);

  // Team 2 immediately upgrades back to live remote camera preview without re-pairing or re-acquiring getUserMedia.
  await design(page, 'grid');
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 10000 });
  await chooseCamera(page);
  await expect(page.locator('#camera-source-badge')).toBeVisible();
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(1);
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0);

  await phone.close();
  expect(phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});

test('remote source switching, mid-capture disconnect abort without silent fallback, reconnect and explicit disconnect work cleanly', async ({ page, context }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) return;

  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-qr-card')).toBeVisible();
  const senderUrl = await page.locator('#remote-url').inputValue();

  const phone = await context.newPage();
  const phoneErrors = errorsOn(phone);
  await phone.setViewportSize({ width: 390, height: 844 });
  await syntheticPhoneRearCamera(phone);
  await phone.goto(senderUrl);
  await phone.locator('#sender-start').click();
  await expect(page.locator('#remote-badge')).toHaveText('연결됨', { timeout: 20000 });

  // Explicit source switching to iPad local camera and back to remote iPhone.
  await page.locator('#setting-camera-source').selectOption('local');
  await page.locator('#settings-close').click();
  await design(page, 'strip');
  await chooseCamera(page);
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(1);
  await expect(page.locator('#camera-source-badge')).toBeHidden();

  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('remote');
  await page.locator('#settings-close').click();
  await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#camera-source-badge')).toBeVisible();

  // Mid-capture disconnect: stopping iPhone must immediately abort capture without silently falling back to iPad camera.
  await page.locator('#capture-start').click();
  await expect(page.locator('#countdown')).toHaveText('5', { timeout: 10000 });
  await phone.locator('#sender-stop').click();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중지됨');
  await expect(page.locator('#camera-error')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('body')).toHaveAttribute('data-capture-state', 'error');
  await expect(page.locator('#capture-abort')).toBeHidden();
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(1);

  // Reconnect from iPhone in the same session and verify iPad recovers cleanly.
  await phone.locator('#sender-retry').click();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 20000 });
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 20000 });
  await expect(page.locator('#camera-source-badge')).toBeVisible();

  // Verify WebRTC DataChannel handshake stops idle HTTP signaling polling on both peers.
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await expect(page.locator('#remote-detail')).toContainText('제어 채널 직접 연결(대기 폴링 중지)', { timeout: 10000 });
  await page.locator('#settings-close').click();
  // Allow any in-flight poll before pause to settle, then verify ZERO signaling GETs over 4s idle.
  await page.waitForTimeout(800);
  let idleSignalPolls = 0;
  const countPoll = req => {
    if (req.method() === 'GET' && /\/api\/camera\/rooms\/[a-f0-9]+\/signals/.test(req.url())) idleSignalPolls += 1;
  };
  page.on('request', countPoll);
  phone.on('request', countPoll);
  await page.waitForTimeout(4200);
  page.off('request', countPoll);
  phone.off('request', countPoll);
  expect(idleSignalPolls).toBe(0);

  // Frozen/stalled frames mid-capture (peer stays open but stops sending video frames) must abort instead of taking duplicate stills.
  await page.locator('#capture-start').click();
  await expect(page.locator('#countdown')).toHaveText('5', { timeout: 10000 });
  await phone.evaluate(async () => {
    const sender = window.__senderPC?.getSenders?.().find(s => s.track?.kind === 'video');
    if (sender) await sender.replaceTrack(null);
  });
  await expect(page.locator('#camera-error')).toContainText(/멈췄|멈춰/, { timeout: 12000 });
  await expect(page.locator('body')).toHaveAttribute('data-capture-state', 'error');
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(1);

  // Explicit operator disconnect closes room, notifies iPhone, stops sender tracks and restores iPad default camera.
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-disconnect').click();
  await expect(page.locator('#remote-badge')).toHaveText('연결 안 됨');
  await expect(page.locator('#setting-camera-source')).toHaveValue('local');
  await expect(phone.locator('#sender-badge')).toHaveText('연결 종료됨', { timeout: 15000 });
  expect(await phone.evaluate(() => window.__senderStoppedTracks)).toBeGreaterThanOrEqual(2);

  await page.locator('#settings-close').click();
  await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#camera-source-badge')).toBeHidden();

  await phone.close();
  expect(phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});

test('blocked ICE separates source metadata from received video, bounds timeouts without infinite reconnect, and surfaces signaling auth failures', async ({ page, context }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) return;

  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-qr-card')).toBeVisible();
  const senderUrl = await page.locator('#remote-url').inputValue();

  // Simulate an isolated network where signaling works but ICE candidates cannot connect.
  const stripIceRoute = async route => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = req.postDataJSON();
    if (body?.messages) {
      body.messages = body.messages
        .filter(m => m.type !== 'ice')
        .map(m => {
          if (m.type === 'offer' || m.type === 'answer') {
            return { ...m, payload: { ...m.payload, sdp: m.payload.sdp.split(/\r?\n/).filter(line => !line.startsWith('a=candidate:')).join('\r\n') } };
          }
          if (m.type === 'status') {
            return { ...m, payload: { ...m.payload, width: 1080, height: 1920, fps: 30 } };
          }
          return m;
        });
      if (!body.messages.length) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ accepted: 0, seq: 0 }) });
      return route.continue({ postData: JSON.stringify(body) });
    }
    return route.continue();
  };
  await page.route('**/api/camera/rooms/*/signals', stripIceRoute);

  const phone = await context.newPage();
  const phoneErrors = errorsOn(phone);
  await phone.setViewportSize({ width: 390, height: 844 });
  await syntheticPhoneRearCamera(phone);
  await phone.route('**/api/camera/rooms/*/signals', stripIceRoute);
  await phone.goto(senderUrl);
  await phone.locator('#sender-start').click();

  // Wait for signaling exchange while ICE stays unable to connect.
  await expect(page.locator('#remote-detail')).toContainText('아이폰 카메라 1080×1920 · 30fps (영상 수신 대기 중)', { timeout: 10000 });
  await expect(page.locator('#remote-detail')).toContainText('신호: 신호 교환 완료', { timeout: 10000 });
  const detailWhileConnecting = await page.locator('#remote-detail').textContent();
  expect(detailWhileConnecting).not.toContain('수신 해상도');
  expect(detailWhileConnecting).not.toContain('실제 수신');
  expect(detailWhileConnecting).not.toMatch(/v=0|127\.0\.0\.1|[a-f0-9]{32}/);

  await expect(phone.locator('#sender-diag')).toContainText('신호: 신호 교환 완료', { timeout: 10000 });

  // Bounded initial connection timeout must exit connecting cleanly on both sides (no infinite spinner).
  await expect(page.locator('#remote-badge')).toHaveText('연결 끊김', { timeout: 22000 });
  await expect(page.locator('#remote-status')).toContainText('영상(ICE) 연결');
  await expect(phone.locator('#sender-badge')).toHaveText(/연결 시간 초과|연결 실패/, { timeout: 22000 });
  await expect(phone.locator('#sender-retry')).toBeVisible();

  // Clicking reconnect on iPad while ICE remains blocked must time out back to disconnected, never stuck in reconnecting.
  await page.locator('#remote-reconnect').click();
  await expect(page.locator('#remote-badge')).toHaveText('재연결 중');
  await expect(page.locator('#remote-badge')).toHaveText('연결 끊김', { timeout: 16000 });
  await expect(page.locator('#remote-reconnect')).toBeEnabled();

  await phone.close();
  await page.unroute('**/api/camera/rooms/*/signals', stripIceRoute);

  // Signaling 401 auth expiry must surface cleanly rather than silently swallowing errors.
  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-badge')).toHaveText('QR 대기 중');
  await page.route('**/api/camera/rooms/*/signals*', route => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'auth expired' }) }));
  await expect(page.locator('#remote-badge')).toHaveText('세션 만료', { timeout: 10000 });
  await expect(page.locator('#remote-status')).toContainText('운영 PIN');

  // Room-creation 503 Supabase setup diagnostic error must display operator guidance + safe reference code without leaking internals.
  await page.route('**/api/camera/rooms', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({
      error: 'Supabase 초기 설정(테이블 또는 비공개 버킷)이 완료되지 않았어요. supabase/migrations/001_photobooth.sql을 SQL Editor에서 실행해 주세요.',
      code: 'SUPABASE_SETUP_REQUIRED'
    })
  }));
  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-error')).toBeVisible();
  await expect(page.locator('#remote-error')).toContainText('001_photobooth.sql');
  await expect(page.locator('#remote-error')).toContainText('[SUPABASE_SETUP_REQUIRED]');
  await page.unroute('**/api/camera/rooms');

  expect(phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});

test('direct-upload.js performs signed PUT with progress, x-upsert, and structured error reporting', async ({ page }) => {
  const errors = errorsOn(page);
  await pair(page);

  const putRequests = [];
  await page.route('**/api/photos/prepare', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ pathname: 'photos/mock.png', uploadUrl: new URL('/mock-signed-put/photos/mock.png?token=ok', page.url()).toString(), existing: null })
  }));
  await page.route('**/mock-signed-put/**', route => {
    putRequests.push({
      method: route.request().method(),
      contentType: route.request().headers()['content-type'],
      upsert: route.request().headers()['x-upsert'],
      size: route.request().postDataBuffer()?.length || 0
    });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ Key: 'photobooth/photos/mock.png' }) });
  });
  await page.route('**/api/photos/complete', route => route.fulfill({
    status: 201,
    contentType: 'application/json',
    body: JSON.stringify({ url: `${new URL(page.url()).origin}/p/${'a'.repeat(64)}`, qr: 'data:image/png;base64,iVBORw0KGgo=', expiresAt: Date.now() + 86400000, videoStatus: 'none' })
  }));

  const result = await page.evaluate(async () => {
    const { uploadPhoto } = await import('/js/direct-upload.js');
    const progress = [];
    const blob = new Blob([new Uint8Array(256)], { type: 'image/png' });
    const res = await uploadPhoto(blob, 'direct-upload-browser-0001', new AbortController().signal, false, f => progress.push(f));
    return { res, progress };
  });

  expect(result.res.url).toContain(`/p/${'a'.repeat(64)}`);
  expect(result.progress.at(-1)).toBe(1);
  expect(putRequests).toEqual([{ method: 'PUT', contentType: 'image/png', upsert: 'true', size: 256 }]);
  expect(errors).toEqual([]);
});
