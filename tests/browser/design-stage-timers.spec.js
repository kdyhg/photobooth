import { expect } from '@playwright/test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, storageTest, syntheticCamera, pair, openSettings, welcome, noOverflow, errorsOn } from './helpers.js';

async function assertTopRightTimerNoOverlap(page, ratioSelector = null) {
  const hud = page.locator('#step-timer-hud');
  await expect(hud).toBeVisible();
  const hudBox = await hud.boundingBox();
  const stepperBox = await page.locator('.stepper').boundingBox();
  const settingsBox = await page.locator('#settings-open').boundingBox();
  expect(hudBox).toBeTruthy();
  expect(stepperBox).toBeTruthy();
  expect(settingsBox).toBeTruthy();
  // Top-right HUD sits cleanly between stepper (center) and invisible 5-tap settings hotspot (far right).
  expect(hudBox.x).toBeGreaterThanOrEqual(stepperBox.x + stepperBox.width + 6);
  expect(hudBox.x + hudBox.width).toBeLessThanOrEqual(settingsBox.x - 4);
  if (ratioSelector) {
    const ratioBox = await page.locator(ratioSelector).boundingBox();
    if (ratioBox) {
      expect(hudBox.y + hudBox.height).toBeLessThanOrEqual(ratioBox.y + 2);
    }
  }
}

test('3D inertia flight swings left with visible edge, overshoots, settles flat, updates across all 5 layouts, and removes participant back buttons', async ({ page, browser, browserName, baseURL }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);

  // Welcome screen: top-right timer HUD must be hidden and participant back/retake buttons absent from DOM.
  await expect(page.locator('#step-timer-hud')).toBeHidden();
  await expect(page.locator('#frame-back, #message-back, #camera-back, #selection-retake')).toHaveCount(0);
  await expect(page.locator('#camera-retry')).toHaveText('카메라 다시 연결');

  await welcome(page);
  await expect(page.locator('#design-home')).toBeVisible();
  await expect(page.locator('#step-timer-hud .step-timer-value')).toHaveText(/^(29|30)$/);
  await expect(page.locator('.step-timer-track, .step-timer-bar')).toHaveCount(0);
  const hudFontSize = await page.locator('#step-timer-hud .step-timer-value').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  expect(hudFontSize).toBeGreaterThanOrEqual(30);
  expect(await page.locator('#step-timer-hud .step-timer-value').evaluate(el => getComputedStyle(el).color)).toBe('rgb(255, 255, 255)');
  await assertTopRightTimerNoOverlap(page);
  await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state', /paused|unavailable/);
  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/step1-shape.png' });
  }

  const webglActive = await page.locator('body').getAttribute('data-print-stage-webgl') === 'true';
  if (browserName === 'chromium') expect(webglActive).toBe(true);

  const themes = ['스카이 블루', '핑크 메모리', '그린 데이', '크림 버터', '클래식 블랙'];
  const overlays = ['comic', 'film', 'doodle', 'festive', 'comic'];

  for (const [idx, layout] of ['strip', 'grid', 'zigzag', 'poster', 'postcard'].entries()) {
    if (idx > 0) {
      await page.goto('/');
      await welcome(page);
    }
    await page.locator(`[data-layout="${layout}"]`).click();
    await page.locator('#shape-next').click();

    // Capture live mid-flight screenshot on grid immediately at peak left-turn inertia (before waiting for settle)!
    if (browserName === 'chromium' && layout === 'grid' && webglActive) {
      await expect.poll(async () => Number(await page.locator('#design-3d-stage').getAttribute('data-pose-roty-deg') || '0'), { timeout: 2500, intervals: [15] }).toBeLessThanOrEqual(-16);
      await page.screenshot({ path: 'docs/evidence/step2-flight-mid.png' });
    }

    await expect(page.locator('[data-design-step="2"] h1')).toHaveText('색상과 프레임을 정해주세요.');
    await expect(page.locator('#design-preview')).toBeInViewport({ ratio: 1 });

    if (webglActive) {
      await expect(page.locator('#design-3d-stage canvas')).toHaveCount(1);
      expect(Number(await page.locator('#design-3d-stage').getAttribute('data-pixel-ratio'))).toBeLessThanOrEqual(2);
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-stage-mode', 'frame', { timeout: 4000 });
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-render-state', /settled|static/);

      // Mathematical proof of travel inertia: left swing <= -18 deg, landing overshoot >= +2.5 deg, final flat ~0 deg.
      const telemetry = await page.locator('#design-3d-stage').evaluate(el => ({
        peak: Number(el.dataset.peakRotyDeg),
        overshoot: Number(el.dataset.overshootRotyDeg),
        finalRotY: Number(el.dataset.poseRotyDeg),
        finalRotZ: Number(el.dataset.poseRotzDeg)
      }));
      expect(telemetry.peak).toBeLessThanOrEqual(-18);
      expect(telemetry.overshoot).toBeGreaterThanOrEqual(2.5);
      expect(Math.abs(telemetry.finalRotY)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(telemetry.finalRotZ)).toBeLessThanOrEqual(0.5);

      // RAF must stop immediately after settling.
      const framesAfterSettle = await page.locator('#design-3d-stage').getAttribute('data-frames');
      await page.waitForTimeout(160);
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-frames', framesAfterSettle);
    }

    // Verify top-right HUD never overlaps stepper, hotspot, or preview ratio badge across landscape sizes.
    if (layout === 'grid') {
      for (const size of [{ width: 932, height: 600 }, { width: 1024, height: 768 }, { width: 1180, height: 820 }, { width: 1366, height: 1024 }]) {
        await page.setViewportSize(size);
        await noOverflow(page);
        await assertTopRightTimerNoOverlap(page, '#preview-ratio');
      }
      await page.setViewportSize({ width: 1180, height: 820 });
    } else {
      await noOverflow(page);
      await assertTopRightTimerNoOverlap(page, '#preview-ratio');
    }

    // Immediate texture reflection on theme + overlay change.
    const beforeData = await page.locator('#design-preview').evaluate(c => c.toDataURL());
    await page.getByRole('button', { name: themes[idx], exact: true }).click();
    await expect.poll(() => page.locator('#design-preview').evaluate(c => c.toDataURL())).not.toBe(beforeData);
    const afterTheme = await page.locator('#design-preview').evaluate(c => c.toDataURL());
    await page.locator(`[data-overlay="${overlays[idx]}"]`).click();
    await expect.poll(() => page.locator('#design-preview').evaluate(c => c.toDataURL())).not.toBe(afterTheme);

    if (browserName === 'chromium' && layout === 'grid') {
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-render-state', /settled|static/, { timeout: 3000 });
      await page.screenshot({ path: 'docs/evidence/step2-frame-3d.png' });
    }

    // Step 2-2 -> 2-3 continuous footer macro close-up synced to compositor geometry.footer.messageY.
    await page.locator('#frame-next').click();
    await expect(page.locator('[data-design-step="3"] h1')).toHaveText('지금 생각나는 말은?');
    await expect(page.locator('.caption-highlight')).toBeVisible();
    await expect(page.locator('[data-caption-paper]')).toHaveAttribute('data-closeup', 'true');
    if (webglActive) {
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-stage-mode', 'caption-closeup', { timeout: 4000 });
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-render-state', /settled|static/);
    }
    await assertTopRightTimerNoOverlap(page, '#message-preview-ratio');

    const expectedRatio = await page.evaluate(async l => {
      const { geometry } = await import('/js/compositor.js');
      const g = geometry(l);
      return g.footer.messageY / g.height;
    }, layout);
    const guide = await page.locator('.caption-highlight').evaluate(el => ({
      top: el.offsetTop,
      height: el.offsetHeight,
      paper: el.parentElement.clientHeight
    }));
    expect((guide.top + guide.height / 2) / guide.paper).toBeCloseTo(expectedRatio, 2);
    await noOverflow(page);

    if (browserName === 'chromium' && layout === 'grid') {
      await page.locator('#message').fill('오늘의 네컷 기억해');
      await page.waitForTimeout(160);
      await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-render-state', /settled|static/, { timeout: 3000 });
      await page.screenshot({ path: 'docs/evidence/step3-caption-closeup.png' });
    }
  }

  // Record a short local WebM clip on Chromium proving the full 2-1 -> 2-2 3D inertia flight -> 2-3 macro zoom.
  if (browserName === 'chromium') {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'photobooth-motion-'));
    try {
      const recCtx = await browser.newContext({
        baseURL,
        viewport: { width: 1180, height: 820 },
        recordVideo: { dir: tmpDir, size: { width: 1180, height: 820 } }
      });
      const recPage = await recCtx.newPage();
      await syntheticCamera(recPage);
      await recPage.goto('/');
      await expect(recPage.locator('#hero-stage')).not.toHaveAttribute('data-render-state', 'initializing');
      await welcome(recPage);
      await recPage.waitForTimeout(350);
      await recPage.locator('[data-layout="grid"]').click();
      await recPage.waitForTimeout(250);
      await recPage.locator('#shape-next').click();
      await recPage.waitForTimeout(1250);
      await recPage.getByRole('button', { name: '핑크 메모리', exact: true }).click();
      await recPage.waitForTimeout(650);
      await recPage.locator('[data-overlay="film"]').click();
      await recPage.waitForTimeout(650);
      await recPage.locator('#frame-next').click();
      await recPage.waitForTimeout(1150);
      await recPage.locator('#message').fill('오늘의 네컷 기억해');
      await recPage.waitForTimeout(500);
      const vidPath = await recPage.video().path();
      await recCtx.close();
      await copyFile(vidPath, 'docs/evidence/print-3d-transition.webm');
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  expect(errors).toEqual([]);
});

storageTest('showCaption=false custom PNG frame avoids misleading caption zoom in Step 2-3', async ({ page }) => {
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await page.goto('/');
  await openSettings(page);
  await page.getByRole('tab', { name: '우리 반 프레임' }).click();
  await page.locator('#setting-frame-caption').uncheck();
  await page.locator('#setting-frame').setInputFiles(path.resolve('public/templates/strip-overlay.png'));
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();

  await welcome(page);
  await page.locator('[data-layout="strip"]').click();
  await page.locator('#shape-next').click();
  await page.getByRole('button', { name: 'strip-overlay', exact: true }).click();
  await page.locator('#frame-next').click();

  await expect(page.locator('[data-design-step="3"]')).toBeVisible();
  await expect(page.locator('[data-caption-paper]')).toHaveAttribute('data-closeup', 'false');
  await expect(page.locator('.caption-highlight')).toBeHidden();
  await expect(page.locator('.caption-callout')).toBeHidden();
  await expect(page.locator('#caption-note')).toContainText('완성형 프레임');
  if (await page.locator('body').getAttribute('data-print-stage-webgl') === 'true') {
    await expect(page.locator('#design-3d-stage')).toHaveAttribute('data-stage-mode', 'full-no-caption', { timeout: 4000 });
  }
  expect(errors).toEqual([]);
});

test('no-WebGL and prefers-reduced-motion fallbacks keep full preview usability without errors', async ({ page }) => {
  const errors = errorsOn(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return /^webgl/.test(type) ? null : orig.call(this, type, ...args);
    };
  });
  await syntheticCamera(page);
  await pair(page);
  await welcome(page);

  await expect(page.locator('body')).toHaveAttribute('data-print-stage-webgl', 'false');
  await page.locator('[data-layout="grid"]').click();
  await page.locator('#shape-next').click();
  await expect(page.locator('#design-preview')).toBeVisible();
  expect(await page.locator('#design-preview').evaluate(el => Number(getComputedStyle(el).opacity))).toBe(1);
  await page.locator('#frame-next').click();
  await expect(page.locator('#message-preview')).toBeVisible();
  expect(await page.locator('#message-preview').evaluate(el => Number(getComputedStyle(el).opacity))).toBe(1);
  await expect(page.locator('[data-caption-paper]')).toHaveAttribute('data-closeup', 'true');
  await expect(page.locator('.caption-highlight')).toBeVisible();
  expect(errors).toEqual([]);
});

test('top-right 30s design HUD auto-advances, turns amber at <=10s, pauses on modals, resets on home, and hides on camera standby', async ({ page }) => {
  test.setTimeout(90000);
  const errors = errorsOn(page);
  await page.clock.install();
  await syntheticCamera(page);
  await pair(page);
  await welcome(page);

  const hud = page.locator('#step-timer-hud');
  await expect(page.locator('[data-design-step="1"]')).toBeVisible();
  await expect(hud).toBeVisible();
  await expect(hud).toHaveAttribute('data-step-timer', 'design-1');
  await expect(hud).toHaveAttribute('data-timer-state', 'running');
  await expect(hud).toHaveAttribute('data-timer-warning', 'false');

  // At 20s elapsed (10s remaining) -> amber warning activates!
  await page.clock.fastForward(20000);
  await expect(hud.locator('.step-timer-value')).toHaveText('10');
  await expect(hud).toHaveAttribute('data-timer-warning', 'true');
  await expect(hud.locator('.step-timer-value')).toHaveCSS('color', 'rgb(253, 230, 138)');

  // Open settings modal -> pauses timer, time passing inside modal does NOT advance step.
  await openSettings(page);
  await expect(hud).toHaveAttribute('data-timer-state', 'paused');
  await page.clock.fastForward(45000);
  await expect(page.locator('[data-design-step="1"]')).toBeVisible();
  await page.locator('#settings-close').click();
  await expect(hud).toHaveAttribute('data-timer-state', 'running');

  // Remaining ~10s elapses -> automatically advances to Step 2-2 with fresh 30s!
  await page.clock.fastForward(10500);
  await expect(page.locator('[data-design-step="2"]')).toBeVisible();
  await expect(hud).toHaveAttribute('data-step-timer', 'design-2');
  await expect(hud.locator('.step-timer-value')).toHaveText('30');
  await expect(hud).toHaveAttribute('data-timer-warning', 'false');

  // Step 2-2 expiry -> automatically advances to Step 2-3 with fresh 30s!
  await page.clock.fastForward(30500);
  await expect(page.locator('[data-design-step="3"]')).toBeVisible();
  await expect(hud).toHaveAttribute('data-step-timer', 'design-3');
  await expect(hud.locator('.step-timer-value')).toHaveText('30');

  // Step 2-3 expiry -> enters camera screen where step timer HUD hides cleanly!
  await page.clock.fastForward(30500);
  await page.clock.fastForward(500);
  await expect(page.locator('#camera-screen')).toBeVisible({ timeout: 10000 });
  await expect(hud).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-step-timer-state', 'idle');

  // Home button from Step 2-1 cancels timer completely.
  await page.goto('/');
  await welcome(page);
  await expect(hud).toBeVisible();
  await page.locator('#design-home').click();
  await expect(page.locator('#welcome-screen')).toBeVisible();
  await expect(hud).toBeHidden();
  await page.clock.fastForward(60000);
  await expect(page.locator('#welcome-screen')).toBeVisible();
  expect(errors).toEqual([]);
});

test('6-shot live selection preview has no retake button, shows top-right 60s HUD, updates per click/deselect/reset, and auto-fills at 60s', async ({ page, browserName }) => {
  test.setTimeout(120000);
  const errors = errorsOn(page);
  await syntheticCamera(page);
  await pair(page);
  await openSettings(page);
  await page.locator('#setting-capture-mode').selectOption('pick6');
  await page.locator('#setting-test-mode').selectOption('true');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();
  await page.clock.install();

  await welcome(page);
  await page.locator('[data-layout="grid"]').click();
  await page.locator('#shape-next').click();
  await page.getByRole('button', { name: '스카이 블루', exact: true }).click();
  await page.locator('#frame-next').click();
  await page.locator('#message').fill('실시간 선택 테스트');
  await page.locator('#design-next').click();
  await page.clock.fastForward(400);
  await expect(page.locator('#capture-start')).toBeVisible({ timeout: 10000 });
  await page.locator('#capture-start').click();

  for (let step = 0; step < 50; step++) {
    if (await page.locator('#select-screen').isVisible()) break;
    await page.clock.fastForward(1000);
  }
  await expect(page.locator('#select-screen')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#selection-retake')).toHaveCount(0);
  await expect(page.locator('#selection-policy-note')).toContainText('자동 선택');
  const hud = page.locator('#step-timer-hud');
  await expect(hud).toBeVisible();
  await expect(hud).toHaveAttribute('data-step-timer', 'select');
  await expect(hud).toHaveAttribute('data-timer-state', 'running');
  await expect(hud.locator('.step-timer-value')).toHaveText(/^(59|60)$/);
  await expect(page.locator('#selection-preview')).toBeVisible();

  for (const size of [{ width: 932, height: 600 }, { width: 1024, height: 768 }, { width: 1180, height: 820 }, { width: 1366, height: 1024 }]) {
    await page.setViewportSize(size);
    await noOverflow(page);
    await assertTopRightTimerNoOverlap(page, '#select-preview-ratio');
    await expect(page.locator('#selection-preview')).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 1180, height: 820 });

  const shotColors = await page.locator('.shot-choice canvas').evaluateAll(canvases =>
    canvases.map(c => Array.from(c.getContext('2d').getImageData(Math.floor(c.width * 0.2), Math.floor(c.height * 0.15), 1, 1).data).slice(0, 3))
  );
  async function readPreviewSlots() {
    return page.locator('#selection-preview').evaluate(async canvas => {
      const { geometry } = await import('/js/compositor.js');
      const g = geometry('grid');
      const scale = canvas.width / g.width;
      const ctx = canvas.getContext('2d');
      return g.slots.map(s => Array.from(ctx.getImageData(Math.floor((s.x + g.photoWidth * 0.2) * scale), Math.floor((s.y + g.photoHeight * 0.15) * scale), 1, 1).data).slice(0, 3));
    });
  }
  const colorClose = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 10);

  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '');
  const emptySlots = await readPreviewSlots();
  expect(colorClose(emptySlots[0], [183, 205, 221])).toBe(true);

  await page.locator('.shot-choice').nth(2).click();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '2');
  let slots = await readPreviewSlots();
  expect(colorClose(slots[0], shotColors[2])).toBe(true);
  expect(colorClose(slots[1], [183, 205, 221])).toBe(true);

  await page.locator('.shot-choice').nth(0).click();
  await page.locator('.shot-choice').nth(5).click();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '2,0,5');
  slots = await readPreviewSlots();
  expect(colorClose(slots[0], shotColors[2])).toBe(true);
  expect(colorClose(slots[1], shotColors[0])).toBe(true);
  expect(colorClose(slots[2], shotColors[5])).toBe(true);
  expect(colorClose(slots[3], [183, 205, 221])).toBe(true);

  if (browserName === 'chromium') {
    await page.screenshot({ path: 'docs/evidence/select-live-preview.png' });
  }

  await page.locator('.shot-choice').nth(0).click();
  await expect(page.locator('.shot-choice').nth(5).locator('.selection-order')).toHaveText('2');
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '2,5');
  slots = await readPreviewSlots();
  expect(colorClose(slots[0], shotColors[2])).toBe(true);
  expect(colorClose(slots[1], shotColors[5])).toBe(true);
  expect(colorClose(slots[2], [183, 205, 221])).toBe(true);

  await page.locator('#selection-reset').click();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '');
  slots = await readPreviewSlots();
  expect(colorClose(slots[0], [183, 205, 221])).toBe(true);

  // Partial selection [4, 1] + modal pause/resume + amber at <=10s + 60s expiry -> auto-fills [4, 1, 0, 2]!
  await page.locator('.shot-choice').nth(4).click();
  await page.locator('.shot-choice').nth(1).click();
  await expect(page.locator('#selection-preview')).toHaveAttribute('data-selected-order', '4,1');

  await page.clock.fastForward(20000);
  await openSettings(page);
  await expect(hud).toHaveAttribute('data-timer-state', 'paused');
  await page.clock.fastForward(50000);
  await expect(page.locator('#select-screen')).toBeVisible();
  await page.locator('#settings-close').click();
  await expect(hud).toHaveAttribute('data-timer-state', 'running');

  await page.clock.fastForward(31000);
  await expect(hud).toHaveAttribute('data-timer-warning', 'true');

  await page.clock.fastForward(10500);
  await expect(page.locator('#processing-screen')).toBeVisible({ timeout: 10000 });
  await expect(hud).toBeHidden();
  await expect(page.locator('.shot-choice')).toHaveCount(0);

  for (let step = 0; step < 25; step++) {
    if (await page.locator('#result-screen').isVisible()) break;
    await page.clock.fastForward(500);
  }
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 15000 });
  const finalSlots = await page.locator('#result-image').evaluate(async image => {
    await image.decode();
    const c = document.createElement('canvas');
    c.width = image.naturalWidth;
    c.height = image.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const { geometry } = await import('/js/compositor.js');
    const g = geometry('grid');
    return g.slots.map(s => Array.from(ctx.getImageData(Math.floor(s.x + g.photoWidth * 0.2), Math.floor(s.y + g.photoHeight * 0.15), 1, 1).data).slice(0, 3));
  });
  [4, 1, 0, 2].forEach((shotIdx, slotIdx) => {
    expect(colorClose(finalSlots[slotIdx], shotColors[shotIdx]), `slot ${slotIdx} should match shot ${shotIdx}`).toBe(true);
  });
  expect(errors).toEqual([]);
});
