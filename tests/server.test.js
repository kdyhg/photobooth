import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { fileStorage, blobStorage, supabaseStorage, selectCloudStorage } from '../server/storage.js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { createDriveBackup } from '../server/drive-backup.js';
import { createMediaGatewayClient } from '../server/media-gateway.js';
import { parseIceServers, DEFAULT_STUN_SERVERS } from '../server/signaling.js';
import { createGatewayHandler, resetGatewayTokenCacheForTests } from '../workers/media-gateway/src/index.js';
import { parseArgs, parseCredentialsJson, maskSecret, writePrivateFile, ensureDriveFolder } from '../scripts/google-drive-auth.mjs';

async function booth(t, overrides = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-'));
  const { app, cleanup } = await createApp({ dataDir, pin: 'test-pin-only', driveBackup:createDriveBackup({env:{}}), ...overrides });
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
  const backups=[];shared.driveBackup={enabled:true,backup:async asset=>backups.push({kind:asset.kind,type:asset.type})};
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
  assert.equal((await fetch(`${first.origin}/api/photos/complete`,{method:'POST',headers,body:JSON.stringify({uploadId})})).status,201);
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
  assert.equal((await fetch(`${first.origin}/api/videos/complete`,{method:'POST',headers,body:movieBody})).status,201);
  assert.deepEqual(backups,[{kind:'photo',type:'image/png'},{kind:'timelapse',type:'video/mp4'}]);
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

test('all three print dimensions are accepted and other PNG sizes rejected',async t=>{
  const b=await booth(t);
  for(const [i,[width,height]] of [[600,1800],[1200,1800],[1800,1200],[1200,1200],[1800,1800]].entries()){
    const bytes=PNG.sync.write(new PNG({width,height}));
    assert.equal((await b.upload(`dimension-request-${i}-0000`,{body:bytes})).status,i<3?201:400);
  }
});

const driveEnv={GOOGLE_CLIENT_ID:'mock-id',GOOGLE_CLIENT_SECRET:'mock-secret',GOOGLE_REFRESH_TOKEN:'mock-refresh',GOOGLE_DRIVE_FOLDER_ID:'root-folder'};
function mockDrive({fail=false}={}){
  const calls=[];let folders=0;
  const fetch=async(url,options={})=>{
    calls.push({url:String(url),...options});
    if(String(url).includes('oauth2'))return Response.json({access_token:`token-${calls.length}`,expires_in:3600});
    if(fail)return new Response('',{status:500});
    if(options.method==='POST'&&String(url).includes('upload/'))return Response.json({id:'uploaded'});
    if(options.method==='POST'){folders++;return Response.json({id:'day-folder'});}
    return Response.json({files:[]});
  };return {fetch,calls,get folders(){return folders;}};
}
test('Drive REST backup caches tokens, locks date folders and uses KST multipart names',async()=>{
  let clock=Date.parse('2026-11-30T16:30:00Z');const mock=mockDrive(),drive=createDriveBackup({env:driveEnv,fetch:mock.fetch,now:()=>clock});
  const config={id:'abcdef'+'0'.repeat(58),bytes:Buffer.from('PNG'),type:'image/png',kind:'photo',createdAt:clock};
  await Promise.all([drive.backup(config),drive.backup({...config,kind:'timelapse',type:'video/mp4'})]);
  assert.equal(mock.folders,1);assert.equal(mock.calls.filter(c=>c.url.includes('oauth2')).length,1);
  const uploads=mock.calls.filter(c=>c.url.includes('upload/'));assert.equal(uploads.length,2);
  assert.match(uploads[0].body.toString(),/20261201-0130-abcdef-photo.png/);assert.match(uploads[1].body.toString(),/20261201-0130-abcdef-timelapse.mp4/);
  assert.match(uploads[0].headers['Content-Type'],/multipart\/related/);assert.match(mock.calls.find(c=>c.body?.includes?.('application/vnd.google-apps.folder'))?.body||'',/2026-12-01/);
  clock+=3541000;await drive.backup({...config,id:'b'.repeat(64)});assert.equal(mock.calls.filter(c=>c.url.includes('oauth2')).length,2);
  assert.equal(createDriveBackup({env:{...driveEnv,GOOGLE_REFRESH_TOKEN:''},fetch:()=>{throw Error('disabled called');}}).enabled,false);
});
test('photo/video retries trigger one backup per final asset and Drive 500 never changes 201',async t=>{
  for(const fail of [false,true]){
    const mock=mockDrive({fail}),background=[];const b=await booth(t,{driveBackup:createDriveBackup({env:driveEnv,fetch:mock.fetch}),scheduleBackground:job=>background.push(job)});
    const uploadId=`drive-request-${fail}-0000`;const first=await b.upload(uploadId);assert.equal(first.status,201);const photo=await first.json();
    assert.equal((await b.upload(uploadId)).status,201);
    const movie=Buffer.alloc(128);movie.write('ftyp',4);const headers={Origin:b.origin,Cookie:b.cookie,'Content-Type':'video/mp4','X-Upload-Id':uploadId};
    assert.equal((await fetch(b.origin+'/api/videos',{method:'POST',headers,body:movie})).status,201);
    assert.equal((await fetch(b.origin+'/api/videos',{method:'POST',headers,body:movie})).status,201);
    assert.equal(background.length,2);await Promise.all(background);
    assert.equal(mock.calls.filter(c=>c.url.includes('upload/')).length,fail?0:2);
    assert.equal((await fetch(photo.url+'/image')).status,200);
  }
});
test('a slow background backup does not delay the QR HTTP response',async t=>{
  let release;const pending=new Promise(resolve=>release=resolve),background=[];
  const b=await booth(t,{driveBackup:{enabled:true,backup:()=>pending},scheduleBackground:job=>background.push(job)});
  const response=await b.upload('slow-drive-background-0000');assert.equal(response.status,201);assert.equal(background.length,1);release();await Promise.all(background);
});

test('the real operating PIN rate limit remains twelve attempts per client',async t=>{
  const b=await booth(t);for(let i=0;i<11;i++)assert.equal((await b.pair('wrong')).status,401);
  assert.equal((await b.pair('wrong')).status,429);
});

test('remote camera signaling enforces auth, QR fragment tokens, single sender, role isolation, cross-room isolation and payload limits', async t => {
  const b = await booth(t);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin } })).status, 401);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: 'https://evil.example', Cookie: b.cookie } })).status, 403);

  const created = await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(created.status, 201);
  assert.match(created.headers.get('cache-control'), /no-store/);
  const room = await created.json();
  assert.match(room.roomId, /^[a-f0-9]{32}$/);
  assert.match(room.hostToken, /^[a-f0-9]{64}$/);
  assert.match(room.senderUrl, new RegExp(`/camera\\.html#room=${room.roomId}&token=[a-f0-9]{64}$`));
  assert.equal(new URL(room.senderUrl).search, '', 'sender capability must never appear in query string');
  assert.doesNotMatch(room.senderUrl, /test-pin-only|booth_session/);
  const qrPixels = PNG.sync.read(Buffer.from(room.qr.split(',')[1], 'base64'));
  const decoded = jsQR(new Uint8ClampedArray(qrPixels.data), qrPixels.width, qrPixels.height);
  assert.equal(decoded?.data, room.senderUrl);

  const fragment = new URLSearchParams(new URL(room.senderUrl).hash.slice(1));
  const senderToken = fragment.get('token');
  assert.equal(fragment.get('room'), room.roomId);

  // Invalid/query-only token rejected on join.
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join?token=${senderToken}`, { method: 'POST', headers: { Origin: b.origin } })).status, 401);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': '0'.repeat(64) } })).status, 401);

  // First sender claims the room; duplicate second sender is rejected with 409.
  const joinRes = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': senderToken } });
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json();
  assert.match(joined.senderSessionToken, /^[a-f0-9]{64}$/);
  const secondSender = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': senderToken } });
  assert.equal(secondSender.status, 409);

  // Raw QR senderToken cannot post signals after claim; only claimed senderSessionToken works.
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST',
    headers: { Origin: b.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': senderToken },
    body: JSON.stringify({ messages: [{ type: 'offer', payload: { type: 'offer', sdp: 'v=0\r\n' } }] })
  })).status, 403);

  // Wrong role, missing booth cookie, second paired booth, and cross-room tokens are all rejected.
  const secondPair = await b.pair();
  const secondCookie = secondPair.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    headers: { 'X-Camera-Role': 'host', 'X-Camera-Token': joined.senderSessionToken, Cookie: b.cookie }
  })).status, 403);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    headers: { 'X-Camera-Role': 'host', 'X-Camera-Token': room.hostToken }
  })).status, 403);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    headers: { 'X-Camera-Role': 'host', 'X-Camera-Token': room.hostToken, Cookie: secondCookie }
  })).status, 403);

  const otherRoom = await (await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } })).json();
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    headers: { 'X-Camera-Role': 'host', 'X-Camera-Token': otherRoom.hostToken, Cookie: b.cookie }
  })).status, 403);

  // Message type role scoping and payload bounds.
  const senderHeaders = { Origin: b.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken };
  const hostHeaders = { Origin: b.origin, 'Content-Type': 'application/json', Cookie: b.cookie, 'X-Camera-Role': 'host', 'X-Camera-Token': room.hostToken };
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, { method: 'POST', headers: senderHeaders, body: JSON.stringify({ messages: [{ type: 'answer', payload: { type: 'answer', sdp: 'v=0' } }] }) })).status, 400);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, { method: 'POST', headers: hostHeaders, body: JSON.stringify({ messages: [{ type: 'offer', payload: { type: 'offer', sdp: 'v=0' } }] }) })).status, 400);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, { method: 'POST', headers: senderHeaders, body: JSON.stringify({ messages: [{ type: 'offer', payload: { type: 'offer', sdp: 'a'.repeat(25000) } }] }) })).status, 400);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, { method: 'POST', headers: senderHeaders, body: JSON.stringify({ messages: Array.from({ length: 21 }, () => ({ type: 'ice', payload: null })) }) })).status, 400);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, { method: 'POST', headers: senderHeaders, body: JSON.stringify({ messages: [{ type: 'offer', payload: { type: 'offer', sdp: 'x'.repeat(50000) } }] }) })).status, 413);

  // Idempotent offer + answer exchange.
  const firstPost = await (await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: senderHeaders,
    body: JSON.stringify({ messages: [{ type: 'offer', clientId: 'offer-1', payload: { type: 'offer', sdp: 'v=0\r\ns=offer' } }] })
  })).json();
  assert.equal(firstPost.accepted, 1);
  const dupPost = await (await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: senderHeaders,
    body: JSON.stringify({ messages: [{ type: 'offer', clientId: 'offer-1', payload: { type: 'offer', sdp: 'v=0\r\ns=offer' } }] })
  })).json();
  assert.equal(dupPost.accepted, 0);

  const hostPoll = await (await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals?after=0`, { headers: hostHeaders })).json();
  assert.equal(hostPoll.senderJoined, true);
  assert.equal(hostPoll.messages.length, 1);
  assert.equal(hostPoll.messages[0].type, 'offer');

  await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: hostHeaders,
    body: JSON.stringify({ messages: [{ type: 'answer', clientId: 'ans-1', payload: { type: 'answer', sdp: 'v=0\r\ns=answer' } }] })
  });
  const senderPoll = await (await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals?after=0`, { headers: senderHeaders })).json();
  assert.equal(senderPoll.messages.length, 1);
  assert.equal(senderPoll.messages[0].type, 'answer');

  // Sender shell page is served cleanly.
  const senderPage = await fetch(`${b.origin}/camera.html`);
  assert.equal(senderPage.status, 200);
  assert.match(await senderPage.text(), /sender-start/);
});

test('remote camera rooms expire by join TTL and room TTL, notify peers on close and clean up files', async t => {
  let clock = Date.parse('2026-12-04T00:00:00Z');
  const b = await booth(t, { signalingJoinTtlMs: 1000, signalingRoomTtlMs: 5000, signalingNow: () => clock });
  const r1 = await (await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } })).json();
  const r1Token = new URLSearchParams(new URL(r1.senderUrl).hash.slice(1)).get('token');
  clock += 1100;
  // Unclaimed room expires after join TTL and removes its metadata.
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${r1.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': r1Token } })).status, 410);
  assert.equal((await readdir(path.join(b.dataDir, 'signaling'))).length, 0);

  // Claimed room survives join TTL until room TTL, and host close returns 410 CLOSED to sender.
  const r2 = await (await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } })).json();
  const r2Token = new URLSearchParams(new URL(r2.senderUrl).hash.slice(1)).get('token');
  const joined = await (await fetch(`${b.origin}/api/camera/rooms/${r2.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': r2Token } })).json();
  clock += 2000;
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${r2.roomId}/signals?after=0`, { headers: { 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken } })).status, 200);
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${r2.roomId}/close`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie, 'X-Camera-Role': 'host', 'X-Camera-Token': r2.hostToken } })).status, 200);
  const closedPoll = await fetch(`${b.origin}/api/camera/rooms/${r2.roomId}/signals?after=0`, { headers: { 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken } });
  assert.equal(closedPoll.status, 410);
  assert.equal((await closedPoll.json()).code, 'CLOSED');
  clock += 35000;
  await b.cleanup();
  assert.equal((await readdir(path.join(b.dataDir, 'signaling'))).length, 0);
});

test('durable Blob signaling works across two stateless server instances with concurrent ETag writes', async t => {
  const docs = new Map();
  let etagSeq = 0;
  const storage = {
    mode: 'blob', token: 'mock-blob', ttlDays: 1,
    imagePath: id => `photos/${id}.png`,
    videoPath: id => `photos/${id}.mp4`,
    readMetadata: async () => null, readImage: async () => null, readVideo: async () => null,
    saveMetadata: async () => {}, remove: async () => {}, removeVideo: async () => {},
    sendImage: async (_id, res) => res.status(404).end(), sendVideo: async (_id, _t, _q, res) => res.status(404).end(),
    listIds: async () => [],
    async readSignalDoc(key) {
      const entry = docs.get(key);
      return entry ? { data: structuredClone(entry.data), etag: entry.etag } : null;
    },
    async createSignalDoc(key, data) {
      if (docs.has(key)) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
      const etag = `e-${++etagSeq}`;
      docs.set(key, { data: structuredClone(data), etag });
      return { etag };
    },
    async writeSignalDoc(key, data, { ifMatch } = {}) {
      const current = docs.get(key);
      if (ifMatch && (!current || current.etag !== ifMatch)) throw Object.assign(new Error('Conflict'), { code: 'CONFLICT' });
      const etag = `e-${++etagSeq}`;
      docs.set(key, { data: structuredClone(data), etag });
      return { etag };
    },
    async removeSignalDocs(keys) { for (const key of keys) docs.delete(key); },
    async listSignalKeys() { return []; }
  };
  const shared = { storage, secret: 'cross-instance-signaling-secret-0123456789' };
  const instanceA = await booth(t, shared);
  const instanceB = await booth(t, shared);

  const room = await (await fetch(`${instanceA.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: instanceA.origin, Cookie: instanceA.cookie } })).json();
  const senderToken = new URLSearchParams(new URL(room.senderUrl).hash.slice(1)).get('token');

  // Sender joins via instanceB; duplicate join via instanceA is rejected with 409.
  const joined = await (await fetch(`${instanceB.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: instanceB.origin, 'X-Camera-Token': senderToken } })).json();
  assert.equal((await fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: instanceA.origin, 'X-Camera-Token': senderToken } })).status, 409);

  // Concurrent ICE candidate posts across instanceA and instanceB + simulated stale ETag read conflict must preserve all candidates.
  let staleReadOnce = true;
  const origRead = storage.readSignalDoc.bind(storage);
  storage.readSignalDoc = async key => {
    const doc = await origRead(key);
    if (doc && key.endsWith('-box-sender') && staleReadOnce) {
      staleReadOnce = false;
      return { data: doc.data, etag: 'stale-etag-from-cache' };
    }
    return doc;
  };
  const [p1, p2] = await Promise.all([
    fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/signals`, {
      method: 'POST', headers: { Origin: instanceA.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken },
      body: JSON.stringify({ messages: [{ type: 'ice', gen: 1, clientId: 'c-1', payload: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }] })
    }),
    fetch(`${instanceB.origin}/api/camera/rooms/${room.roomId}/signals`, {
      method: 'POST', headers: { Origin: instanceB.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken },
      body: JSON.stringify({ messages: [{ type: 'ice', gen: 1, clientId: 'c-2', payload: { candidate: 'candidate:2', sdpMid: '0', sdpMLineIndex: 0 } }] })
    })
  ]);
  assert.equal(p1.status, 200); assert.equal(p2.status, 200);
  // Trigger another write so the stale-ETag retry path is explicitly exercised on an existing box.
  const p3 = await fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: { Origin: instanceA.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken },
    body: JSON.stringify({ messages: [{ type: 'ice', gen: 1, clientId: 'c-3', payload: { candidate: 'candidate:3', sdpMid: '0', sdpMLineIndex: 0 } }] })
  });
  assert.equal(p3.status, 200);
  assert.equal(staleReadOnce, false);

  const polled = await (await fetch(`${instanceB.origin}/api/camera/rooms/${room.roomId}/signals?after=0`, {
    headers: { Cookie: instanceA.cookie, 'X-Camera-Role': 'host', 'X-Camera-Token': room.hostToken }
  })).json();
  assert.deepEqual(polled.messages.map(m => m.payload.candidate).sort(), ['candidate:1', 'candidate:2', 'candidate:3']);
  assert.ok(polled.messages.every(m => m.gen === 1));
  // Invalid generation number is rejected.
  assert.equal((await fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: { Origin: instanceA.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken },
    body: JSON.stringify({ messages: [{ type: 'ice', gen: -1, payload: null }] })
  })).status, 400);
});

test('WEBRTC_ICE_SERVERS defaults to public STUN, supports [] override, validates config and never leaks TURN credentials', async t => {
  assert.deepEqual(parseIceServers({}), DEFAULT_STUN_SERVERS.map(s => ({ urls: [...s.urls] })));
  assert.deepEqual(parseIceServers({ WEBRTC_ICE_SERVERS: '[]' }), []);
  assert.throws(() => parseIceServers({ WEBRTC_ICE_SERVERS: 'not-json' }), /valid JSON/);
  assert.throws(() => parseIceServers({ WEBRTC_ICE_SERVERS: '[{"urls":"https://bad.example"}]' }), /stun:|turn:/i);

  const defaultBooth = await booth(t, { iceServers: parseIceServers({}) });
  const defaultRoom = await (await fetch(`${defaultBooth.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: defaultBooth.origin, Cookie: defaultBooth.cookie } })).json();
  assert.equal(defaultRoom.hasStun, true);
  assert.equal(defaultRoom.hasTurn, false);
  assert.ok(defaultRoom.iceServers.length >= 1);

  const iceServers = parseIceServers({
    WEBRTC_ICE_SERVERS: JSON.stringify([
      { urls: 'stun:stun.example.org:3478' },
      { urls: 'turns:turn.example.org:5349', username: 'booth-user', credential: 'super-secret-turn-password' }
    ])
  });
  const b = await booth(t, { iceServers });
  const room = await (await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } })).json();
  assert.equal(room.hasStun, true);
  assert.equal(room.hasTurn, true);
  assert.equal(room.iceServers.length, 2);
  for (const staticPath of ['/camera.html', '/js/camera-sender.js', '/js/remote-camera.js', '/js/app.js']) {
    const body = await (await fetch(`${b.origin}${staticPath}`)).text();
    assert.doesNotMatch(body, /super-secret-turn-password/);
  }
});

test('real @vercel/blob SDK room creation, EEXIST retry, ttl fallback, ifMatch conflict, and structured Blob diagnostics', async t => {
  const prevApiUrl = process.env.VERCEL_BLOB_API_URL;
  const prevRetries = process.env.VERCEL_BLOB_RETRIES;
  const store = new Map();
  const requests = [];
  let etagSeq = 0;
  let faultHandler = null;
  const fakeToken = 'vercel_blob_rw_teststore123456_secretTokenValue999';

  const blobServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const routePath = parsedUrl.pathname.replace(/^\/+/, '');
      const pathname = parsedUrl.searchParams.get('pathname') || decodeURIComponent(routePath);
      requests.push({ method: req.method, pathname, headers: { ...req.headers } });

      if (faultHandler) {
        const handled = faultHandler({ req, res, pathname, bodyText });
        if (handled) return;
      }

      if (req.method === 'POST' && routePath === 'delete') {
        const { urls = [] } = JSON.parse(bodyText || '{}');
        for (const item of urls) store.delete(String(item).replace(/^\/+/, ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (req.method === 'PUT') {
        const allowOverwrite = req.headers['x-allow-overwrite'] !== '0';
        const ifMatch = req.headers['x-if-match'];
        const existing = store.get(pathname);
        if (!allowOverwrite && existing) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'bad_request', message: 'This blob already exists, use allowOverwrite: true' } }));
          return;
        }
        if (ifMatch && (!existing || existing.etag !== ifMatch)) {
          res.writeHead(412, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'precondition_failed', message: 'ETag mismatch' } }));
          return;
        }
        const etag = `"etag-${++etagSeq}"`;
        store.set(pathname, { data: JSON.parse(bodyText), etag });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          url: `https://teststore123456.private.blob.vercel-storage.com/${pathname}`,
          downloadUrl: `https://teststore123456.private.blob.vercel-storage.com/${pathname}?download=1`,
          pathname,
          contentType: req.headers['x-content-type'] || 'application/json',
          contentDisposition: 'inline',
          etag
        }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }));
    });
  });

  await new Promise(resolve => blobServer.listen(0, '127.0.0.1', resolve));
  const blobOrigin = `http://127.0.0.1:${blobServer.address().port}`;
  process.env.VERCEL_BLOB_API_URL = blobOrigin;
  process.env.VERCEL_BLOB_RETRIES = '0';
  t.after(async () => {
    if (prevApiUrl === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = prevApiUrl;
    if (prevRetries === undefined) delete process.env.VERCEL_BLOB_RETRIES;
    else process.env.VERCEL_BLOB_RETRIES = prevRetries;
    await new Promise(resolve => blobServer.close(resolve));
  });

  const realBlob = await blobStorage({ token: fakeToken, ttlMs: 86400000 });
  let staleReadOnce = false;
  let simulatePhotoSuspended = false;
  const storage = {
    ...realBlob,
    async readMetadata(id) {
      if (simulatePhotoSuspended) {
        throw Object.assign(new Error('Vercel Blob 저장소가 일시 정지되었어요.'), { status: 503, code: 'BLOB_STORE_SUSPENDED' });
      }
      return realBlob.readMetadata(id);
    },
    async readSignalDoc(key) {
      const entry = store.get(`signaling/${key}.json`);
      if (!entry) return null;
      if (staleReadOnce && key.endsWith('-box-sender')) {
        staleReadOnce = false;
        return { data: structuredClone(entry.data), etag: '"stale-etag"' };
      }
      return { data: structuredClone(entry.data), etag: entry.etag };
    }
  };

  const b = await booth(t, { storage, secret: 'real-blob-contract-secret-0123456789' });

  // 1) Normal room creation sends private, allowOverwrite=0, addRandomSuffix=0, ttlDays=1 on -meta.
  const createRes = await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(createRes.status, 201);
  const room = await createRes.json();
  const metaPut = requests.find(r => r.method === 'PUT' && r.pathname === `signaling/${room.roomId}-meta.json`);
  assert.ok(metaPut, 'expected real @vercel/blob PUT for room metadata');
  assert.equal(metaPut.headers['x-vercel-blob-access'], 'private');
  assert.equal(metaPut.headers['x-allow-overwrite'], '0');
  assert.equal(metaPut.headers['x-add-random-suffix'], '0');
  assert.equal(metaPut.headers['x-ttl-days'], '1');

  // 2) Join (-claim) and signal writes (-box-sender) omit x-ttl-days to save Hobby Advanced Ops, and handle real 412 ifMatch conflict retry.
  const senderToken = new URLSearchParams(new URL(room.senderUrl).hash.slice(1)).get('token');
  const joinRes = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: b.origin, 'X-Camera-Token': senderToken } });
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json();
  const claimPut = requests.find(r => r.method === 'PUT' && r.pathname === `signaling/${room.roomId}-claim.json`);
  assert.ok(claimPut);
  assert.equal(claimPut.headers['x-ttl-days'], undefined);

  const senderHeaders = { Origin: b.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken };
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: senderHeaders,
    body: JSON.stringify({ messages: [{ type: 'offer', gen: 1, clientId: 'o-1', payload: { type: 'offer', sdp: 'v=0\r\n' } }] })
  })).status, 200);
  const boxPut = requests.find(r => r.method === 'PUT' && r.pathname === `signaling/${room.roomId}-box-sender.json`);
  assert.ok(boxPut);
  assert.equal(boxPut.headers['x-ttl-days'], undefined);

  staleReadOnce = true;
  const conflictRetry = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: senderHeaders,
    body: JSON.stringify({ messages: [{ type: 'ice', gen: 1, clientId: 'i-1', payload: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }] })
  });
  assert.equal(conflictRetry.status, 200);
  assert.equal(staleReadOnce, false);

  // 3) Host close calls real @vercel/blob del() for mailboxes while keeping closed -meta for sender 410 CLOSED.
  assert.equal((await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/close`, {
    method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie, 'X-Camera-Role': 'host', 'X-Camera-Token': room.hostToken }
  })).status, 200);
  assert.equal(store.has(`signaling/${room.roomId}-box-sender.json`), false);
  const closedPoll = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals?after=0`, {
    headers: { 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken }
  });
  assert.equal(closedPoll.status, 410);
  assert.equal((await closedPoll.json()).code, 'CLOSED');

  // 4) EEXIST on first createRoom attempt (simulating dropped-response retry) retries with a fresh roomId and succeeds.
  let eexistOnce = true;
  faultHandler = ({ req, res }) => {
    if (req.method === 'PUT' && eexistOnce) {
      eexistOnce = false;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'bad_request', message: 'This blob already exists, use allowOverwrite: true' } }));
      return true;
    }
    return false;
  };
  const retriedRoom = await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(retriedRoom.status, 201);
  assert.equal(eexistOnce, false);

  // 5) Rejected x-ttl-days header automatically falls back without x-ttl-days and succeeds.
  let ttlRejected = false;
  faultHandler = ({ req, res }) => {
    if (req.method === 'PUT' && req.headers['x-ttl-days']) {
      ttlRejected = true;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'bad_request', message: 'Invalid x-ttl-days header' } }));
      return true;
    }
    return false;
  };
  const fallbackRoom = await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(fallbackRoom.status, 201);
  assert.equal(ttlRejected, true);

  // 6) Real @vercel/blob errors return operator-actionable status + safe codes without leaking secrets/tokens.
  const cases = [
    { apiStatus: 403, apiCode: 'store_suspended', apiMessage: 'Store suspended', expectStatus: 503, expectCode: 'BLOB_STORE_SUSPENDED' },
    { apiStatus: 429, apiCode: 'rate_limited', apiMessage: 'Rate limited', headers: { 'retry-after': '17' }, expectStatus: 429, expectCode: 'BLOB_RATE_LIMITED', expectRetryAfter: '17' },
    { apiStatus: 403, apiCode: 'forbidden', apiMessage: 'Access denied', expectStatus: 503, expectCode: 'BLOB_ACCESS_DENIED' },
    { apiStatus: 404, apiCode: 'store_not_found', apiMessage: 'Store not found', expectStatus: 503, expectCode: 'BLOB_STORE_NOT_FOUND' },
    { apiStatus: 503, apiCode: 'service_unavailable', apiMessage: 'Unavailable', expectStatus: 503, expectCode: 'BLOB_UNAVAILABLE' },
    { apiStatus: 400, apiCode: 'bad_request', apiMessage: 'Cannot use private access on a public store', expectStatus: 503, expectCode: 'BLOB_ACCESS_MODE_MISMATCH' }
  ];
  for (const c of cases) {
    faultHandler = ({ res }) => {
      res.writeHead(c.apiStatus, { 'content-type': 'application/json', ...(c.headers || {}) });
      res.end(JSON.stringify({ error: { code: c.apiCode, message: c.apiMessage } }));
      return true;
    };
    const response = await fetch(`${b.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
    assert.equal(response.status, c.expectStatus, `expected ${c.expectStatus} for ${c.apiCode}`);
    if (c.expectRetryAfter) assert.equal(response.headers.get('retry-after'), c.expectRetryAfter);
    const bodyText = await response.text();
    assert.doesNotMatch(bodyText, /secretTokenValue999|teststore123456|stack|at /i);
    const json = JSON.parse(bodyText);
    assert.equal(json.code, c.expectCode);
    assert.ok(typeof json.error === 'string' && json.error.length > 0);
  }
  faultHandler = null;

  // 7) Participant photo pickup hides internal Blob diagnostics behind a calm Korean message.
  simulatePhotoSuspended = true;
  const pickupRes = await fetch(`${b.origin}/api/photos/${'a'.repeat(64)}`);
  assert.equal(pickupRes.status, 503);
  const pickupJson = await pickupRes.json();
  assert.equal(pickupJson.code, undefined);
  assert.doesNotMatch(pickupJson.error, /Blob|Vercel|BLOB_/i);
  simulatePhotoSuspended = false;
});

test('Supabase free-tier backend handles signed direct media, atomic signaling, zero Blob calls, CSP scoping and diagnostics', async t => {
  const prevBlobApiUrl = process.env.VERCEL_BLOB_API_URL;
  let blobTrapHits = 0;
  const blobTrap = http.createServer((_req, res) => {
    blobTrapHits += 1;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'store_suspended', message: 'Should never be called in Supabase mode' } }));
  });
  await new Promise(resolve => blobTrap.listen(0, '127.0.0.1', resolve));
  process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${blobTrap.address().port}`;

  const photosTable = new Map();
  const signalsTable = new Map();
  const bucketObjects = new Map();
  const signedTokens = new Map();
  const seenRequests = [];
  let faultHandler = null;
  let tokenSeq = 0;

  const supabaseSecret = 'sb_secret_test_only_never_leak_987654321';
  const legacyJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig_test_only';

  const supabaseServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      seenRequests.push({ method: req.method, path: url.pathname, search: url.search, headers: { ...req.headers } });

      if (faultHandler && faultHandler({ req, res, url, rawBody })) return;

      // Signed direct browser upload (PUT /storage/v1/object/upload/sign/<bucket>/<path>?token=...)
      if (req.method === 'PUT' && url.pathname.startsWith('/storage/v1/object/upload/sign/photobooth/')) {
        const objectPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/upload/sign/photobooth/'.length));
        const token = url.searchParams.get('token');
        if (!token || signedTokens.get(token) !== objectPath) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid upload token' }));
          return;
        }
        bucketObjects.set(objectPath, { bytes: rawBody, contentType: req.headers['content-type'] || 'application/octet-stream' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Key: `photobooth/${objectPath}` }));
        return;
      }

      // All other endpoints require valid server key.
      const apikey = req.headers.apikey;
      const auth = req.headers.authorization;
      const validOpaque = apikey === supabaseSecret && !auth;
      const validLegacy = apikey === legacyJwt && auth === `Bearer ${legacyJwt}`;
      if (!validOpaque && !validLegacy) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid API key or unexpected Authorization header' }));
        return;
      }

      // Storage bucket check
      if (req.method === 'GET' && url.pathname === '/storage/v1/bucket/photobooth') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'photobooth', name: 'photobooth', public: false }));
        return;
      }

      // Storage create signed upload URL
      if (req.method === 'POST' && url.pathname.startsWith('/storage/v1/object/upload/sign/photobooth/')) {
        const objectPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/upload/sign/photobooth/'.length));
        const token = `signed-tok-${++tokenSeq}`;
        signedTokens.set(token, objectPath);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          url: `/object/upload/sign/photobooth/${objectPath}?token=${token}`,
          token
        }));
        return;
      }

      // Storage authenticated object read
      if (req.method === 'GET' && url.pathname.startsWith('/storage/v1/object/authenticated/photobooth/')) {
        const objectPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/authenticated/photobooth/'.length));
        const obj = bucketObjects.get(objectPath);
        if (!obj) {
          // Real Supabase Storage often returns HTTP 400 with statusCode "404".
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': obj.contentType, 'content-length': String(obj.bytes.length) });
        res.end(obj.bytes);
        return;
      }

      // Storage direct server upload
      if (req.method === 'POST' && url.pathname.startsWith('/storage/v1/object/photobooth/')) {
        const objectPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/photobooth/'.length));
        bucketObjects.set(objectPath, { bytes: rawBody, contentType: req.headers['content-type'] || 'application/octet-stream' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Key: `photobooth/${objectPath}` }));
        return;
      }

      // Storage batch delete
      if (req.method === 'DELETE' && url.pathname === '/storage/v1/object/photobooth') {
        const { prefixes = [] } = JSON.parse(rawBody.toString('utf8') || '{}');
        for (const prefix of prefixes) bucketObjects.delete(prefix);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }

      // PostgREST booth_photos
      if (url.pathname === '/rest/v1/booth_photos') {
        if (req.method === 'GET') {
          const idEq = url.searchParams.get('id');
          const expLte = url.searchParams.get('expires_at');
          let rows = [...photosTable.values()];
          if (idEq?.startsWith('eq.')) rows = rows.filter(r => r.id === idEq.slice(3));
          if (expLte?.startsWith('lte.')) rows = rows.filter(r => r.expires_at <= Number(expLte.slice(4)));
          const limit = Number(url.searchParams.get('limit') || 100);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(rows.slice(0, limit)));
          return;
        }
        if (req.method === 'POST') {
          const row = JSON.parse(rawBody.toString('utf8'));
          photosTable.set(row.id, row);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end('');
          return;
        }
        if (req.method === 'DELETE') {
          const idEq = url.searchParams.get('id');
          if (idEq?.startsWith('eq.')) photosTable.delete(idEq.slice(3));
          else if (idEq?.startsWith('in.(')) {
            for (const id of idEq.slice(4, -1).split(',')) photosTable.delete(id);
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }

      // PostgREST booth_signals
      if (url.pathname === '/rest/v1/booth_signals') {
        if (req.method === 'GET') {
          const keyEq = url.searchParams.get('key');
          let rows = [...signalsTable.values()];
          if (keyEq?.startsWith('eq.')) rows = rows.filter(r => r.key === keyEq.slice(3));
          const limit = Number(url.searchParams.get('limit') || 100);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(rows.slice(0, limit)));
          return;
        }
        if (req.method === 'POST') {
          const row = JSON.parse(rawBody.toString('utf8'));
          const prefer = String(req.headers.prefer || '');
          const isUpsert = prefer.includes('resolution=merge-duplicates');
          if (!isUpsert && signalsTable.has(row.key)) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: '23505', message: 'duplicate key value violates unique constraint' }));
            return;
          }
          signalsTable.set(row.key, row);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end('');
          return;
        }
        if (req.method === 'PATCH') {
          const key = url.searchParams.get('key')?.slice(3);
          const expectedEtag = url.searchParams.get('etag')?.slice(3);
          const patch = JSON.parse(rawBody.toString('utf8'));
          const existing = signalsTable.get(key);
          if (!existing || (expectedEtag && existing.etag !== expectedEtag)) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify([]));
            return;
          }
          const updated = { ...existing, ...patch };
          signalsTable.set(key, updated);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([updated]));
          return;
        }
        if (req.method === 'DELETE') {
          const keyFilter = url.searchParams.get('key');
          const expLte = url.searchParams.get('expires_at');
          if (keyFilter?.startsWith('in.(')) {
            for (const k of keyFilter.slice(4, -1).split(',')) signalsTable.delete(k);
          } else if (expLte?.startsWith('lte.')) {
            const cutoff = Number(expLte.slice(4));
            for (const [k, v] of signalsTable) if (v.expires_at <= cutoff) signalsTable.delete(k);
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not found' }));
    });
  });

  await new Promise(resolve => supabaseServer.listen(0, '127.0.0.1', resolve));
  const supabaseOrigin = `http://127.0.0.1:${supabaseServer.address().port}`;
  t.after(async () => {
    if (prevBlobApiUrl === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = prevBlobApiUrl;
    await new Promise(resolve => supabaseServer.close(resolve));
    await new Promise(resolve => blobTrap.close(resolve));
  });

  // Publishable key must be rejected immediately.
  await assert.rejects(
    supabaseStorage({ url: supabaseOrigin, key: 'sb_publishable_not_allowed' }),
    /server-only secret key/i
  );

  // selectCloudStorage chooses Supabase even when a suspended BLOB_READ_WRITE_TOKEN is still set.
  const storage = await selectCloudStorage({
    SUPABASE_URL: supabaseOrigin,
    SUPABASE_SECRET_KEY: supabaseSecret,
    BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_suspendedstore_shouldneverbeused'
  });
  assert.equal(storage.mode, 'supabase');
  assert.equal(storage.connectOrigin, supabaseOrigin);

  // Also verify legacy JWT key works cleanly (sends both apikey and Authorization: Bearer).
  const legacyStorage = await supabaseStorage({ url: supabaseOrigin, key: legacyJwt });
  assert.deepEqual(await legacyStorage.healthCheck(), { ok: true, mode: 'supabase', migration002Applied: true });

  const shared = { storage, secret: 'supabase-free-tier-secret-0123456789' };
  const instanceA = await booth(t, shared);
  const instanceB = await booth(t, shared);

  // CSP connect-src is narrowly scoped to the exact Supabase origin and excludes Blob origins.
  const homeRes = await fetch(`${instanceA.origin}/`);
  const csp = homeRes.headers.get('content-security-policy') || '';
  assert.match(csp, new RegExp(`connect-src 'self' ${supabaseOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(csp, /blob\.vercel-storage\.com/);

  // Session + healthz + /api/blob-upload disabled in Supabase mode.
  const sess = await (await fetch(`${instanceA.origin}/api/session`, { headers: { Cookie: instanceA.cookie } })).json();
  assert.equal(sess.uploadMode, 'supabase');
  assert.deepEqual(await (await fetch(`${instanceA.origin}/healthz`)).json(), { ok: true, mode: 'supabase' });
  const deepHealth = await (await fetch(`${instanceA.origin}/healthz?deep=1`)).json();
  assert.equal(deepHealth.ok, true);
  assert.equal(deepHealth.mode, 'supabase');
  assert.equal(deepHealth.migration002Applied, true);
  assert.equal((await fetch(`${instanceA.origin}/api/blob-upload`, { method: 'POST', headers: { Origin: instanceA.origin, Cookie: instanceA.cookie } })).status, 404);

  // Direct signed photo upload -> complete -> QR pickup -> PNG download across stateless instances.
  const uploadId = 'supabase-photo-upload-0001';
  const authJson = { Origin: instanceA.origin, Cookie: instanceA.cookie, 'Content-Type': 'application/json' };
  const prepPhoto = await (await fetch(`${instanceA.origin}/api/photos/prepare`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true }) })).json();
  assert.ok(prepPhoto.uploadUrl.startsWith(supabaseOrigin));
  assert.equal(prepPhoto.existing, null);

  // Invalid PNG is rejected and deleted.
  assert.equal((await fetch(prepPhoto.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png', 'x-upsert': 'true' }, body: Buffer.from('not-a-png') })).status, 200);
  assert.equal((await fetch(`${instanceA.origin}/api/photos/complete`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true }) })).status, 400);
  assert.equal(bucketObjects.has(prepPhoto.pathname), false);

  // Valid PNG succeeds and is retrievable from instanceB.
  const validPng = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  assert.equal((await fetch(prepPhoto.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png', 'x-upsert': 'true' }, body: validPng })).status, 200);
  const donePhotoRes = await fetch(`${instanceA.origin}/api/photos/complete`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true }) });
  assert.equal(donePhotoRes.status, 201);
  const donePhoto = await donePhotoRes.json();
  const photoId = donePhoto.url.split('/').at(-1);

  // Prepare retry returns existing photo without generating a new signed URL.
  const prepRetry = await (await fetch(`${instanceA.origin}/api/photos/prepare`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId }) })).json();
  assert.equal(prepRetry.existing.url, donePhoto.url);
  assert.equal(prepRetry.uploadUrl, undefined);

  const pickupImg = await fetch(`${instanceB.origin}/p/${photoId}/image?download=1`);
  assert.equal(pickupImg.status, 200);
  assert.deepEqual(Buffer.from(await pickupImg.arrayBuffer()), validPng);

  // Direct signed video upload -> invalid video rejected -> valid MP4 succeeds -> Safari 206/416 range.
  const prepVid = await (await fetch(`${instanceA.origin}/api/videos/prepare`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, contentType: 'video/mp4' }) })).json();
  assert.ok(prepVid.uploadUrl.startsWith(supabaseOrigin));
  await fetch(prepVid.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'x-upsert': 'true' }, body: Buffer.from('bad-video') });
  assert.equal((await fetch(`${instanceA.origin}/api/videos/complete`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, contentType: 'video/mp4' }) })).status, 400);
  assert.equal(bucketObjects.has(prepVid.pathname), false);
  assert.equal(bucketObjects.has(prepPhoto.pathname), true);

  const mp4 = Buffer.alloc(128); mp4.write('ftyp', 4); mp4.write('isom', 8);
  await fetch(prepVid.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'x-upsert': 'true' }, body: mp4 });
  assert.equal((await fetch(`${instanceA.origin}/api/videos/complete`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, contentType: 'video/mp4' }) })).status, 201);
  const rangeRes = await fetch(`${instanceB.origin}/p/${photoId}/video`, { headers: { Range: 'bytes=4-11' } });
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4.subarray(4, 12));
  assert.equal((await fetch(`${instanceB.origin}/p/${photoId}/video`, { headers: { Range: 'bytes=500-' } })).status, 416);

  // Cross-instance stateless atomic signaling with stale-ETag OCC retry.
  const roomRes = await fetch(`${instanceA.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: instanceA.origin, Cookie: instanceA.cookie } });
  assert.equal(roomRes.status, 201);
  const room = await roomRes.json();
  const senderToken = new URLSearchParams(new URL(room.senderUrl).hash.slice(1)).get('token');
  const joinRes = await fetch(`${instanceB.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: instanceB.origin, 'X-Camera-Token': senderToken } });
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json();
  assert.equal((await fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/join`, { method: 'POST', headers: { Origin: instanceA.origin, 'X-Camera-Token': senderToken } })).status, 409);

  const senderHeaders = { Origin: instanceA.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': joined.senderSessionToken };
  assert.equal((await fetch(`${instanceA.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: senderHeaders,
    body: JSON.stringify({ messages: [{ type: 'offer', gen: 1, clientId: 's-1', payload: { type: 'offer', sdp: 'v=0\r\n' } }] })
  })).status, 200);
  // Inject a single stale-ETag conflict on PATCH so PostgREST OCC returns [] -> retry succeeds.
  let forceConflictOnce = true;
  faultHandler = ({ req, res, url }) => {
    if (req.method === 'PATCH' && url.pathname === '/rest/v1/booth_signals' && forceConflictOnce) {
      forceConflictOnce = false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([]));
      return true;
    }
    return false;
  };
  const occRes = await fetch(`${instanceB.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST', headers: { ...senderHeaders, Origin: instanceB.origin },
    body: JSON.stringify({ messages: [{ type: 'ice', gen: 1, clientId: 's-2', payload: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }] })
  });
  assert.equal(occRes.status, 200);
  assert.equal(forceConflictOnce, false);
  faultHandler = null;

  // Bounded expiration cleanup deletes expired photo + storage objects + expired signals.
  photosTable.get(photoId).expires_at = Date.now() - 1000;
  signalsTable.get(`${room.roomId}-meta`).expires_at = Date.now() - 1000;
  const purged = await storage.cleanupExpired({ now: Date.now(), limit: 50 });
  assert.equal(purged.purgedPhotos, 1);
  assert.equal(photosTable.has(photoId), false);
  assert.equal(bucketObjects.has(prepPhoto.pathname), false);
  assert.equal(bucketObjects.has(prepVid.pathname), false);
  assert.equal(signalsTable.has(`${room.roomId}-meta`), false);

  // Structured Supabase errors never leak secret keys, and participant pickup hides internals.
  const errorCases = [
    { status: 404, body: { code: 'PGRST205', message: 'Could not find the table booth_signals' }, expectStatus: 503, expectCode: 'SUPABASE_SETUP_REQUIRED' },
    { status: 401, body: { message: 'Invalid API key' }, expectStatus: 503, expectCode: 'SUPABASE_ACCESS_DENIED' },
    { status: 429, headers: { 'retry-after': '12' }, body: { message: 'Too many requests' }, expectStatus: 429, expectCode: 'SUPABASE_RATE_LIMITED', expectRetryAfter: '12' },
    { status: 503, body: { message: 'Project paused' }, expectStatus: 503, expectCode: 'SUPABASE_UNAVAILABLE' }
  ];
  for (const c of errorCases) {
    faultHandler = ({ res }) => {
      res.writeHead(c.status, { 'content-type': 'application/json', ...(c.headers || {}) });
      res.end(JSON.stringify(c.body));
      return true;
    };
    const r = await fetch(`${instanceA.origin}/api/camera/rooms`, { method: 'POST', headers: { Origin: instanceA.origin, Cookie: instanceA.cookie } });
    assert.equal(r.status, c.expectStatus);
    if (c.expectRetryAfter) assert.equal(r.headers.get('retry-after'), c.expectRetryAfter);
    const text = await r.text();
    assert.doesNotMatch(text, new RegExp(supabaseSecret));
    assert.equal(JSON.parse(text).code, c.expectCode);
  }
  // Participant route redacts Supabase internals on 503.
  const pickup503 = await fetch(`${instanceA.origin}/api/photos/${'b'.repeat(64)}`);
  assert.equal(pickup503.status, 503);
  const pickup503Json = await pickup503.json();
  assert.equal(pickup503Json.code, undefined);
  assert.doesNotMatch(pickup503Json.error, /Supabase|SUPABASE_/i);
  faultHandler = null;

  // Confirm ZERO Vercel Blob requests were ever made throughout the entire Supabase run!
  assert.equal(blobTrapHits, 0, 'Supabase mode must make ZERO @vercel/blob calls');
});

function createMockDriveWireServer() {
  const files = new Map();
  const resumableSessions = new Map();
  let idSeq = 0;
  let tokenCount = 0;
  let failUploads = false;
  let rateLimitOnce = false;
  let expireTokenOnce = false;
  let quota = { limit: String(15 * 1024 ** 3), usage: String(13 * 1024 ** 3), usageInDrive: String(12 * 1024 ** 3), usageInDriveTrash: '0' };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (url.pathname === '/oauth/token') {
        tokenCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: `drive-tok-${tokenCount}`, expires_in: 3600 }));
        return;
      }

      if (req.method === 'PUT' && url.pathname.startsWith('/resumable/')) {
        const sid = url.pathname.slice('/resumable/'.length);
        const session = resumableSessions.get(sid);
        if (!session) { res.writeHead(404); res.end(); return; }
        const fileId = `drivefile_${String(++idSeq).padStart(8, '0')}`;
        files.set(fileId, { id: fileId, name: session.name, mimeType: session.contentType, bytes: raw, appProperties: session.appProperties || {} });
        resumableSessions.delete(sid);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: fileId, size: String(raw.length) }));
        return;
      }

      if (!String(req.headers.authorization || '').startsWith('Bearer drive-tok-')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
        return;
      }
      if (expireTokenOnce) {
        expireTokenOnce = false;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Expired token' } }));
        return;
      }
      if (rateLimitOnce) {
        rateLimitOnce = false;
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }], message: 'Rate limit' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/drive/v3/about') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ storageQuota: quota }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') || '';
        const keyMatch = /value='([^']+)'/.exec(q);
        if (keyMatch) {
          const found = [...files.values()].filter(f => f.appProperties?.boothKey === keyMatch[1]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ files: found.map(f => ({ id: f.id, size: String(f.bytes.length) })) }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ files: [{ id: 'day_folder_0001' }] }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/drive/v3/files') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'day_folder_0001' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/upload/drive/v3/files') {
        if (failUploads) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Temporary Drive failure' } }));
          return;
        }
        if (url.searchParams.get('uploadType') === 'resumable') {
          const meta = JSON.parse(raw.toString('utf8'));
          const sid = `sess-${++idSeq}`;
          resumableSessions.set(sid, {
            name: meta.name,
            appProperties: meta.appProperties,
            contentType: req.headers['x-upload-content-type'] || 'application/octet-stream'
          });
          const origin = `http://127.0.0.1:${server.address().port}`;
          res.writeHead(200, { Location: `${origin}/resumable/${sid}` });
          res.end();
          return;
        }
        // Multipart upload parsing
        const ct = String(req.headers['content-type'] || '');
        const bMatch = /boundary=([^\s;]+)/.exec(ct);
        const boundary = `--${bMatch[1]}`;
        const firstSep = raw.indexOf('\r\n\r\n');
        const nextBoundary = raw.indexOf(`\r\n${boundary}`, firstSep);
        const meta = JSON.parse(raw.subarray(firstSep + 4, nextBoundary).toString('utf8'));
        const secondHeaderEnd = raw.indexOf('\r\n\r\n', nextBoundary);
        const endBoundary = raw.lastIndexOf(`\r\n${boundary}--`);
        const fileBytes = raw.subarray(secondHeaderEnd + 4, endBoundary);
        const mediaCtMatch = /Content-Type:\s*([^\r\n]+)/i.exec(raw.subarray(nextBoundary, secondHeaderEnd).toString('utf8'));
        const fileId = `drivefile_${String(++idSeq).padStart(8, '0')}`;
        files.set(fileId, {
          id: fileId,
          name: meta.name,
          mimeType: mediaCtMatch?.[1]?.trim() || 'application/octet-stream',
          bytes: Buffer.from(fileBytes),
          appProperties: meta.appProperties || {}
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: fileId, size: String(fileBytes.length) }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
        const fileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
        const item = files.get(fileId);
        if (!item) { res.writeHead(404); res.end(); return; }
        if (url.searchParams.get('alt') === 'media') {
          const range = req.headers.range;
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            const start = match?.[1] ? Number(match[1]) : 0;
            const end = match?.[2] ? Math.min(Number(match[2]), item.bytes.length - 1) : item.bytes.length - 1;
            if (!match || start >= item.bytes.length || start > end) {
              res.writeHead(416, { 'content-range': `bytes */${item.bytes.length}` });
              res.end();
              return;
            }
            const slice = item.bytes.subarray(start, end + 1);
            res.writeHead(206, {
              'content-type': item.mimeType,
              'content-range': `bytes ${start}-${end}/${item.bytes.length}`,
              'content-length': String(slice.length),
              'accept-ranges': 'bytes'
            });
            res.end(slice);
            return;
          }
          res.writeHead(200, { 'content-type': item.mimeType, 'content-length': String(item.bytes.length), 'accept-ranges': 'bytes' });
          res.end(item.bytes);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: item.id, size: String(item.bytes.length), mimeType: item.mimeType }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  return {
    server,
    files,
    get tokenCount() { return tokenCount; },
    set failUploads(v) { failUploads = v; },
    set rateLimitOnce(v) { rateLimitOnce = v; },
    set expireTokenOnce(v) { expireTokenOnce = v; },
    set quota(v) { quota = v; }
  };
}

test('Google Drive primary archive preserves staging on failure, deletes staging only after confirmed Drive ID, streams Range/HEAD, never deletes Drive on 24h expiry, and exposes ops stats', async t => {
  const mockDriveSrv = createMockDriveWireServer();
  await new Promise(resolve => mockDriveSrv.server.listen(0, '127.0.0.1', resolve));
  const driveOrigin = `http://127.0.0.1:${mockDriveSrv.server.address().port}`;
  t.after(() => new Promise(resolve => mockDriveSrv.server.close(resolve)));

  const driveClient = createDriveBackup({
    env: driveEnv,
    oauthUrl: `${driveOrigin}/oauth/token`,
    apiOrigin: driveOrigin,
    retryDelay: async () => {}
  });

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-drive-primary-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const baseStorage = await fileStorage(dataDir);
  const events = [];
  const tracedStorage = {
    ...baseStorage,
    async saveMetadata(id, meta) {
      if (meta.photoStorage === 'drive' && meta.photoDriveId) events.push(`meta-drive:${meta.photoDriveId}`);
      return baseStorage.saveMetadata(id, meta);
    },
    async removeStagingObject(objPath) {
      events.push(`remove-staging:${objPath}`);
      return baseStorage.removeStagingObject(objPath);
    }
  };

  const bgJobs = [];
  const b = await booth(t, {
    storage: tracedStorage,
    driveBackup: driveClient,
    primaryMediaStorage: 'drive',
    scheduleBackground: job => bgJobs.push(job)
  });

  // 1) Initial Drive failure retains staging file intact, marks failed, and serves staging fallback cleanly.
  mockDriveSrv.failUploads = true;
  const uploadId = 'drive-primary-team-0001';
  const photoRes = await b.upload(uploadId, { headers: { 'X-Expect-Video': '1' } });
  assert.equal(photoRes.status, 201);
  const photo = await photoRes.json();
  const id = photo.url.split('/').at(-1);
  await Promise.all(bgJobs.splice(0));

  const failedMeta = await tracedStorage.readMetadata(id);
  assert.equal(failedMeta.archiveStatus, 'failed');
  assert.equal(failedMeta.photoStorage, 'file');
  assert.ok(await tracedStorage.readImage(id), 'staging PNG must remain intact after Drive failure');
  assert.equal((await fetch(`${b.origin}/p/${id}/image`)).status, 200, 'staging fallback must still serve photo');

  // Upload video too while Drive is failing.
  const mp4 = Buffer.alloc(128); mp4.write('ftyp', 4); mp4.write('isom', 8);
  assert.equal((await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: b.cookie, 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId },
    body: mp4
  })).status, 201);
  await Promise.all(bgJobs.splice(0));

  // Unauthenticated /api/ops/stats is rejected (401).
  assert.equal((await fetch(`${b.origin}/api/ops/stats`)).status, 401);

  // Paired /api/ops/stats shows failed archive backlog + Drive low-quota warning (<15% left: 2GB/15GB).
  const opsBefore = await (await fetch(`${b.origin}/api/ops/stats`, { headers: { Cookie: b.cookie } })).json();
  assert.equal(opsBefore.failedArchiveCount, 1);
  assert.equal(opsBefore.todayTeams, 1);
  assert.ok(opsBefore.totalFinalPhotoBytes > 0);
  assert.equal(opsBefore.totalFinalVideoBytes, 128);
  assert.equal(opsBefore.driveQuota.remaining, 2 * 1024 ** 3);
  assert.ok(opsBefore.warnings.some(w => w.code === 'ARCHIVE_FAILED_BACKLOG'));
  assert.ok(opsBefore.warnings.some(w => w.code === 'DRIVE_QUOTA_LOW'));

  // 2) Recover Drive (with 401 refresh + 403 rateLimit retry) and trigger operator retry.
  mockDriveSrv.failUploads = false;
  mockDriveSrv.expireTokenOnce = true;
  mockDriveSrv.rateLimitOnce = true;
  const retryRes = await fetch(`${b.origin}/api/ops/retry-archives`, { method: 'POST', headers: { Origin: b.origin, Cookie: b.cookie } });
  assert.equal(retryRes.status, 200);
  assert.deepEqual(await retryRes.json(), { attempted: 1, archived: 1, failed: 0 });
  assert.ok(mockDriveSrv.tokenCount >= 2, '401 must trigger OAuth token refresh');

  // Verify strict ordering: confirmed Drive ID persisted BEFORE temporary staging removal.
  const metaIdx = events.findIndex(e => e.startsWith('meta-drive:'));
  const removeIdx = events.findIndex(e => e.startsWith('remove-staging:photos/'));
  assert.ok(metaIdx >= 0 && removeIdx > metaIdx, `Expected meta-drive before remove-staging, got ${JSON.stringify(events)}`);
  assert.equal(await tracedStorage.readImage(id), null, 'staging PNG deleted after Drive archive');
  assert.equal(await tracedStorage.readVideo(id, 'video/mp4'), null, 'staging MP4 deleted after Drive archive');
  assert.equal(mockDriveSrv.files.size, 2, 'photo and timelapse archived in Drive');

  // 3) Participant /api/photos/:id never leaks Drive IDs or internal archive fields.
  const publicMeta = await (await fetch(`${b.origin}/api/photos/${id}`)).json();
  assert.equal(publicMeta.photoDriveId, undefined);
  assert.equal(publicMeta.videoDriveId, undefined);
  assert.equal(publicMeta.archiveStatus, undefined);

  // 4) Streaming Drive download + HEAD + Range 206/416 work privately through server proxy.
  const headVid = await fetch(`${b.origin}/p/${id}/video`, { method: 'HEAD' });
  assert.equal(headVid.status, 200);
  assert.equal(headVid.headers.get('content-length'), '128');
  assert.equal(headVid.headers.get('accept-ranges'), 'bytes');

  const partialVid = await fetch(`${b.origin}/p/${id}/video`, { headers: { Range: 'bytes=4-11' } });
  assert.equal(partialVid.status, 206);
  assert.equal(partialVid.headers.get('content-range'), 'bytes 4-11/128');
  assert.deepEqual(Buffer.from(await partialVid.arrayBuffer()), mp4.subarray(4, 12));
  assert.equal((await fetch(`${b.origin}/p/${id}/video`, { headers: { Range: 'bytes=500-' } })).status, 416);

  const imgStream = await fetch(`${b.origin}/p/${id}/image?download=1`);
  assert.equal(imgStream.status, 200);
  assert.match(imgStream.headers.get('content-disposition'), /^attachment; filename="our-four-moments-\d{8}-\d{4}\.png"$/);
  const expectedPng = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  assert.deepEqual(Buffer.from(await imgStream.arrayBuffer()), expectedPng);

  // 5) 24h link expiration blocks access and deletes local metadata ONLY — NEVER deletes Drive originals!
  const archivedMeta = await tracedStorage.readMetadata(id);
  await tracedStorage.saveMetadata(id, { ...archivedMeta, expiresAt: Date.now() - 1000 });
  assert.equal((await fetch(`${b.origin}/p/${id}/image`)).status, 404);
  assert.equal((await fetch(`${b.origin}/api/photos/${id}`)).status, 404);
  assert.equal(mockDriveSrv.files.size, 2, 'historical Google Drive copies must NEVER be deleted on 24h link expiry');

  // 6) Drive-primary configured WITHOUT Drive OAuth honestly reports DRIVE_CONFIG_MISSING on /healthz?deep=1 and retains staging.
  const missingDriveBooth = await booth(t, { primaryMediaStorage: 'drive', driveBackup: createDriveBackup({ env: {} }) });
  const deep503 = await fetch(`${missingDriveBooth.origin}/healthz?deep=1`);
  assert.equal(deep503.status, 503);
  assert.equal((await deep503.json()).code, 'DRIVE_CONFIG_MISSING');
  const opsMissing = await (await fetch(`${missingDriveBooth.origin}/api/ops/stats`, { headers: { Cookie: missingDriveBooth.cookie } })).json();
  assert.ok(opsMissing.warnings.some(w => w.code === 'DRIVE_CONFIG_MISSING'));
});

test('Supabase 001-only schema gracefully falls back without crashing and migration 002 SQL is additive/idempotent', async t => {
  const sql002 = await readFile(new URL('../supabase/migrations/002_drive_archive_ops.sql', import.meta.url), 'utf8');
  assert.match(sql002, /ADD COLUMN IF NOT EXISTS photo_bytes/i);
  assert.match(sql002, /ADD COLUMN IF NOT EXISTS photo_drive_id/i);
  assert.match(sql002, /CREATE INDEX IF NOT EXISTS/i);
  assert.match(sql002, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql002, /REVOKE ALL ON TABLE public\.booth_photos FROM PUBLIC, anon, authenticated/i);

  const photos = new Map();
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/storage/v1/bucket/photobooth') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'photobooth', public: false }));
        return;
      }
      if (url.pathname === '/rest/v1/booth_signals') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      if (url.pathname === '/rest/v1/booth_photos') {
        const select = url.searchParams.get('select') || '';
        if (req.method === 'GET' && /archive_status|photo_bytes/.test(select)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: '42703', message: 'column booth_photos.archive_status does not exist' }));
          return;
        }
        if (req.method === 'POST') {
          const row = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if ('archive_status' in row || 'photo_bytes' in row) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'PGRST204', message: "Could not find the 'photo_bytes' column of 'booth_photos'" }));
            return;
          }
          photos.set(row.id, row);
          res.writeHead(201); res.end(); return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([...photos.values()]));
          return;
        }
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => new Promise(resolve => srv.close(resolve)));

  const storage = await supabaseStorage({ url: origin, key: 'sb_secret_compat_001_only_test' });
  const b = await booth(t, { storage });
  const deep = await (await fetch(`${b.origin}/healthz?deep=1`)).json();
  assert.equal(deep.ok, true);
  assert.equal(deep.migration002Applied, false);

  await storage.saveMetadata('d'.repeat(64), { createdAt: Date.now(), expiresAt: Date.now() + 86400000, width: 600, height: 1800, videoStatus: 'none', photoBytes: 1234 });
  const loaded = await storage.readMetadata('d'.repeat(64));
  assert.equal(loaded.width, 600);

  const ops = await (await fetch(`${b.origin}/api/ops/stats`, { headers: { Cookie: b.cookie } })).json();
  assert.equal(ops.migration002Applied, false);
  assert.equal(ops.todayTeams, 1);
  assert.ok(ops.warnings.some(w => w.code === 'MIGRATION_002_PENDING'));
});

test('Cloudflare Workers free media gateway enforces HMAC/CORS/validation and streams Drive uploads/downloads with zero large bytes through Vercel', async t => {
  resetGatewayTokenCacheForTests();
  const mockDriveSrv = createMockDriveWireServer();
  await new Promise(resolve => mockDriveSrv.server.listen(0, '127.0.0.1', resolve));
  const driveOrigin = `http://127.0.0.1:${mockDriveSrv.server.address().port}`;
  t.after(() => new Promise(resolve => mockDriveSrv.server.close(resolve)));

  const gatewaySecret = 'gateway-shared-hmac-secret-at-least-32-chars-0001';
  const gatewayHandler = createGatewayHandler({ fetchImpl: globalThis.fetch });
  let allowedOrigin = '';

  // Host the real Cloudflare Worker handler behind a local Node HTTP bridge for real browser/fetch wire testing.
  const workerEnv = () => ({
    ALLOWED_ORIGIN: allowedOrigin,
    MEDIA_GATEWAY_SECRET: gatewaySecret,
    GOOGLE_CLIENT_ID: driveEnv.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: driveEnv.GOOGLE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN: driveEnv.GOOGLE_REFRESH_TOKEN,
    GOOGLE_DRIVE_FOLDER_ID: driveEnv.GOOGLE_DRIVE_FOLDER_ID,
    GOOGLE_OAUTH_URL: `${driveOrigin}/oauth/token`,
    DRIVE_API_ORIGIN: driveOrigin
  });
  const gatewayServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1:${gatewayServer.address().port}${req.url}`;
    const webReq = new Request(url, { method: req.method, headers: req.headers, body });
    const webRes = await gatewayHandler(webReq, workerEnv());
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    if (webRes.body) {
      await pipeline(Readable.fromWeb(webRes.body), res);
    } else {
      res.end();
    }
  });
  await new Promise(resolve => gatewayServer.listen(0, '127.0.0.1', resolve));
  const gatewayOrigin = `http://127.0.0.1:${gatewayServer.address().port}`;
  t.after(() => new Promise(resolve => gatewayServer.close(resolve)));

  const driveClient = createDriveBackup({
    env: driveEnv,
    oauthUrl: `${driveOrigin}/oauth/token`,
    apiOrigin: driveOrigin,
    retryDelay: async () => {}
  });
  const gatewayClient = createMediaGatewayClient({ url: gatewayOrigin, secret: gatewaySecret });
  const b = await booth(t, {
    driveBackup: driveClient,
    mediaGateway: gatewayClient,
    primaryMediaStorage: 'drive'
  });
  allowedOrigin = b.origin;

  // CSP includes exact gateway origin.
  const csp = (await fetch(`${b.origin}/`)).headers.get('content-security-policy') || '';
  assert.match(csp, new RegExp(`connect-src 'self' ${gatewayOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // CORS preflight allows operating origin and rejects unrelated origin.
  const okCors = await fetch(`${gatewayOrigin}/upload`, { method: 'OPTIONS', headers: { Origin: b.origin } });
  assert.equal(okCors.status, 204);
  assert.equal(okCors.headers.get('access-control-allow-origin'), b.origin);
  assert.equal((await fetch(`${gatewayOrigin}/upload`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } })).status, 403);

  // Tampered or missing capability rejected (401).
  assert.equal((await fetch(`${gatewayOrigin}/media?cap=bad.token`)).status, 401);

  // Direct Worker -> Drive upload flow (ZERO photo/video bytes touch Vercel!).
  const authJson = { Origin: b.origin, Cookie: b.cookie, 'Content-Type': 'application/json' };
  const uploadId = 'gateway-direct-drive-0001';
  const prep = await (await fetch(`${b.origin}/api/photos/prepare`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true }) })).json();
  assert.equal(prep.via, 'gateway');
  assert.ok(prep.uploadUrl.startsWith(gatewayOrigin));

  // Wrong endpoint for upload cap returns 403.
  const capParam = new URL(prep.uploadUrl).searchParams.get('cap');
  assert.equal((await fetch(`${gatewayOrigin}/media?cap=${encodeURIComponent(capParam)}`)).status, 403);

  // Invalid PNG dimensions rejected at Worker before hitting Drive.
  const badPng = PNG.sync.write(new PNG({ width: 100, height: 100 }));
  assert.equal((await fetch(prep.uploadUrl, { method: 'PUT', headers: { Origin: b.origin, 'Content-Type': 'image/png' }, body: badPng })).status, 400);
  assert.equal(mockDriveSrv.files.size, 0);

  // Valid PNG streams directly through Worker -> Drive resumable upload and returns HMAC receipt.
  const validPng = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  const putPhotoRes = await fetch(prep.uploadUrl, { method: 'PUT', headers: { Origin: b.origin, 'Content-Type': 'image/png' }, body: validPng });
  assert.equal(putPhotoRes.status, 200);
  const putPhoto = await putPhotoRes.json();
  assert.ok(putPhoto.receipt);
  assert.equal(putPhoto.width, 600);
  assert.equal(putPhoto.height, 1800);

  // Tampered receipt rejected by Vercel /complete (400).
  assert.equal((await fetch(`${b.origin}/api/photos/complete`, {
    method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true, receipt: `${putPhoto.receipt}x` })
  })).status, 400);

  // Valid receipt completes photo on Vercel without Vercel reading or holding the PNG binary!
  const donePhotoRes = await fetch(`${b.origin}/api/photos/complete`, {
    method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, expectVideo: true, receipt: putPhoto.receipt })
  });
  assert.equal(donePhotoRes.status, 201);
  const donePhoto = await donePhotoRes.json();
  const photoId = donePhoto.url.split('/').at(-1);

  // Direct Worker -> Drive video upload + receipt completion.
  const prepVid = await (await fetch(`${b.origin}/api/videos/prepare`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, contentType: 'video/mp4' }) })).json();
  assert.equal(prepVid.via, 'gateway');
  assert.equal((await fetch(prepVid.uploadUrl, { method: 'PUT', headers: { Origin: b.origin, 'Content-Type': 'video/mp4' }, body: Buffer.from('not-mp4-data') })).status, 400);
  const mp4 = Buffer.alloc(128); mp4.write('ftyp', 4); mp4.write('isom', 8);
  const putVid = await (await fetch(prepVid.uploadUrl, { method: 'PUT', headers: { Origin: b.origin, 'Content-Type': 'video/mp4' }, body: mp4 })).json();
  assert.equal((await fetch(`${b.origin}/api/videos/complete`, { method: 'POST', headers: authJson, body: JSON.stringify({ uploadId, contentType: 'video/mp4', receipt: putVid.receipt }) })).status, 201);

  // Participant pickup receives signed Gateway URLs and downloads directly from Worker <- Drive (HEAD, 200, Range 206/416).
  const pickupMeta = await (await fetch(`${b.origin}/api/photos/${photoId}`)).json();
  assert.ok(pickupMeta.imageUrl.startsWith(gatewayOrigin), 'photo should download via gateway');
  assert.ok(pickupMeta.videoUrl.startsWith(gatewayOrigin), 'video should download via gateway');

  const gwImg = await fetch(pickupMeta.imageUrl, { headers: { Origin: b.origin } });
  assert.equal(gwImg.status, 200);
  assert.equal(gwImg.headers.get('access-control-allow-origin'), b.origin);
  assert.equal(gwImg.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await gwImg.arrayBuffer()), validPng);

  const gwHead = await fetch(pickupMeta.videoUrl, { method: 'HEAD', headers: { Origin: b.origin } });
  assert.equal(gwHead.status, 200);
  assert.equal(gwHead.headers.get('content-length'), '128');

  const gwRange = await fetch(pickupMeta.videoUrl, { headers: { Origin: b.origin, Range: 'bytes=4-11' } });
  assert.equal(gwRange.status, 206);
  assert.equal(gwRange.headers.get('content-range'), 'bytes 4-11/128');
  assert.deepEqual(Buffer.from(await gwRange.arrayBuffer()), mp4.subarray(4, 12));
  assert.equal((await fetch(pickupMeta.videoUrl, { headers: { Origin: b.origin, Range: 'bytes=500-' } })).status, 416);
});

test('google-drive-auth secure helpers parse credentials, mask tokens, write private output, and ensure Drive folder', async t => {
  const webCreds = parseCredentialsJson(JSON.stringify({ web: { client_id: 'cid-web', client_secret: 'csec-web' } }));
  assert.deepEqual(webCreds, { clientId: 'cid-web', clientSecret: 'csec-web' });
  const installedCreds = parseCredentialsJson(JSON.stringify({ installed: { client_id: 'cid-inst', client_secret: 'csec-inst' } }));
  assert.deepEqual(installedCreds, { clientId: 'cid-inst', clientSecret: 'csec-inst' });
  assert.throws(() => parseCredentialsJson(JSON.stringify({ web: { client_id: 'only-id' } })), /client_id and client_secret/);

  const masked = maskSecret('1//0eSUPERSECRETTOKENVALUE1234');
  assert.equal(masked.includes('SUPERSECRET'), false);
  assert.match(masked, /^1\/\/0\.\.\.1234 \(len 30\)$/);
  assert.equal(maskSecret('short'), '*** (len 5)');

  const args = parseArgs(['--credentials-file', 'a.json', '--out-file', 'b.env', '--create-folder', 'photobooth-archive', '--timeout-seconds', '600', '--no-print-token']);
  assert.equal(args.credentialsFile, 'a.json');
  assert.equal(args.outFile, 'b.env');
  assert.equal(args.createFolder, 'photobooth-archive');
  assert.equal(args.timeoutSeconds, 600);
  assert.equal(args.noPrintToken, true);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'drive-auth-test-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const envOut = await writePrivateFile(path.join(tmpDir, 'secrets.env'), {
    GOOGLE_CLIENT_ID: 'cid-web',
    GOOGLE_REFRESH_TOKEN: 'tok-line\r\n'
  });
  assert.equal(await readFile(envOut, 'utf8'), 'GOOGLE_CLIENT_ID=cid-web\nGOOGLE_REFRESH_TOKEN=tok-line\n');

  const jsonOut = await writePrivateFile(path.join(tmpDir, 'secrets.json'), {
    GOOGLE_CLIENT_ID: 'cid-web',
    GOOGLE_DRIVE_FOLDER_ID: 'folder12345'
  });
  assert.deepEqual(JSON.parse(await readFile(jsonOut, 'utf8')), {
    GOOGLE_CLIENT_ID: 'cid-web',
    GOOGLE_DRIVE_FOLDER_ID: 'folder12345'
  });

  // ensureDriveFolder reuses existing folder or creates a new one when absent.
  const calls = [];
  const reused = await ensureDriveFolder('access-tok', 'photobooth-archive', {
    apiOrigin: 'https://drive.test',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method || 'GET' });
      return new Response(JSON.stringify({ files: [{ id: 'existingFolderId123', name: 'photobooth-archive' }] }), { status: 200 });
    }
  });
  assert.deepEqual(reused, { id: 'existingFolderId123', name: 'photobooth-archive', created: false });
  assert.equal(calls.length, 1);

  const createCalls = [];
  const created = await ensureDriveFolder('access-tok', "team's archive", {
    apiOrigin: 'https://drive.test',
    fetchImpl: async (url, init) => {
      createCalls.push({ url: String(url), method: init?.method || 'GET', body: init?.body || '' });
      if ((init?.method || 'GET') === 'GET') return new Response(JSON.stringify({ files: [] }), { status: 200 });
      return new Response(JSON.stringify({ id: 'newFolderId999', name: "team's archive" }), { status: 200 });
    }
  });
  assert.deepEqual(created, { id: 'newFolderId999', name: "team's archive", created: true });
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].method, 'POST');
});

test('public Google OAuth branding pages (/about.html, /privacy.html, /terms.html, /info.css) serve 200 without auth, keep CSP self-only, cross-link cleanly, and leave kiosk untouched', async t => {
  const b = await booth(t);
  const pages = [
    { path: '/about.html', heading: '<h1>해강고 포토부스</h1>' },
    { path: '/privacy.html', heading: '<h1>개인정보처리방침</h1>' },
    { path: '/terms.html', heading: '<h1>이용안내 (약관)</h1>' }
  ];

  for (const page of pages) {
    const res = await fetch(`${b.origin}${page.path}`);
    assert.equal(res.status, 200, `${page.path} must be public without auth`);
    assert.match(res.headers.get('content-type') || '', /^text\/html/i);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /font-src 'self'/);
    const html = await res.text();
    assert.ok(html.includes('해강고 포토부스'), `${page.path} must name app`);
    assert.ok(html.includes(page.heading), `${page.path} must include expected heading`);
    assert.ok(html.includes('href="/info.css"'), `${page.path} must load local stylesheet`);
    assert.ok(html.includes('href="/about.html"'), `${page.path} must link /about.html`);
    assert.ok(html.includes('href="/privacy.html"'), `${page.path} must link /privacy.html`);
    assert.ok(html.includes('href="/terms.html"'), `${page.path} must link /terms.html`);
    assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i, `${page.path} must not load external CDNs`);
    assert.doesNotMatch(html, /@gmail\.com/i, `${page.path} must not expose personal email`);
  }

  const cssRes = await fetch(`${b.origin}/info.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /^text\/css/i);
  const cssText = await cssRes.text();
  assert.doesNotMatch(cssText, /https?:\/\//i, 'info.css must not reference external CDN URLs');

  const kioskRes = await fetch(`${b.origin}/`);
  assert.equal(kioskRes.status, 200);
  const kioskHtml = await kioskRes.text();
  assert.equal(kioskHtml.includes('/privacy.html'), false, 'kiosk UI must remain free of web footer links');
  assert.equal(kioskHtml.includes('/terms.html'), false, 'kiosk UI must remain free of web footer links');
});

test('least-privilege gateway keeps legacy Supabase-staged downloads on /p/:id unless MEDIA_GATEWAY_SUPABASE_FALLBACK=1', async t => {
  const validPng = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  const mp4 = Buffer.alloc(128); mp4.write('ftyp', 4); mp4.write('isom', 8);
  const photoId = 'a'.repeat(64);
  const nowMs = Date.now();
  const records = new Map([[photoId, {
    id: photoId,
    createdAt: nowMs,
    expiresAt: nowMs + 3600000,
    width: 600,
    height: 1800,
    photoStorage: 'supabase',
    videoStatus: 'ready',
    videoStorage: 'supabase',
    videoContentType: 'video/mp4'
  }]]);
  const stubSupabase = {
    mode: 'supabase',
    connectOrigin: 'https://stub.supabase.co',
    imagePath: id => `photos/${id}.png`,
    videoPath: (id, type) => `photos/${id}.${type === 'video/mp4' ? 'mp4' : 'webm'}`,
    readMetadata: async id => records.get(id) || null,
    saveMetadata: async (id, meta) => { records.set(id, meta); },
    readImage: async () => validPng,
    readVideo: async () => mp4,
    sendImage: async (_id, res) => { res.type('image/png').send(validPng); return true; },
    listIds: async () => [...records.keys()],
    deletePhoto: async id => { records.delete(id); },
    healthCheck: async () => ({ ok: true, mode: 'supabase', migration002Applied: true })
  };
  const gatewayClient = createMediaGatewayClient({
    url: 'https://gateway.example.workers.dev',
    secret: 'gateway-least-privilege-secret-at-least-32-chars'
  });

  // Default (least-privilege Worker without Supabase secrets): Supabase-staged assets stay on /p/:id.
  const bDefault = await booth(t, { storage: stubSupabase, mediaGateway: gatewayClient, primaryMediaStorage: 'drive' });
  const metaDefault = await (await fetch(`${bDefault.origin}/api/photos/${photoId}`)).json();
  assert.equal(metaDefault.imageUrl, `/p/${photoId}/image`);
  assert.equal(metaDefault.videoUrl, `/p/${photoId}/video`);
  const imgRes = await fetch(`${bDefault.origin}${metaDefault.imageUrl}`);
  assert.equal(imgRes.status, 200);
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), validPng);

  // Explicit opt-in (gatewaySupabaseFallback: true): routes Supabase-staged downloads via Worker.
  const bOptIn = await booth(t, { storage: stubSupabase, mediaGateway: gatewayClient, primaryMediaStorage: 'drive', gatewaySupabaseFallback: true });
  const metaOptIn = await (await fetch(`${bOptIn.origin}/api/photos/${photoId}`)).json();
  assert.ok(metaOptIn.imageUrl.startsWith('https://gateway.example.workers.dev/media?cap='));
  assert.ok(metaOptIn.videoUrl.startsWith('https://gateway.example.workers.dev/media?cap='));
});

test('POST /api/ops/preflight enforces auth/origin, distinguishes local unconfigured vs real Drive/gateway probes, isolates timeouts, and never leaks secrets', async t => {
  // 1) Local file mode: requires paired auth & sameOrigin; unconfigured Drive/gateway are NOT errors.
  const local = await booth(t);
  assert.equal((await fetch(`${local.origin}/api/ops/preflight`, { method: 'POST', headers: { Origin: local.origin } })).status, 401);
  assert.equal((await fetch(`${local.origin}/api/ops/preflight`, { method: 'POST', headers: { Origin: 'https://evil.example', Cookie: local.cookie } })).status, 403);

  const localRes = await fetch(`${local.origin}/api/ops/preflight`, {
    method: 'POST',
    headers: { Origin: local.origin, Cookie: local.cookie }
  });
  assert.equal(localRes.status, 200);
  const localRaw = await localRes.text();
  const localData = JSON.parse(localRaw);
  assert.equal(localData.storageMode, 'file');
  assert.equal(localData.checks.auth.status, 'ok');
  assert.equal(localData.checks.storage.status, 'ok');
  assert.match(localData.checks.storage.detail, /실제 쓰기 미검증/);
  assert.equal(localData.checks.drive.status, 'unconfigured');
  assert.match(localData.checks.drive.detail, /로컬 파일 모드/);
  assert.equal(localData.checks.gateway.status, 'unconfigured');
  assert.equal(localRaw.includes('123456'), false, 'must never leak booth PIN');

  // 2) Real createGatewayHandler() + Drive quota probe: proves client <-> Worker /healthz contract (not a mocked /health!), distinguishes driveConfigured true vs false, and never leaks secrets.
  let quotaCalls = 0;
  let gwCalls = 0;
  const gwHandler = createGatewayHandler();
  let gwDriveConfigured = true;
  const mockDrive = {
    enabled: true,
    getQuota: async () => {
      quotaCalls++;
      return { limit: 15 * 1024 ** 3, usage: 3 * 1024 ** 3, remaining: 12 * 1024 ** 3 };
    }
  };
  const mockGw = createMediaGatewayClient({
    url: 'https://gw.example.workers.dev',
    secret: 'preflight-gateway-secret-must-be-32-chars-long',
    fetchImpl: async (url, init) => {
      gwCalls++;
      assert.equal(url, 'https://gw.example.workers.dev/healthz');
      const env = {
        ALLOWED_ORIGIN: 'https://photobooth-hg.vercel.app',
        MEDIA_GATEWAY_SECRET: 'preflight-gateway-secret-must-be-32-chars-long',
        ...(gwDriveConfigured ? {
          GOOGLE_CLIENT_ID: 'cid',
          GOOGLE_CLIENT_SECRET: 'csec',
          GOOGLE_REFRESH_TOKEN: 'rtok',
          GOOGLE_DRIVE_FOLDER_ID: 'fid'
        } : {})
      };
      return gwHandler(new Request(url, init), env);
    }
  });
  const cloud = await booth(t, {
    driveBackup: mockDrive,
    mediaGateway: mockGw,
    primaryMediaStorage: 'drive'
  });
  const cloudRes = await fetch(`${cloud.origin}/api/ops/preflight`, {
    method: 'POST',
    headers: { Origin: cloud.origin, Cookie: cloud.cookie }
  });
  assert.equal(cloudRes.status, 200);
  const cloudRaw = await cloudRes.text();
  const cloudData = JSON.parse(cloudRaw);
  assert.equal(quotaCalls, 1);
  assert.equal(gwCalls, 1);
  assert.equal(cloudData.checks.drive.status, 'ok');
  assert.equal(cloudData.checks.drive.scope, 'token-quota-read');
  assert.match(cloudData.checks.drive.detail, /실제 파일 쓰기 미검증/);
  assert.equal(cloudData.checks.gateway.status, 'ok');
  assert.equal(cloudData.checks.gateway.scope, 'health-only');
  assert.match(cloudData.checks.gateway.detail, /실제 업로드 미검증/);
  assert.equal(cloudRaw.includes('preflight-gateway-secret'), false, 'must never leak gateway secret');

  gwDriveConfigured = false;
  const warnRes = await fetch(`${cloud.origin}/api/ops/preflight`, {
    method: 'POST',
    headers: { Origin: cloud.origin, Cookie: cloud.cookie }
  });
  assert.equal(warnRes.status, 200);
  const warnData = await warnRes.json();
  assert.equal(warnData.checks.gateway.status, 'warn');
  assert.equal(warnData.checks.gateway.code, 'GATEWAY_DRIVE_UNCONFIGURED');

  // 3) Timeout & failure isolation: hanging Drive + failing Gateway resolve cleanly within timeout without blocking /api/session!
  const slowDrive = {
    enabled: true,
    getQuota: () => new Promise(() => {}) // intentionally never resolves
  };
  const failingGw = createMediaGatewayClient({
    url: 'https://gw-fail.example.workers.dev',
    secret: 'preflight-gateway-secret-must-be-32-chars-long',
    fetchImpl: async () => new Response('down', { status: 503 })
  });
  const isolated = await booth(t, {
    driveBackup: slowDrive,
    mediaGateway: failingGw,
    primaryMediaStorage: 'drive',
    preflightTimeoutMs: 250
  });
  const started = Date.now();
  const [pfRes, sessRes] = await Promise.all([
    fetch(`${isolated.origin}/api/ops/preflight`, { method: 'POST', headers: { Origin: isolated.origin, Cookie: isolated.cookie } }),
    fetch(`${isolated.origin}/api/session`)
  ]);
  const elapsed = Date.now() - started;
  assert.equal(sessRes.status, 200);
  assert.equal(pfRes.status, 200);
  assert.ok(elapsed < 2000, `preflight should isolate timeouts promptly (took ${elapsed}ms)`);
  const pfData = await pfRes.json();
  assert.equal(pfData.checks.storage.status, 'ok');
  assert.equal(pfData.checks.drive.status, 'fail');
  assert.equal(pfData.checks.drive.code, 'DRIVE_TIMEOUT');
  assert.equal(pfData.checks.gateway.status, 'fail');
  assert.equal(pfData.checks.gateway.code, 'GATEWAY_HTTP_503');
});

test('PIN re-pair preserves same-device photo idempotency and video attachment while blocking cross-device forgery and supporting legacy 3-part cookies', async t => {
  const secret = 'test-session-secret-for-repair-continuity';
  const b = await booth(t, { secret });
  const image = await readFile(new URL('../public/templates/strip-overlay.png', import.meta.url));
  const mp4 = Buffer.alloc(128); mp4.write('ftyp', 4); mp4.write('isom', 8);

  const extractCookies = res => {
    const raw = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    const map = {};
    for (const c of raw) {
      const pair = c.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    return map;
  };
  const cookieHeader = jar => Object.entries(jar).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');

  // 1) Device A pairs -> receives both booth_session (4-part) and persistent booth_device cookie.
  const pairA1 = await fetch(`${b.origin}/api/pair`, {
    method: 'POST',
    headers: { Origin: b.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: 'test-pin-only' })
  });
  assert.equal(pairA1.status, 200);
  const jarA = extractCookies(pairA1);
  assert.ok(jarA.booth_session, 'booth_session set');
  assert.ok(jarA.booth_device, 'booth_device set');
  assert.equal(jarA.booth_session.split('.').length, 4, 'new session uses 4-part device-bound format');

  // Upload photo with expectVideo=1 under session A1.
  const uploadId = 'repair-continuity-upload-0001';
  const photoRes = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarA), 'Content-Type': 'image/png', 'X-Upload-Id': uploadId, 'X-Expect-Video': '1' },
    body: image
  });
  assert.equal(photoRes.status, 201);
  const photo = await photoRes.json();
  const token = photo.url.split('/').at(-1);
  assert.ok(photo.continuationToken, 'photo response includes signed continuationToken');

  // Unpair Device A -> booth_session cleared, booth_device preserved in browser jar!
  const unpairRes = await fetch(`${b.origin}/api/unpair`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarA) }
  });
  assert.equal(unpairRes.status, 200);
  const unpairCookies = extractCookies(unpairRes);
  assert.equal(unpairCookies.booth_session, '');
  assert.equal(unpairCookies.booth_device, undefined, 'unpair must preserve booth_device');

  // Re-pair Device A -> new session nonce, SAME booth_device!
  const pairA2 = await fetch(`${b.origin}/api/pair`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: `booth_device=${jarA.booth_device}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: 'test-pin-only' })
  });
  assert.equal(pairA2.status, 200);
  const jarA2 = { booth_device: jarA.booth_device, ...extractCookies(pairA2) };
  assert.notEqual(jarA2.booth_session, jarA.booth_session);
  assert.equal(jarA2.booth_device, jarA.booth_device);

  // Retry photo upload under new session A2 -> idempotent same URL, single record!
  const retryPhotoRes = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarA2), 'Content-Type': 'image/png', 'X-Upload-Id': uploadId, 'X-Expect-Video': '1' },
    body: image
  });
  assert.equal(retryPhotoRes.status, 201);
  const retryPhoto = await retryPhotoRes.json();
  assert.equal(retryPhoto.url, photo.url, 'same-device retry after PIN re-pair must stay idempotent');

  // Attach delayed video under new session A2 -> succeeds (201) on same QR!
  const videoRes = await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarA2), 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId },
    body: mp4
  });
  assert.equal(videoRes.status, 201);
  const metaAfterVideo = await (await fetch(`${b.origin}/api/photos/${token}`)).json();
  assert.equal(metaAfterVideo.videoStatus, 'ready');

  // 2) Device A uploads photo #2, then cookies are completely wiped (no booth_device) and re-paired -> continuationToken still attaches video!
  const uploadId2 = 'repair-continuity-upload-0002';
  const photo2Res = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarA2), 'Content-Type': 'image/png', 'X-Upload-Id': uploadId2, 'X-Expect-Video': '1' },
    body: image
  });
  assert.equal(photo2Res.status, 201);
  const photo2 = await photo2Res.json();
  const token2 = photo2.url.split('/').at(-1);

  // Simulate cookie wipe: fresh pair without booth_device cookie -> gets a DIFFERENT deviceId.
  const pairB = await fetch(`${b.origin}/api/pair`, {
    method: 'POST',
    headers: { Origin: b.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: 'test-pin-only' })
  });
  const jarB = extractCookies(pairB);
  assert.notEqual(jarB.booth_device, jarA.booth_device);

  // Cross-device forgery WITHOUT continuationToken MUST be rejected (404)!
  const forgedVideo = await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarB), 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId2 },
    body: mp4
  });
  assert.equal(forgedVideo.status, 404, 'different device without continuationToken cannot attach to another device photo');

  // Tampered continuationToken MUST be rejected (404)!
  const tamperedCont = await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarB), 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId2, 'X-Upload-Continuation': `${photo2.continuationToken}x` },
    body: mp4
  });
  assert.equal(tamperedCont.status, 404);

  // Wrong uploadId with photo2's continuationToken MUST be rejected (404)!
  const wrongIdCont = await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarB), 'Content-Type': 'video/mp4', 'X-Upload-Id': 'different-upload-id-9999', 'X-Upload-Continuation': photo2.continuationToken },
    body: mp4
  });
  assert.equal(wrongIdCont.status, 404);

  // Valid continuationToken behind paired auth attaches video cleanly to photo #2!
  const contVideoRes = await fetch(`${b.origin}/api/videos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarB), 'Content-Type': 'video/mp4', 'X-Upload-Id': uploadId2, 'X-Upload-Continuation': photo2.continuationToken },
    body: mp4
  });
  assert.equal(contVideoRes.status, 201);
  const meta2 = await (await fetch(`${b.origin}/api/photos/${token2}`)).json();
  assert.equal(meta2.videoStatus, 'ready');

  // Cross-device photo upload with same uploadId creates Device B's own record without overwriting Device A's photo!
  const crossPhotoRes = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: cookieHeader(jarB), 'Content-Type': 'image/png', 'X-Upload-Id': uploadId },
    body: image
  });
  assert.equal(crossPhotoRes.status, 201);
  const crossPhoto = await crossPhotoRes.json();
  assert.notEqual(crossPhoto.url, photo.url, 'different device must not collide with Device A photo');

  // 3) Legacy 3-part booth_session cookie (expires.nonce.sig) remains valid for existing paired iPads during rollout!
  const legacyExp = String(Date.now() + 3600_000);
  const legacyNonce = 'a'.repeat(32);
  const legacySig = crypto.createHmac('sha256', secret).update(`${legacyExp}.${legacyNonce}`).digest('hex');
  const legacyCookie = `booth_session=${legacyExp}.${legacyNonce}.${legacySig}`;
  const legacySession = await (await fetch(`${b.origin}/api/session`, { headers: { Cookie: legacyCookie } })).json();
  assert.equal(legacySession.paired, true);
  const legacyUpload = await fetch(`${b.origin}/api/photos`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: legacyCookie, 'Content-Type': 'image/png', 'X-Upload-Id': 'legacy-3part-upload-0001' },
    body: image
  });
  assert.equal(legacyUpload.status, 201);
});

test('iPhone remote camera room defaults to 4h TTL with matching signaling document expiresAt and short 10m join QR TTL', async t => {
  const savedSignalDocs = new Map();
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'four-shots-4h-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const baseStorage = await fileStorage(baseDir);
  const spyStorage = {
    ...baseStorage,
    async createSignalDoc(key, data) {
      savedSignalDocs.set(key, structuredClone(data));
      return baseStorage.createSignalDoc(key, data);
    },
    async writeSignalDoc(key, data, opts) {
      savedSignalDocs.set(key, structuredClone(data));
      return baseStorage.writeSignalDoc(key, data, opts);
    }
  };
  const b = await booth(t, { storage: spyStorage });
  const createRes = await fetch(`${b.origin}/api/camera/rooms`, {
    method: 'POST',
    headers: { Origin: b.origin, Cookie: b.cookie }
  });
  assert.equal(createRes.status, 201);
  const room = await createRes.json();
  assert.equal(room.expiresAt - room.createdAt, 4 * 3600_000, 'default room TTL must be 4 hours');
  assert.equal(room.joinExpiresAt - room.createdAt, 10 * 60_000, 'join QR TTL must remain short (10 minutes)');

  // Join room using QR fragment sender token and post a signal -> both claim and signal box docs carry explicit 4h expiresAt!
  const joinToken = new URLSearchParams(new URL(room.senderUrl).hash.slice(1)).get('token');
  const joinRes = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/join`, {
    method: 'POST',
    headers: { Origin: b.origin, 'X-Camera-Token': joinToken }
  });
  assert.equal(joinRes.status, 200);
  const { senderSessionToken } = await joinRes.json();

  const sigRes = await fetch(`${b.origin}/api/camera/rooms/${room.roomId}/signals`, {
    method: 'POST',
    headers: { Origin: b.origin, 'Content-Type': 'application/json', 'X-Camera-Role': 'sender', 'X-Camera-Token': senderSessionToken },
    body: JSON.stringify({ messages: [{ type: 'offer', gen: 1, payload: { type: 'offer', sdp: 'v=0\r\n' } }] })
  });
  assert.equal(sigRes.status, 200);

  const metaDoc = savedSignalDocs.get(`${room.roomId}-meta`);
  const claimDoc = savedSignalDocs.get(`${room.roomId}-claim`);
  const boxDoc = savedSignalDocs.get(`${room.roomId}-box-sender`);
  assert.equal(metaDoc?.expiresAt, room.expiresAt);
  assert.equal(claimDoc?.expiresAt, room.expiresAt, 'claim doc must match 4h room expiresAt');
  assert.equal(boxDoc?.expiresAt, room.expiresAt, 'signal box doc must match 4h room expiresAt');
});

test('CSP allows only minimal wasm-unsafe-eval + same-origin worker-src and serves pinned local MediaPipe assets', async t => {
  const b = await booth(t);
  const home = await fetch(`${b.origin}/`);
  assert.equal(home.status, 200);
  const csp = home.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(csp, /worker-src 'self'/);
  assert.doesNotMatch(csp, /'unsafe-eval'/);
  assert.doesNotMatch(csp, /worker-src[^;]*blob:/);
  assert.doesNotMatch(csp, /googleapis\.com|jsdelivr\.net/);

  for (const asset of [
    '/js/face-retouch.js',
    '/js/face-worker.js',
    '/vendor/mediapipe/vision_bundle.js',
    '/vendor/mediapipe/wasm/vision_wasm_internal.js',
    '/vendor/mediapipe/wasm/vision_wasm_internal.wasm',
    '/vendor/mediapipe/models/face_landmarker.task',
    '/vendor/mediapipe/LICENSE',
    '/vendor/mediapipe/NOTICE',
    '/vendor/mediapipe/MODEL-LICENSE.txt'
  ]) {
    const res = await fetch(`${b.origin}${asset}`, { method: 'HEAD' });
    assert.equal(res.status, 200, `${asset} must be served locally`);
    assert.ok(Number(res.headers.get('content-length')) > 0, `${asset} must be non-empty`);
  }
});
