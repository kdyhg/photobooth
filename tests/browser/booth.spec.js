import { test, expect } from '@playwright/test';
import path from 'node:path';

async function syntheticCamera(page) {
  await page.addInitScript(() => {
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {} });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d'); let frame = 0;
      function paint() {
        ctx.fillStyle = '#8d9585'; ctx.fillRect(0, 0, 1280, 720);
        ctx.fillStyle = '#cbd0c2'; ctx.fillRect(160, 80, 960, 560);
        ctx.fillStyle = '#434b40'; ctx.font = '80px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('TEST CAMERA', 640, 330); ctx.font = '36px sans-serif'; ctx.fillText(`FRAME ${frame++}`, 640, 410);
        ctx.fillStyle = '#e9e9e0'; ctx.fillRect(30 + frame % 100, 20, 60, 30);
      }
      paint(); setInterval(paint, 70);
      if (typeof canvas.captureStream === 'function') return canvas.captureStream(15);
      // Windows' Playwright WebKit has no WebRTC / MediaStream implementation.
      // Keep the rest of the app real, adapting only its video frame source.
      const track = { readyState: 'live', stop() { this.readyState = 'ended'; } };
      const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
      Object.defineProperty(HTMLVideoElement.prototype, 'srcObject', { configurable: true, get() { return this._testStream; }, set(value) { this._testStream = value; } });
      Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get() { return this._testStream ? 1280 : 0; } });
      Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get() { return this._testStream ? 720 : 0; } });
      Object.defineProperty(HTMLVideoElement.prototype, 'paused', { configurable: true, get() { return false; } });
      HTMLVideoElement.prototype.play = async function () {
        canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:${document.querySelector('#camera-window').classList.contains('unmirrored') ? 'none' : 'scaleX(-1)'}`;
        this.after(canvas);
      };
      const nativeDraw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) { return nativeDraw.call(this, source instanceof HTMLVideoElement ? canvas : source, ...args); };
      return stream;
    } });
  });
}
async function pair(page) {
  await page.goto('/');
  await page.getByRole('button', { name: '운영 설정', exact: true }).click();
  await page.getByLabel('운영 PIN', { exact: true }).fill('automated-test-pin');
  await page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect(page.locator('#pair-status')).toContainText('연결되어');
  await page.locator('#setting-school').fill('우리학교 학예회');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
}
async function noOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}
test('landscape layout, operator setup, both photo layouts and local settings persistence', async ({ page }, info) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await pair(page);
  expect(await page.evaluate(() => import('/js/blob-upload.js').then(module => typeof module.uploadPhoto))).toBe('function');
  await page.screenshot({ path: info.outputPath('01-welcome.png') });
  await page.getByRole('button', { name: '우리 사진 찍기' }).click();
  await expect(page.locator('#design-screen')).toBeVisible();
  await page.locator('#message').fill('친구야, 우리 오래 보자!');
  await page.getByRole('button', { name: '그린 데이', exact: true }).click();
  await page.screenshot({ path: info.outputPath('02-strip-design.png') });
  await noOverflow(page);
  await page.locator('[data-layout="grid"]').click();
  await expect(page.locator('#preview-ratio')).toHaveText('2:3');
  await page.screenshot({ path: info.outputPath('03-grid-design.png') });
  for (const size of [{ width: 1024, height: 768 }, { width: 1366, height: 1024 }, { width: 932, height: 600 }]) {
    await page.setViewportSize(size); await noOverflow(page);
    await expect(page.locator('#design-next')).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`design-${size.width}x${size.height}.png`) });
  }
  await page.reload(); await expect(page.locator('#school-label')).toHaveText('우리학교 학예회');
  await page.setViewportSize({ width: 820, height: 1180 });
  await expect(page.locator('.rotate-hint')).toBeVisible();
  expect(errors).toEqual([]);
});
test('four automatic shots → retry after failed upload → QR → mobile download → next-team reset', async ({ page, context }, info) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await syntheticCamera(page); await pair(page);
  await page.getByRole('button', { name: '우리 사진 찍기' }).click();
  await page.locator('#message').fill('우리의 멋진 하루');
  await page.getByRole('button', { name: '촬영하러 가기' }).click();
  await expect(page.getByRole('button', { name: '촬영 시작', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('04-camera.png') });
  await page.route('**/api/photos', route => route.abort('failed'), { times: 1 });
  await page.getByRole('button', { name: '촬영 시작', exact: true }).click();
  await expect(page.locator('#result-screen')).toBeVisible({ timeout: 25000 });
  await expect(page.locator('#upload-retry')).toBeVisible();
  expect(await page.locator('#result-image').evaluate(img => [img.naturalWidth, img.naturalHeight])).toEqual([600, 1800]);
  const upload = page.waitForResponse(response => response.url().endsWith('/api/photos') && response.status() === 201);
  await page.locator('#upload-retry').click();
  const data = await (await upload).json();
  await expect(page.locator('#qr-area')).toBeVisible();
  await page.screenshot({ path: info.outputPath('05-result-qr.png') });
  const mobile = await context.newPage(); await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(data.url); await expect(mobile.locator('#pickup-content')).toBeVisible();
  await noOverflow(mobile);
  await mobile.screenshot({ path: info.outputPath('06-mobile-pickup.png'), fullPage: true });
  const [download] = await Promise.all([mobile.waitForEvent('download'), mobile.locator('#pickup-download').click()]);
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  await page.locator('#next-team').click();
  await expect(page.locator('#welcome-screen')).toBeVisible();
  await page.getByRole('button', { name: '우리 사진 찍기' }).click();
  await expect(page.locator('#message')).toHaveValue('');
  expect(errors).toEqual([]);
});
test('custom frame and logo upload, 2×2 capture output and invalid pickup', async ({ page, context }, info) => {
  await syntheticCamera(page); await pair(page);
  await page.locator('#settings-open').click();
  await page.locator('#setting-logo').setInputFiles(path.resolve('public/icons/icon-192.png'));
  await expect(page.locator('#logo-preview')).toBeVisible();
  await page.locator('#setting-frame-layout').selectOption('grid');
  await page.locator('#setting-frame').setInputFiles(path.resolve('public/templates/grid-overlay.png'));
  await expect(page.locator('#custom-frame-list')).toContainText('grid-overlay');
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await page.getByRole('button', { name: '우리 사진 찍기' }).click();
  await page.locator('[data-layout="grid"]').click();
  await page.getByRole('button', { name: 'grid-overlay', exact: true }).click();
  await page.locator('#message').fill('가나다라마바사아자차카타파하123456789');
  await expect(page.locator('#message-count')).toHaveText('20 / 20');
  await page.getByRole('button', { name: '촬영하러 가기' }).click();
  await expect(page.locator('#capture-start')).toBeEnabled();
  await page.screenshot({ path: info.outputPath('07-grid-camera.png') });
  await page.locator('#capture-start').click();
  await expect(page.locator('#qr-area')).toBeVisible({ timeout: 25000 });
  expect(await page.locator('#result-image').evaluate(img => [img.naturalWidth, img.naturalHeight])).toEqual([1200, 1800]);
  await page.screenshot({ path: info.outputPath('08-grid-result.png') });
  const mobile = await context.newPage(); await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto('/p/not-a-valid-token'); await expect(mobile.locator('#pickup-missing')).toBeVisible();
});
test('camera permission error can be recovered without losing the design', async ({ page }) => {
  await page.addInitScript(() => {
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {} });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => { throw new DOMException('Denied for test', 'NotAllowedError'); } });
  });
  await pair(page); await page.getByRole('button', { name: '우리 사진 찍기' }).click();
  await page.locator('#message').fill('메시지 유지');
  await page.getByRole('button', { name: '촬영하러 가기' }).click();
  await expect(page.locator('#camera-error')).toContainText('카메라 접근을 허용');
  await expect(page.locator('#camera-retry')).toBeVisible();
  await page.locator('#camera-back').click();
  await expect(page.locator('#message')).toHaveValue('메시지 유지');
});
