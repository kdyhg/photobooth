import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { createDriveBackup } from '../server/drive-backup.js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

async function startBooth(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-qr-'));
  const { app } = await createApp({ dataDir, pin: 'test-pin-only', driveBackup: createDriveBackup({ env: {} }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const paired = await fetch(`${origin}/api/pair`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: 'test-pin-only' })
  });
  const cookies = paired.headers.getSetCookie
    ? paired.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    : paired.headers.get('set-cookie').split(';')[0];
  return { origin, cookies };
}

test('POST /api/photos/qr enforces auth and validates uploadId', async t => {
  const b = await startBooth(t);
  const unauth = await fetch(`${b.origin}/api/photos/qr`, {
    method: 'POST',
    headers: { Origin: b.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: 'qr-preissue-test-0001' })
  });
  assert.equal(unauth.status, 401);

  const badId = await fetch(`${b.origin}/api/photos/qr`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: b.cookies, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: 'short' })
  });
  assert.equal(badId.status, 400);
});

test('POST /api/photos/qr pre-issues deterministic QR matching final POST /api/photos URL', async t => {
  const b = await startBooth(t);
  const uploadId = 'qr-preissue-test-0002';

  const qrRes = await fetch(`${b.origin}/api/photos/qr`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: b.cookies, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId })
  });
  assert.equal(qrRes.status, 200);
  const preIssued = await qrRes.json();
  assert.match(preIssued.url, /\/p\/[a-f0-9]{64}$/);
  assert.match(preIssued.qr, /^data:image\/png;base64,/);

  const qrPixels = PNG.sync.read(Buffer.from(preIssued.qr.split(',')[1], 'base64'));
  const decoded = jsQR(new Uint8ClampedArray(qrPixels.data), qrPixels.width, qrPixels.height);
  assert.equal(decoded?.data, preIssued.url);

  const image = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  const uploadRes = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: b.cookies, 'Content-Type': 'image/png', 'X-Upload-Id': uploadId },
    body: image
  });
  assert.equal(uploadRes.status, 201);
  const finalPhoto = await uploadRes.json();
  assert.equal(finalPhoto.url, preIssued.url);
});
