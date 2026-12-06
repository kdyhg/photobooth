import { expect } from '@playwright/test';
import { test, storageTest, syntheticCamera, pair, openSettings, design, chooseCamera, noOverflow, errorsOn } from './helpers.js';

async function syntheticPhoneRearCameraWithHooks(page, { legacyNoCaps = false } = {}) {
  await page.addInitScript(({ legacyNoCaps }) => {
    window.__senderCameraCalls = 0;
    window.__senderStoppedTracks = 0;
    window.__senderDenyCamera = false;
    window.__senderFailPlay = false;
    window.__senderFailLowParams = false;
    window.__senderFailLiveParams = false;
    window.__senderFailReplaceOnce = false;
    window.__senderDcMessages = [];
    window.__senderLastTrack = null;
    window.__senderPCs = [];

    const mediaDevices = navigator.mediaDevices || {};
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
    Object.defineProperty(mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async constraints => {
        window.__senderCameraCalls++;
        window.__senderConstraints = constraints;
        if (window.__senderDenyCamera) {
          throw new DOMException('Camera permission denied in test', 'NotAllowedError');
        }
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        function paint() {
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
        window.__senderLastTrack = track;
        return stream;
      }
    });

    const nativePlay = HTMLVideoElement.prototype.play;
    HTMLVideoElement.prototype.play = function (...args) {
      if (window.__senderFailPlay && this.id === 'sender-preview') {
        return Promise.reject(new DOMException('Autoplay blocked in test', 'NotAllowedError'));
      }
      return nativePlay.apply(this, args);
    };

    if (typeof window.RTCRtpSender === 'function') {
      const nativeSetParams = window.RTCRtpSender.prototype.setParameters;
      window.RTCRtpSender.prototype.setParameters = function (params, ...rest) {
        const enc = params?.encodings?.[0];
        const isLow = enc && ((enc.maxFramerate && enc.maxFramerate <= 10) || (enc.scaleResolutionDownBy && enc.scaleResolutionDownBy > 1.2) || (enc.maxBitrate && enc.maxBitrate < 1000000));
        if (isLow && window.__senderFailLowParams) {
          return Promise.reject(new DOMException('Simulated low setParameters rejection', 'OperationError'));
        }
        if (!isLow && window.__senderFailLiveParams) {
          return Promise.reject(new DOMException('Simulated live setParameters rejection', 'OperationError'));
        }
        return nativeSetParams.call(this, params, ...rest);
      };

      const nativeReplace = window.RTCRtpSender.prototype.replaceTrack;
      window.RTCRtpSender.prototype.replaceTrack = function (track, ...rest) {
        if (track && window.__senderFailReplaceOnce) {
          window.__senderFailReplaceOnce = false;
          return Promise.reject(new DOMException('Simulated renegotiation required', 'InvalidModificationError'));
        }
        return nativeReplace.call(this, track, ...rest);
      };
    }

    const NativePC = window.RTCPeerConnection;
    if (NativePC) {
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) {
          super(...args);
          window.__senderPC = this;
          window.__senderPCs.push(this);
        }
        createDataChannel(label, opts) {
          const dc = super.createDataChannel(label, opts);
          const origSend = dc.send.bind(dc);
          dc.send = data => {
            if (legacyNoCaps && typeof data === 'string') {
              try {
                const parsed = JSON.parse(data);
                if (parsed.type === 'dc-ready') {
                  return origSend(JSON.stringify({ type: 'dc-ready', gen: parsed.gen }));
                }
              } catch { /* ignore */ }
            }
            return origSend(data);
          };
          dc.addEventListener('message', ev => {
            if (typeof ev.data === 'string') {
              try { window.__senderDcMessages.push({ at: Date.now(), msg: JSON.parse(ev.data) }); } catch { /* ignore */ }
            }
          });
          window.__senderDC = dc;
          return dc;
        }
      };
    }
  }, { legacyNoCaps });
}

async function instrumentHostPC(page) {
  await page.addInitScript(() => {
    const NativePC = window.RTCPeerConnection;
    if (!NativePC) return;
    window.__hostPCs = [];
    window.RTCPeerConnection = class extends NativePC {
      constructor(...args) {
        super(...args);
        window.__hostPC = this;
        window.__hostPCs.push(this);
      }
    };
  });
}

async function connectPhoneToHost(page, context, { legacyNoCaps = false } = {}) {
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-create').click();
  await expect(page.locator('#remote-qr-card')).toBeVisible();
  const senderUrl = await page.locator('#remote-url').inputValue();

  const phone = await context.newPage();
  const phoneErrors = errorsOn(phone);
  await phone.setViewportSize({ width: 390, height: 844 });
  await syntheticPhoneRearCameraWithHooks(phone, { legacyNoCaps });
  await phone.goto(senderUrl);
  await phone.locator('#sender-start').click();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 20000 });
  await expect(page.locator('#remote-badge')).toHaveText('연결됨', { timeout: 20000 });
  return { phone, phoneErrors, senderUrl };
}

test('B1 encoding profile + black OLED preview standby keep RTP flowing, design Step 3 pre-warms, high gate verifies fresh frames, and capture never throttles', async ({ page, context, browserName }) => {
  test.setTimeout(150000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await instrumentHostPC(page);
  await pair(page);

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) {
    // Windows Playwright WebKit lacks RTCPeerConnection: verify settings UI & sender shell cleanly.
    expect(browserName).toBe('webkit');
    await openSettings(page);
    await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
    await expect(page.locator('#setting-remote-idle-off')).toHaveValue('true');
    await page.locator('#setting-remote-idle-off').selectOption('false');
    await page.getByRole('button', { name: '설정 저장', exact: true }).click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    await openSettings(page);
    await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
    await expect(page.locator('#setting-remote-idle-off')).toHaveValue('false');
    await page.locator('#settings-close').click();
    expect(errors).toEqual([]);
    return;
  }

  const { phone, phoneErrors } = await connectPhoneToHost(page, context);

  // Capture refreshed evidence for remote settings (with new auto-off option) and live sender.
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/remote-camera-settings.png' });
    await phone.screenshot({ path: 'docs/evidence/iphone-sender-streaming.png' });
  }

  // Closing settings returns to welcome -> iPhone enters standbyLow (black OLED standby + paused preview + low sender params).
  await page.locator('#settings-close').click();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await expect(phone.locator('body')).toHaveAttribute('data-power-mode', 'standbyLow');
  await expect(phone.locator('#sender-standby-veil')).toBeVisible();
  await expect(phone.locator('#sender-standby-detail')).toContainText('카메라 센서는 켜져 있으며');

  const lowCheck = await phone.evaluate(() => {
    const preview = document.querySelector('#sender-preview');
    const sender = window.__senderPC?.getSenders?.().find(s => s.track?.kind === 'video');
    const enc = sender?.getParameters?.()?.encodings?.[0] || {};
    return {
      previewPaused: preview.paused,
      trackState: sender?.track?.readyState,
      maxFramerate: enc.maxFramerate,
      maxBitrate: enc.maxBitrate,
      scaleResolutionDownBy: enc.scaleResolutionDownBy,
      active: enc.active
    };
  });
  expect(lowCheck.previewPaused).toBe(true);
  expect(lowCheck.trackState).toBe('live');
  expect(lowCheck.active).not.toBe(false);
  expect(lowCheck.maxFramerate).toBeGreaterThan(0);
  expect(lowCheck.maxFramerate).toBeLessThanOrEqual(5);
  expect(lowCheck.maxBitrate).toBeGreaterThan(0);
  expect(lowCheck.maxBitrate).toBeLessThanOrEqual(500000);
  expect(lowCheck.scaleResolutionDownBy).toBeGreaterThanOrEqual(2);

  if (browserName === 'chromium') {
    await phone.screenshot({ path: 'docs/evidence/iphone-sender-standby-low.png' });
  }

  // Verify RTP frames keep flowing during standbyLow (>0 frame progression) and watchdog never falsely disconnects!
  const statsStart = await page.evaluate(async () => {
    const stats = await window.__hostPC.getStats();
    let r = null;
    stats.forEach(s => { if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) r = s; });
    return { frames: r?.framesReceived || 0, width: r?.frameWidth || 0 };
  });
  await page.waitForTimeout(2200);
  const statsAfterLow = await page.evaluate(async () => {
    const stats = await window.__hostPC.getStats();
    let r = null;
    stats.forEach(s => { if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) r = s; });
    return { frames: r?.framesReceived || 0, width: r?.frameWidth || 0, mode: document.body.dataset.remotePowerMode };
  });
  expect(statsAfterLow.frames).toBeGreaterThan(statsStart.frames);
  expect(statsAfterLow.mode).toBe('standbyLow');
  expect(statsAfterLow.width).toBeLessThan(1000); // Scaled down in standbyLow!

  // Enter design Step 1 & Step 2 -> stays in standbyLow.
  await page.locator('#welcome-screen').click({ position: { x: 30, y: 30 } });
  await expect(page.locator('[data-design-step="1"]')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기');
  await page.locator('#shape-next').click();
  await expect(page.locator('[data-design-step="2"]')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기');

  // Also verify local preview play() rejection on live does NOT break WebRTC streaming!
  await phone.evaluate(() => { window.__senderFailPlay = true; });

  // Entering design Step 3 pre-warms back to full live quality BEFORE clicking #design-next!
  await page.locator('#frame-next').click();
  await expect(page.locator('[data-design-step="3"]')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 10000 });
  await expect(phone.locator('#sender-standby-veil')).toBeHidden();
  await expect(phone.locator('#sender-preview-play')).toBeVisible();
  await phone.evaluate(() => { window.__senderFailPlay = false; });
  await phone.locator('#sender-preview-play').click();
  await expect(phone.locator('#sender-preview-play')).toBeHidden();

  const liveParams = await phone.evaluate(() => {
    const sender = window.__senderPC?.getSenders?.().find(s => s.track?.kind === 'video');
    const enc = sender?.getParameters?.()?.encodings?.[0] || {};
    return { maxFramerate: enc.maxFramerate, maxBitrate: enc.maxBitrate, scale: enc.scaleResolutionDownBy, paused: document.querySelector('#sender-preview').paused };
  });
  expect(liveParams.maxFramerate).toBe(30);
  expect(liveParams.maxBitrate).toBe(4500000);
  expect(liveParams.scale).toBe(1);
  expect(liveParams.paused).toBe(false);

  // Enter cameraReady -> high-quality gate confirms full resolution before revealing #capture-start!
  await chooseCamera(page);
  await noOverflow(page);
  const inboundLive = await page.evaluate(async () => {
    const stats = await window.__hostPC.getStats();
    let r = null;
    stats.forEach(s => { if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) r = s; });
    const v = document.querySelector('#camera-video');
    return { statsW: r?.frameWidth || 0, statsH: r?.frameHeight || 0, videoW: v.videoWidth, videoH: v.videoHeight };
  });
  expect(inboundLive.videoW).toBeGreaterThanOrEqual(1000);
  expect(inboundLive.videoH).toBeGreaterThanOrEqual(560);

  // Clear DC log before starting capture and assert ZERO power-down commands during intro/countdown/freeze!
  await phone.evaluate(() => { window.__senderDcMessages = []; });
  await page.locator('#capture-start').click();
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 55000 });

  const capturePowerMsgs = await phone.evaluate(() =>
    window.__senderDcMessages.filter(e => e.msg?.type === 'power-set').map(e => ({ mode: e.msg.mode, reason: e.msg.reason }))
  );
  // Only after capture ends (processing/result) should standbyLow be sent!
  expect(capturePowerMsgs.some(m => m.reason === 'capturing' && m.mode !== 'live')).toBe(false);
  expect(capturePowerMsgs.some(m => m.mode === 'suspended')).toBe(false);
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });

  // Verify VIDEO_TIMING invariant untouched and zero local camera calls!
  const timing = await page.evaluate(async () => (await import('/js/timelapse.js')).VIDEO_TIMING);
  expect(timing).toEqual({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 });
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0);
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(1);

  await phone.close();
  expect(phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});

test('welcome 120s auto sensor-off stops track cleanly, next touch auto-resumes, NotAllowedError blocks capture with explicit restart, and replaceTrack error renegotiates', async ({ page, context, browserName }) => {
  test.setTimeout(150000);
  const errors = errorsOn(page);
  await page.clock.install();
  await syntheticCamera(page);
  await instrumentHostPC(page);
  await pair(page);

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) return;

  const { phone, phoneErrors } = await connectPhoneToHost(page, context);
  await page.locator('#settings-close').click();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await expect(page.locator('body')).toHaveAttribute('data-welcome-remote-idle-expires-at', /^\d+$/);

  // Pause clock deterministically to check exact 119s boundary, Settings modal pause, and 120s sensor-off trigger.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const remBefore119 = await page.locator('body').evaluate(el => Number(el.dataset.welcomeRemoteIdleExpiresAt) - Date.now());
  await page.clock.fastForward(Math.max(0, remBefore119 - 1000));
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기');
  expect(await phone.evaluate(() => window.__senderStoppedTracks)).toBe(0);
  expect(await phone.evaluate(() => window.__senderLastTrack?.readyState)).toBe('live');

  // Opening Settings modal pauses 120s auto-off (even after 3 minutes in Settings, sensor stays live!).
  await openSettings(page);
  await page.clock.fastForward(180000);
  await expect(page.locator('#settings-dialog')).toBeVisible();
  expect(await phone.evaluate(() => window.__senderStoppedTracks)).toBe(0);
  await page.locator('#settings-close').click();
  await expect(page.locator('body')).toHaveAttribute('data-welcome-remote-idle-expires-at', /^\d+$/);

  // At 120s on welcome: host sends suspended -> iPhone calls replaceTrack(null) + track.stop() while peer/DC stay alive!
  await page.clock.fastForward(120500);
  await page.clock.resume();
  await expect(phone.locator('#sender-badge')).toHaveText('카메라 꺼짐', { timeout: 10000 });
  await expect(phone.locator('body')).toHaveAttribute('data-power-mode', 'suspended');
  await expect(phone.locator('#sender-standby-title')).toHaveText('카메라 자동 꺼짐 (절전)');
  expect(await phone.evaluate(() => window.__senderStoppedTracks)).toBe(1);
  expect(await phone.evaluate(() => window.__senderLastTrack?.readyState)).toBe('ended');
  expect(await phone.evaluate(() => document.querySelector('#sender-preview').srcObject)).toBe(null);

  if (browserName === 'chromium') {
    await phone.screenshot({ path: 'docs/evidence/iphone-sender-suspended.png' });
  }

  // Watchdog MUST NOT falsely disconnect over real 5 seconds of intentional suspended mode, and preflight diagnoses honestly!
  await page.waitForTimeout(5200);
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await expect(page.locator('#remote-badge')).toHaveText('연결됨');
  await expect(page.locator('#remote-detail')).toContainText('카메라 자동 꺼짐');
  await page.getByRole('tab', { name: '운영 현황', exact: true }).click();
  await page.locator('#ops-preflight-run').click();
  await expect(page.locator('[data-preflight-id="camera"]')).toHaveAttribute('data-status', 'warn', { timeout: 10000 });
  await expect(page.locator('[data-preflight-id="camera"]')).toContainText('카메라 꺼짐');
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/ops-preflight-suspended.png' });
  }
  await page.locator('#settings-close').click();

  // Case A: Next participant's first touch on welcome -> design automatically acquires a new camera stream and prepares!
  await design(page, 'strip');
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 12000 });
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(2);
  expect(await phone.evaluate(() => window.__senderLastTrack?.readyState)).toBe('live');
  await chooseCamera(page);
  await expect(page.locator('#camera-source-badge')).toBeVisible();

  // Case B: Auto-resume denied (NotAllowedError) -> blocks capture, shows explicit #sender-resume, recovers in SAME session on button tap!
  await page.clock.fastForward(121000);
  await expect(page.locator('#welcome-screen')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await page.clock.fastForward(120500);
  await expect(phone.locator('#sender-badge')).toHaveText('카메라 꺼짐', { timeout: 10000 });
  expect(await phone.evaluate(() => window.__senderStoppedTracks)).toBe(2);

  await phone.evaluate(() => { window.__senderDenyCamera = true; });
  await design(page, 'grid');
  await page.locator('#design-next').click();
  // Capture MUST be blocked (no low-res/black silent capture) and iPhone shows explicit restart button!
  await expect(page.locator('#camera-error')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#capture-start')).toBeHidden();
  await expect(phone.locator('#sender-resume')).toBeVisible({ timeout: 10000 });
  const callsWhenDenied = await phone.evaluate(() => window.__senderCameraCalls);
  await page.waitForTimeout(800);
  expect(await phone.evaluate(() => window.__senderCameraCalls)).toBe(callsWhenDenied); // No infinite getUserMedia retry loop!

  if (browserName === 'chromium') {
    await phone.screenshot({ path: 'docs/evidence/iphone-sender-resume-fallback.png' });
  }

  // Operator taps explicit restart button on iPhone (user gesture) -> recovers in SAME session without new QR!
  await phone.evaluate(() => { window.__senderDenyCamera = false; });
  await phone.locator('#sender-resume').click();
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 12000 });
  await expect(phone.locator('#sender-resume')).toBeHidden();
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 15000 });

  // Case C: replaceTrack throws InvalidModificationError -> bounded single renegotiation recovers cleanly!
  await page.clock.fastForward(121000);
  await expect(page.locator('#welcome-screen')).toBeVisible();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await page.clock.fastForward(120500);
  await expect(phone.locator('#sender-badge')).toHaveText('카메라 꺼짐', { timeout: 10000 });

  await phone.evaluate(() => { window.__senderFailReplaceOnce = true; });
  await design(page, 'strip');
  await chooseCamera(page);
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 15000 });
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 10000 });

  await phone.close();
  expect(phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});

storageTest('power protocol fallbacks: setParameters rejection, legacy sender compat, remoteIdleAutoOff persistence, source switch, and 4h expiresAt stops tracks without extending TTL', async ({ page, context }) => {
  test.setTimeout(150000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await instrumentHostPC(page);
  await pair(page);

  const supportsWebRTC = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
  if (!supportsWebRTC) return;

  // 1) Disable auto-off setting and verify it persists in IndexedDB across reload.
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-remote-idle-off').selectOption('false');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();
  await page.reload();
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state', 'initializing');
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await expect(page.locator('#setting-remote-idle-off')).toHaveValue('false');
  await page.locator('#settings-close').click();

  // 2) Connect normal sender, verify setParameters low rejection falls back to preview-only cleanly.
  const { phone, phoneErrors } = await connectPhoneToHost(page, context);
  await phone.evaluate(() => { window.__senderFailLowParams = true; });
  await page.locator('#settings-close').click();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  // Auto-off is disabled so welcomeRemoteIdleExpiresAt MUST NOT be scheduled!
  expect(await page.locator('body').getAttribute('data-welcome-remote-idle-expires-at')).toBeNull();
  // Switching back to live after preview-only fallback works cleanly!
  await design(page, 'strip');
  await chooseCamera(page);
  await expect(phone.locator('#sender-badge')).toHaveText('송출 중', { timeout: 10000 });

  // Stale epoch / old seq power-ack MUST be ignored by host!
  await phone.evaluate(() => {
    window.__senderDC?.send(JSON.stringify({ type: 'power-ack', epoch: 999, seq: 999, appliedState: 'suspended', ok: true }));
    window.__senderDC?.send(JSON.stringify({ type: 'power-ack', epoch: 1, seq: 0, appliedState: 'suspended', ok: true }));
  });
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => document.body.dataset.remotePowerMode)).toBe('live');

  // 3) Switching iPad to local source puts iPhone in standbyLow without stopping iPad local tracks!
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('local');
  await page.locator('#settings-close').click();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 10000 });
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(1);
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);

  // 4) Switch back to remote, let low params succeed, then inject live setParameters rejection -> MUST block capture (never silently shoot low-res!).
  await phone.evaluate(() => { window.__senderFailLowParams = false; });
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('remote');
  await page.locator('#settings-close').click();
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 12000 });
  // Go back to welcome (low succeeds with real setParameters), then fail live setParameters!
  await page.evaluate(() => document.querySelector('#capture-abort')?.click());
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('local');
  await page.locator('#settings-close').click();
  await expect(phone.locator('#sender-badge')).toHaveText('저전력 대기', { timeout: 10000 });
  await phone.evaluate(() => { window.__senderFailLiveParams = true; });
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#setting-camera-source').selectOption('remote');
  await page.locator('#settings-close').click();
  await expect(page.locator('#camera-error')).toBeVisible({ timeout: 12000 });
  await expect(page.locator('#capture-start')).toBeHidden();
  await phone.evaluate(() => { window.__senderFailLiveParams = false; });

  // Disconnect and test legacy sender (without capabilities.powerControl).
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-disconnect').click();
  await expect(phone.locator('#sender-badge')).toHaveText('연결 종료됨', { timeout: 15000 });
  await phone.close();

  const legacy = await connectPhoneToHost(page, context, { legacyNoCaps: true });
  await page.locator('#settings-close').click();
  // Legacy sender stays streaming cleanly (no power-set sent!).
  await page.waitForTimeout(800);
  await expect(legacy.phone.locator('#sender-badge')).toHaveText('송출 중');
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 12000 });
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await page.locator('#remote-disconnect').click();
  await expect(legacy.phone.locator('#sender-badge')).toHaveText('연결 종료됨', { timeout: 15000 });
  await legacy.phone.close();

  // 5) Real 4h expiresAt boundary: even while DC is connected (HTTP polling paused), reaching expiresAt expires BOTH sides and stops sender tracks without extending TTL!
  let shortExpiresAt = 0;
  await page.route('**/api/camera/rooms', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const resp = await route.fetch();
    const json = await resp.json();
    shortExpiresAt = Date.now() + 5500;
    json.expiresAt = shortExpiresAt;
    await route.fulfill({ response: resp, json });
  });
  const expConn = await connectPhoneToHost(page, context);
  await expConn.phone.route('**/api/camera/rooms/*/join', route => route.continue());
  await page.locator('#settings-close').click();
  // Wait for expiresAt to elapse while DC is open and HTTP polling is paused!
  await expect(expConn.phone.locator('#sender-badge')).toHaveText('세션 만료됨', { timeout: 15000 });
  expect(await expConn.phone.evaluate(() => window.__senderStoppedTracks)).toBeGreaterThanOrEqual(1);
  await openSettings(page);
  await page.getByRole('tab', { name: '아이폰 카메라', exact: true }).click();
  await expect(page.locator('#remote-badge')).toHaveText('세션 만료', { timeout: 10000 });
  await page.locator('#settings-close').click();
  await page.unroute('**/api/camera/rooms');
  await expConn.phone.close();

  expect(phoneErrors).toEqual([]);
  expect(legacy.phoneErrors).toEqual([]);
  expect(expConn.phoneErrors).toEqual([]);
  expect(errors).toEqual([]);
});
