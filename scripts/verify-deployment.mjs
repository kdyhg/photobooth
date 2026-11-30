// Supply { url, pin, blobToken, videoPath? } on stdin. Never prints credentials or photo URLs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { put as clientPut } from '@vercel/blob/client';
import { del } from '@vercel/blob';
import { createInterface } from 'node:readline';

const input = await new Promise((resolve, reject) => {
  // Raw terminal input disables credential echo when driven interactively.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const reader = createInterface({ input: process.stdin, terminal: false });
  reader.once('line', line => { reader.close(); if (process.stdin.isTTY) process.stdin.setRawMode(false); resolve(line); });
  reader.once('error', reject);
});
const { url, pin, blobToken, videoPath } = JSON.parse(input);
const origin = new URL(url).origin;
async function json(path, options = {}) {
  const response = await fetch(`${origin}${path}`, { ...options, signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  return { response, data: await response.json() };
}
const session = await json('/api/session');
assert.equal(session.data.uploadMode, 'blob');
const { response: paired } = await json('/api/pair', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
const cookie = paired.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie);
const headers = { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' };
const sessions = await Promise.all(Array.from({ length: 4 }, () => json('/api/session', { headers: { Cookie: cookie } })));
assert.ok(sessions.every(result => result.data.paired));
console.log('PASS: HTTPS origin, pairing and session continuity across repeated requests');
const uploadId = randomUUID(), body = JSON.stringify({ uploadId, expectVideo: !!videoPath });
const { data: prepared } = await json('/api/photos/prepare', { method: 'POST', headers, body });
let imagePath, moviePath;
try {
  const { data: token } = await json('/api/blob-upload', { method: 'POST', headers, body: JSON.stringify({ type: 'blob.generate-client-token', payload: { pathname: prepared.pathname, multipart: false, clientPayload: body } }) });
  const bytes = await readFile(new URL('../public/templates/grid-overlay.png', import.meta.url));
  const uploaded = await clientPut(prepared.pathname, bytes, { access: 'private', token: token.clientToken, contentType: 'image/png' });
  imagePath = uploaded.pathname;
  const { data: photo } = await json('/api/photos/complete', { method: 'POST', headers, body });
  assert.ok(photo.qr.startsWith('data:image/png;base64,'));
  assert.equal(new URL(photo.url).origin, origin);
  const id = new URL(photo.url).pathname.split('/').at(-1);
  const { data: metadata } = await json(`/api/photos/${id}`);
  assert.equal(metadata.width, 1200); assert.equal(metadata.height, 1800);
  const response = await fetch(`${origin}${metadata.imageUrl}?download=1`, { signal: AbortSignal.timeout(25000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const { data: retry } = await json('/api/photos/prepare', { method: 'POST', headers, body });
  assert.equal(retry.existing.url, photo.url);
  console.log('PASS: direct private Blob upload, PNG verification, QR, anonymous pickup and idempotent retry');
  if (videoPath) {
    const contentType = videoPath.endsWith('.mp4') ? 'video/mp4' : 'video/webm';
    const movieBody = JSON.stringify({uploadId,kind:'video',contentType});
    const {data: preparedVideo} = await json('/api/videos/prepare',{method:'POST',headers,body:movieBody});
    const {data: movieToken} = await json('/api/blob-upload',{method:'POST',headers,body:JSON.stringify({type:'blob.generate-client-token',payload:{pathname:preparedVideo.pathname,multipart:false,clientPayload:movieBody}})});
    const movieBytes = await readFile(videoPath);
    moviePath = (await clientPut(preparedVideo.pathname,movieBytes,{access:'private',token:movieToken.clientToken,contentType})).pathname;
    await json('/api/videos/complete',{method:'POST',headers,body:movieBody});
    const {data: withVideo} = await json(`/api/photos/${id}`);
    assert.equal(withVideo.videoStatus,'ready');
    const movie = await fetch(`${origin}${withVideo.videoUrl}?download=1`,{signal:AbortSignal.timeout(25000)});
    assert.equal(movie.status,200); assert.match(movie.headers.get('content-disposition'),/attachment/);
    assert.deepEqual(Buffer.from(await movie.arrayBuffer()),movieBytes);
    const partial = await fetch(`${origin}${withVideo.videoUrl}`,{headers:{Range:'bytes=0-31'},signal:AbortSignal.timeout(25000)});
    assert.equal(partial.status,206); assert.deepEqual(Buffer.from(await partial.arrayBuffer()),movieBytes.subarray(0,32));
    console.log('PASS: encoded silent video uploads to private Blob, joins the same QR, downloads unchanged and supports byte ranges');
  }
} finally {
  if (imagePath && blobToken) {
    await del([imagePath, imagePath.replace(/\.png$/, '.json'), ...(moviePath ? [moviePath] : [])], { token: blobToken });
    console.log('PASS: synthetic verification media removed from production storage');
  }
}
