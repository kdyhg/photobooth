import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { fileStorage } from '../server/storage.js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

async function booth(t, overrides = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-'));
  const { app, cleanup } = await createApp({ dataDir, pin: 'test-pin-only', ...overrides });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(dataDir, { recursive: true, force: true }); });
  async function pair(pin = 'test-pin-only') {
    return fetch(`${origin}/api/pair`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
  }
  const paired = await pair();
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  const image = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  const upload = (id = 'unique-request-id-0001', extra = {}) => fetch(`${origin}/api/photos`, { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'image/png', 'X-Upload-Id': id, ...extra.headers }, body: extra.body || image });
  return { origin, cookie, upload, pair, cleanup, dataDir };
}

test('pairing, upload, QR generation, pickup, and actual PNG download', async t => {
  const b = await booth(t);
  assert.equal((await b.pair('wrong-pin')).status, 401);
  const session = await fetch(`${b.origin}/api/session`, { headers: { Cookie: b.cookie } });
  assert.equal((await session.json()).paired, true);
  const response = await b.upload();
  assert.equal(response.status, 201);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const photo = await response.json();
  assert.match(photo.qr, /^data:image\/png;base64,/);
  const qrPixels = PNG.sync.read(Buffer.from(photo.qr.split(',')[1], 'base64'));
  const decoded = jsQR(new Uint8ClampedArray(qrPixels.data), qrPixels.width, qrPixels.height);
  assert.equal(decoded?.data, photo.url, 'the QR must decode to this exact pickup URL');
  assert.match(photo.url, /\/p\/[a-f0-9]{64}$/);
  const token = photo.url.split('/').at(-1);
  const meta = await (await fetch(`${b.origin}/api/photos/${token}`)).json();
  assert.equal(meta.width, 600); assert.equal(meta.height, 1800);
  const page = await fetch(photo.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /pickup-share/);
  const download = await fetch(`${b.origin}${meta.imageUrl}?download=1`);
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="our-four-moments-\d{8}-\d{4}\.png"$/);
  assert.match(download.headers.get('content-type'), /image\/png/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()).subarray(0, 8), Buffer.from([137,80,78,71,13,10,26,10]));
});
test('upload retry returns the same photo URL and keeps a single record', async t => {
  const b = await booth(t);
  const first = await (await b.upload()).json();
  const again = await (await b.upload()).json();
  assert.equal(first.url, again.url);
  assert.equal(first.expiresAt, again.expiresAt);
  assert.equal((await readdir(path.join(b.dataDir, 'photos'))).length, 2);
});
test('silent video joins the same QR, supports Safari byte ranges and expires with its photo',async t => {
  const b = await booth(t,{ttlMs:2000});
  const uploadId = 'video-session-upload-0001';
  const photo = await (await b.upload(uploadId,{headers:{'X-Expect-Video':'1'}})).json();
  const id = photo.url.split('/').at(-1), metaUrl = `${b.origin}/api/photos/${id}`;
  assert.equal((await (await fetch(metaUrl)).json()).videoStatus,'pending');
  // Minimal container signature; the browser suite supplies a genuinely encoded movie.
  const movie = Buffer.alloc(128); movie.write('ftyp',4); movie.write('isom',8);
  const headers = {Origin:b.origin,Cookie:b.cookie,'Content-Type':'video/mp4','X-Upload-Id':uploadId};
  assert.equal((await fetch(`${b.origin}/api/videos`,{method:'POST',headers:{...headers,Cookie:''},body:movie})).status,401);
  assert.equal((await fetch(`${b.origin}/api/videos`,{method:'POST',headers:{...headers,'X-Upload-Id':'different-upload-id-0001'},body:movie})).status,404);
  assert.equal((await fetch(`${b.origin}/api/videos`,{method:'POST',headers,body:Buffer.from('not a movie')})).status,400);
  for (let retry=0;retry<2;retry++) assert.equal((await fetch(`${b.origin}/api/videos`,{method:'POST',headers,body:movie})).status,201);
  const meta = await (await fetch(metaUrl)).json(); assert.equal(meta.videoStatus,'ready');
  const partial = await fetch(`${b.origin}${meta.videoUrl}`,{headers:{Range:'bytes=8-23'}});
  assert.equal(partial.status,206); assert.equal(partial.headers.get('content-range'),'bytes 8-23/128');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),movie.subarray(8,24));
  assert.equal((await fetch(`${b.origin}${meta.videoUrl}`,{headers:{Range:'bytes=200-'}})).status,416);
  const download = await fetch(`${b.origin}${meta.videoUrl}?download=1`);
  assert.match(download.headers.get('content-disposition'),/^attachment; filename="photobooth-timelapse-\d{8}-\d{4}\.mp4"$/);
  assert.match(download.headers.get('content-type'),/video\/mp4/);
  await new Promise(resolve => setTimeout(resolve,2050)); await b.cleanup();
  assert.equal((await fetch(`${b.origin}${meta.videoUrl}`)).status,404);
  assert.equal((await readdir(path.join(b.dataDir,'photos'))).length,0);
});
test('unauthenticated uploads, tampered cookies, cross-origin writes and malformed PNGs are rejected', async t => {
  const b = await booth(t);
  assert.equal((await b.upload('unique-request-id-0002', { headers: { Cookie: '' } })).status, 401);
  assert.equal((await b.upload('unique-request-id-0002', { headers: { Cookie: `${b.cookie}x` } })).status, 401);
  assert.equal((await b.upload('unique-request-id-0002', { headers: { Origin: 'https://unrelated.example' } })).status, 403);
  assert.equal((await b.upload('unique-request-id-0002', { body: Buffer.from('not a photo') })).status, 400);
  const headerOnly = Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(headerOnly); headerOnly.write('IHDR',12); headerOnly.writeUInt32BE(600,16); headerOnly.writeUInt32BE(1800,20);
  assert.equal((await b.upload('unique-request-id-0002', { body: headerOnly })).status, 400);
  assert.equal((await fetch(`${b.origin}/data/booth-pin.txt`)).status, 404);
  assert.equal((await fetch(`${b.origin}/api/photos/not-a-token`)).status, 404);
});
test('expired photos are inaccessible and deleted by cleanup', async t => {
  const b = await booth(t, { ttlMs: 120 });
  const photo = await (await b.upload()).json();
  await new Promise(resolve => setTimeout(resolve, 160));
  await b.cleanup();
  assert.equal((await fetch(`${photo.url}/image`)).status, 404);
  assert.equal((await fetch(`${b.origin}/api/photos/${photo.url.split('/').at(-1)}`)).status, 404);
  assert.equal((await readdir(path.join(b.dataDir, 'photos'))).length, 0);
});
test('unpair clears the browser cookie and API pages never cache photos', async t => {
  const b = await booth(t);
  const response = await fetch(`${b.origin}/api/unpair`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  const manifest = await (await fetch(`${b.origin}/manifest.webmanifest`)).json();
  assert.equal(manifest.orientation, 'landscape'); assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) assert.equal((await fetch(`${b.origin}${icon.src}`)).status, 200);
});
test('PUBLIC_URL rejects an insecure remote origin and unsupported URL paths', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-config-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(createApp({ dataDir, pin: 'test-pin', publicUrl: 'http://school.example' }), /HTTPS/);
  await assert.rejects(createApp({ dataDir, pin: 'test-pin', publicUrl: 'https://school.example/booth' }), /without a path/);
});

test('HTTPS reverse proxy and a production alias can pair without an origin mismatch', async t => {
  const b = await booth(t, { publicUrl: 'https://canonical.example', trustProxy: true });
  const origin = b.origin.replace('http:', 'https:');
  const response = await fetch(`${b.origin}/api/pair`, { method: 'POST', headers: { Origin: origin, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: 'test-pin-only' }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Secure/);
  assert.equal((await b.upload('https-proxy-test-upload')).status, 201);
});

test('direct Blob upload completion and a fresh instance preserve the paired session and photo', async t => {
  const images = new Map(), records = new Map(), movies = new Map();
  const storage = {
    mode: 'blob', token: 'not-a-real-token', ttlDays: 1,
    imagePath: id => `photos/${id}.png`,
    videoPath: id => `photos/${id}.mp4`,
    readMetadata: async id => records.get(id) || null,
    readImage: async id => images.get(id) || null,
    readVideo: async id => movies.get(id) || null,
    removeVideo: async id => movies.delete(id),
    sendVideo: async (id,_type,_request,response) => response.send(movies.get(id)),
    saveMetadata: async (id, meta) => records.set(id, meta),
    remove: async id => { images.delete(id); records.delete(id); },
    sendImage: async (id, response) => response.send(images.get(id)),
    listIds: async () => []
  };
  const shared = { storage, secret: 'stable-signing-secret-for-cross-instance-test' };
  const first = await booth(t, shared);
  const uploadId = 'blob-direct-upload-request-0001';
  const headers = { Origin: first.origin, Cookie: first.cookie, 'Content-Type': 'application/json' };
  const prepared = await fetch(`${first.origin}/api/photos/prepare`, { method: 'POST', headers, body: JSON.stringify({ uploadId }) });
  assert.equal(prepared.status, 200);
  const { pathname } = await prepared.json();
  const id = pathname.split('/')[1].replace('.png', '');
  const image = await readFile(new URL('../public/templates/grid-overlay.png', import.meta.url));
  images.set(id, image);
  const complete = await fetch(`${first.origin}/api/photos/complete`, { method: 'POST', headers, body: JSON.stringify({ uploadId }) });
  assert.equal(complete.status, 201);
  const photo = await complete.json();
  records.set(id,{...records.get(id),createdAt:Date.parse('2026-11-30T16:30:00Z')});
  const second = await booth(t, shared);
  const session = await (await fetch(`${second.origin}/api/session`, { headers: { Cookie: first.cookie } })).json();
  assert.equal(session.paired, true); assert.equal(session.uploadMode, 'blob');
  const meta = await (await fetch(`${second.origin}/api/photos/${id}`)).json();
  assert.equal(meta.width, 1200); assert.equal(meta.height, 1800);
  const imageDownload = await fetch(`${second.origin}/p/${id}/image`);
  assert.equal(imageDownload.status, 200);
  assert.equal(imageDownload.headers.get('content-disposition'),'inline; filename="our-four-moments-20261201-0130.png"');
  const retry = await (await fetch(`${first.origin}/api/photos/prepare`, { method: 'POST', headers, body: JSON.stringify({ uploadId }) })).json();
  assert.equal(retry.existing.url, photo.url);
  const unauthenticated = await fetch(`${first.origin}/api/photos/prepare`, { method: 'POST', headers: { Origin: first.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ uploadId }) });
  assert.equal(unauthenticated.status, 401);
  const movieBody = JSON.stringify({uploadId,contentType:'video/mp4'});
  const prepareMovie = await fetch(`${first.origin}/api/videos/prepare`,{method:'POST',headers,body:movieBody});
  assert.equal(prepareMovie.status,200); assert.equal((await prepareMovie.json()).pathname,`photos/${id}.mp4`);
  const original = {...records.get(id)};
  movies.set(id,Buffer.from('invalid movie'));
  assert.equal((await fetch(`${first.origin}/api/videos/complete`,{method:'POST',headers,body:movieBody})).status,400);
  assert.equal(movies.has(id),false); assert.equal(images.has(id),true);
  assert.deepEqual(records.get(id),original);
  const bytes = Buffer.alloc(128); bytes.write('ftyp',4); movies.set(id,bytes);
  const completedMovie = await fetch(`${first.origin}/api/videos/complete`,{method:'POST',headers,body:movieBody});
  assert.equal(completedMovie.status,201);
  const sharedMovie = await (await fetch(`${second.origin}/api/photos/${id}`)).json();
  assert.equal(sharedMovie.videoStatus,'ready'); assert.equal(sharedMovie.videoUrl,`/p/${id}/video`);
  const video = await fetch(`${second.origin}${sharedMovie.videoUrl}`);
  assert.equal(video.headers.get('content-disposition'),'inline; filename="photobooth-timelapse-20261201-0130.mp4"');
  assert.deepEqual(Buffer.from(await video.arrayBuffer()),bytes);
});

test('file storage removes only the selected video and tolerates an already removed file',async t=>{
  const b=await booth(t), storage=await fileStorage(b.dataDir), id='b'.repeat(64);
  await storage.save(id,Buffer.from('photo'),{createdAt:1});
  await storage.saveVideo(id,Buffer.from('mp4'),'video/mp4'); await storage.saveVideo(id,Buffer.from('webm'),'video/webm');
  await storage.removeVideo(id,'video/mp4'); await storage.removeVideo(id,'video/mp4');
  assert.deepEqual((await readdir(path.join(b.dataDir,'photos'))).sort(),[`${id}.json`,`${id}.png`,`${id}.webm`].sort());
  assert.deepEqual(await storage.readMetadata(id),{createdAt:1});
});
