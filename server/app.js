import express from 'express';
import QRCode from 'qrcode';
import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileStorage } from './storage.js';
import { createDriveBackup } from './drive-backup.js';
import { createSignaling, parseIceServers } from './signaling.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TOKEN = /^[a-f0-9]{64}$/;
const SESSION_AGE = 30 * 24 * 60 * 60 * 1000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => timingSafeEqual(digest(String(a)), digest(String(b)));
function downloadStamp(createdAt) {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(createdAt));
  const part = type=>parts.find(item=>item.type===type).value;
  return `${part('year')}${part('month')}${part('day')}-${part('hour')}${part('minute')}`;
}

export async function createApp({ dataDir, storage, pin, secret = randomBytes(32).toString('hex'), publicUrl = '', ttlMs = 86400000, trustProxy = false, scheduleBackground = () => {}, driveBackup = createDriveBackup(), iceServers = parseIceServers(), signalingJoinTtlMs, signalingRoomTtlMs, signalingNow }) {
  if (!pin || pin.length < 6) throw new Error('BOOTH_PIN must have at least 6 characters.');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('PHOTO_TTL_HOURS must be positive.');
  let publicOrigin = '';
  if (publicUrl) {
    const parsed = new URL(publicUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) throw new Error('PUBLIC_URL must be an HTTP(S) origin without a path or credentials.');
    if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new Error('PUBLIC_URL must use HTTPS outside localhost.');
    publicOrigin = parsed.origin;
  }
  storage ||= await fileStorage(dataDir);
  const signaling = createSignaling({
    storage,
    secret,
    iceServers,
    ...(signalingJoinTtlMs !== undefined ? { joinTtlMs: signalingJoinTtlMs } : {}),
    ...(signalingRoomTtlMs !== undefined ? { roomTtlMs: signalingRoomTtlMs } : {}),
    ...(signalingNow ? { now: signalingNow } : {})
  });
  function cameraToken(req) {
    const header = req.get('x-camera-token');
    if (header) return header.trim();
    const auth = req.get('authorization');
    if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    return '';
  }
  function backup(id,bytes,type,meta,kind){
    if(!driveBackup.enabled)return;
    const job=Promise.resolve().then(()=>driveBackup.backup({id,bytes,type,createdAt:meta.createdAt,kind})).catch(error=>console.error('Drive backup failed:',error.message));
    try{scheduleBackground(job);}catch(error){console.error('Drive scheduling failed:',error.message);}
  }
  let lastAutoCleanupAt = 0;
  function scheduleOpportunisticCleanup() {
    if (typeof storage.cleanupExpired !== 'function') return;
    const nowMs = Date.now();
    if (nowMs - lastAutoCleanupAt < 5 * 60000) return;
    lastAutoCleanupAt = nowMs;
    const job = Promise.resolve()
      .then(() => storage.cleanupExpired({ now: nowMs, limit: 50 }))
      .catch(error => console.error('Background cleanup failed:', error.code || error.name));
    try { scheduleBackground(job); } catch { /* Ignore scheduler errors. */ }
  }
  const connectSources = ["'self'"];
  if (storage.mode === 'supabase' && storage.connectOrigin) {
    connectSources.push(storage.connectOrigin);
  } else if (storage.mode === 'blob') {
    connectSources.push('https://vercel.com', 'https://blob.vercel-storage.com', 'https://*.blob.vercel-storage.com');
  }
  const cspHeader = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src ${connectSources.join(' ')}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy ? 1 : false);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
      'Content-Security-Policy': cspHeader
    });
    if (req.path.startsWith('/api/') || req.path.startsWith('/p/')) res.set('Cache-Control', 'no-store, private');
    next();
  });
  const originFor = req => publicOrigin || `${req.protocol}://${req.get('host')}`;
  function sameOrigin(req, res, next) {
    const actualOrigin = `${req.protocol}://${req.get('host')}`;
    if (![originFor(req), actualOrigin].includes(req.get('origin'))) return res.status(403).json({ error: '접속 주소가 일치하지 않아요. 운영 주소로 다시 접속해 주세요.' });
    next();
  }
  const sign = payload => createHmac('sha256', secret).update(payload).digest('hex');
  function cookieValue(req) {
    return req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('booth_session='))?.slice(14) || '';
  }
  function authenticated(req) {
    const cookie = cookieValue(req);
    const parts = cookie.split('.');
    if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !/^[a-f0-9]{32}$/.test(parts[1])) return false;
    const expires = Number(parts[0]);
    return expires > Date.now() && expires <= Date.now() + SESSION_AGE + 10000 && equal(sign(`${parts[0]}.${parts[1]}`), parts[2]);
  }
  function requireBooth(req, res, next) {
    if (!authenticated(req)) return res.status(401).json({ error: '촬영 기기 연결이 필요해요. 운영 설정에서 PIN을 입력해 주세요.' });
    next();
  }
  const attempts = new Map();
  function rateLimit(scope, max, windowMs) {
    return (req, res, next) => {
      const key = `${scope}:${req.ip}`;
      const now = Date.now();
      if (attempts.size > 5000) for (const [k, record] of attempts) if (record.until <= now) attempts.delete(k);
      let record = attempts.get(key);
      if (!record || record.until <= now) { record = { count: 0, until: now + windowMs }; attempts.set(key, record); }
      record.count++;
      if (record.count > max) {
        res.set('Retry-After', String(Math.ceil((record.until - now) / 1000)));
        return res.status(429).json({ error: '잠시 후 다시 시도해 주세요.' });
      }
      next();
    };
  }
  app.get('/api/session', (req, res) => res.json({ paired: authenticated(req), ttlHours: ttlMs / 3600000, publicUrl: publicOrigin || null, uploadMode: storage.mode }));
  app.post('/api/pair', sameOrigin, rateLimit('pair', 12, 15 * 60000), express.json({ limit: '2kb' }), (req, res) => {
    if (typeof req.body?.pin !== 'string' || !equal(req.body.pin, pin)) return res.status(401).json({ error: '운영 PIN이 맞지 않아요.' });
    const payload = `${Date.now() + SESSION_AGE}.${randomBytes(16).toString('hex')}`;
    res.cookie('booth_session', `${payload}.${sign(payload)}`, { httpOnly: true, secure: originFor(req).startsWith('https:'), sameSite: 'strict', maxAge: SESSION_AGE, path: '/' });
    res.json({ paired: true });
  });
  app.post('/api/unpair', sameOrigin, (req, res) => {
    res.clearCookie('booth_session', { httpOnly: true, secure: originFor(req).startsWith('https:'), sameSite: 'strict', path: '/' });
    res.json({ paired: false });
  });
  async function metadata(id) {
    if (!TOKEN.test(id)) return null;
    const meta = await storage.readMetadata(id);
    if (meta && meta.expiresAt <= Date.now()) { await storage.remove(id); return null; }
    return meta;
  }
  function uploadKey(req, requestId) {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId)) throw Object.assign(new Error('사진 전송 번호가 올바르지 않아요.'), { status: 400 });
    return createHmac('sha256', secret).update(`${cookieValue(req)}:${requestId}`).digest('hex');
  }
  function pngDimensions(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 57 || bytes.length > 12 * 1024 * 1024 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND') throw Object.assign(new Error('올바른 PNG 사진이 아니에요.'), { status: 400 });
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!((width===600||width===1200)&&height===1800 || width===1800&&height===1200)) throw Object.assign(new Error('사진 크기가 올바르지 않아요.'), { status: 400 });
    return { width, height };
  }
  async function photoResponse(req, id, meta) {
    const url = `${originFor(req)}/p/${id}`;
    const qr = await QRCode.toDataURL(url, { width: 360, margin: 4, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
    return { url, qr, expiresAt: meta.expiresAt, videoStatus: meta.videoStatus || 'none' };
  }
  function videoType(type) {
    if (!['video/mp4','video/webm'].includes(type)) throw Object.assign(new Error('지원하지 않는 영상 형식이에요.'),{status:400});
    return type;
  }
  function validateVideo(bytes,type) {
    const valid = Buffer.isBuffer(bytes) && bytes.length >= 32 && bytes.length <= 12*1024*1024 &&
      (type === 'video/mp4' ? bytes.toString('ascii',4,8) === 'ftyp' : bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])));
    if (!valid) throw Object.assign(new Error('영상 파일이 올바르지 않아요.'),{status:400});
  }
  async function ownedPhoto(req) {
    const id = uploadKey(req,req.body?.uploadId || req.get('x-upload-id'));
    const meta = await metadata(id);
    if (!meta) throw Object.assign(new Error('연결할 사진을 찾지 못했어요.'),{status:404});
    return {id,meta};
  }
  if (storage.mode === 'blob' || storage.mode === 'supabase') {
    app.post('/api/photos/prepare', sameOrigin, requireBooth, rateLimit('upload-prepare', 180, 3600000), express.json({ limit: '2kb' }), async (req, res) => {
      const id = uploadKey(req, req.body?.uploadId);
      const meta = await metadata(id);
      const pathname = storage.imagePath(id);
      if (meta) return res.json({ pathname, existing: await photoResponse(req, id, meta) });
      if (storage.mode === 'supabase') {
        const signed = await storage.createSignedUpload(pathname);
        return res.json({ pathname, uploadUrl: signed.uploadUrl, existing: null });
      }
      res.json({ pathname, existing: null });
    });
    if (storage.mode === 'blob') {
      app.post('/api/blob-upload', sameOrigin, requireBooth, rateLimit('upload-token', 180, 3600000), express.json({ limit: '8kb' }), async (req, res) => {
        if (req.body?.type !== 'blob.generate-client-token') return res.status(400).json({ error: '지원하지 않는 전송 요청이에요.' });
        const { handleUpload } = await import('@vercel/blob/client');
        const result = await handleUpload({ request: req, body: req.body, token: storage.token,
          onBeforeGenerateToken: async (pathname, payload) => {
            const data = JSON.parse(payload || '{}');
            const id = uploadKey(req,data.uploadId);
            const isVideo = data.kind === 'video', type = isVideo ? videoType(data.contentType) : 'image/png';
            if (isVideo && !await metadata(id)) throw new Error('연결할 사진을 찾지 못했어요.');
            if (pathname !== (isVideo ? storage.videoPath(id,type) : storage.imagePath(id))) throw new Error('전송 경로가 올바르지 않아요.');
            return { allowedContentTypes: [type], maximumSizeInBytes: 12 * 1024 * 1024, validUntil: Date.now() + 5 * 60000, addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ttlDays: storage.ttlDays };
          }
        });
        res.json(result);
      });
    }
    app.post('/api/photos/complete', sameOrigin, requireBooth, express.json({ limit: '2kb' }), async (req, res) => {
      const id = uploadKey(req, req.body?.uploadId);
      let meta = await metadata(id);
      if (!meta) {
        const bytes = await storage.readImage(id);
        if (!bytes) return res.status(409).json({ error: '사진 전송이 아직 끝나지 않았어요. 다시 시도해 주세요.' });
        let dimensions;
        try { dimensions = pngDimensions(bytes); } catch (error) { await storage.remove(id); throw error; }
        meta = { createdAt: Date.now(), expiresAt: Date.now() + ttlMs, ...dimensions, videoStatus: req.body?.expectVideo ? 'pending' : 'none' };
        await storage.saveMetadata(id, meta);
        backup(id,bytes,'image/png',meta,'photo');
        scheduleOpportunisticCleanup();
      }
      res.status(201).json(await photoResponse(req, id, meta));
    });
    app.post('/api/videos/prepare',sameOrigin,requireBooth,rateLimit('video-prepare', 180, 3600000),express.json({limit:'2kb'}),async (req,res) => {
      const {id,meta} = await ownedPhoto(req), type = videoType(req.body?.contentType);
      const pathname = storage.videoPath(id,type);
      if (meta.videoStatus === 'ready') return res.json({pathname,existing:true});
      if (storage.mode === 'supabase') {
        const signed = await storage.createSignedUpload(pathname);
        return res.json({ pathname, uploadUrl: signed.uploadUrl, existing: false });
      }
      res.json({pathname,existing:false});
    });
    app.post('/api/videos/complete',sameOrigin,requireBooth,express.json({limit:'2kb'}),async (req,res) => {
      const {id,meta} = await ownedPhoto(req), type = videoType(req.body?.contentType);
      if(meta.videoStatus==='ready')return res.status(201).json({ready:true,existing:true});
      const bytes = await storage.readVideo(id,type);
      try { validateVideo(bytes,type); } catch (error) { await storage.removeVideo(id,type); throw error; }
      await storage.saveMetadata(id,{...meta,videoStatus:'ready',videoContentType:type});
      backup(id,bytes,type,meta,'timelapse');
      res.status(201).json({ready:true});
    });
  }
  app.post('/api/photos', sameOrigin, requireBooth, rateLimit('upload', 180, 3600000), express.raw({ type: 'image/png', limit: '12mb', inflate: false }), async (req, res) => {
    const bytes = req.body;
    const { width, height } = pngDimensions(bytes);
    // Same upload retry + same paired device resolves to the same unguessable URL.
    const id = uploadKey(req, req.get('x-upload-id'));
    let meta = await metadata(id);
    if (!meta) {
      meta = { createdAt: Date.now(), expiresAt: Date.now() + ttlMs, width, height, videoStatus: req.get('x-expect-video') === '1' ? 'pending' : 'none' };
      await storage.save(id, bytes, meta);
      backup(id,bytes,'image/png',meta,'photo');
    }
    res.status(201).json(await photoResponse(req, id, meta));
  });
  app.post('/api/videos',sameOrigin,requireBooth,rateLimit('video-upload',180,3600000),express.raw({type:['video/mp4','video/webm'],limit:'12mb',inflate:false}),async (req,res) => {
    const {id,meta} = await ownedPhoto(req), type = videoType(req.get('content-type')?.split(';')[0]);
    if(meta.videoStatus==='ready')return res.status(201).json({ready:true,existing:true});
    validateVideo(req.body,type);
    await storage.saveVideo(id,req.body,type);
    await storage.saveMetadata(id,{...meta,videoStatus:'ready',videoContentType:type});
    backup(id,req.body,type,meta,'timelapse');
    res.status(201).json({ready:true});
  });
  app.post('/api/videos/unavailable',sameOrigin,requireBooth,express.json({limit:'2kb'}),async (req,res) => {
    const {id,meta} = await ownedPhoto(req);
    if (meta.videoStatus !== 'ready') await storage.saveMetadata(id,{...meta,videoStatus:'unavailable'});
    res.json({ok:true});
  });
  app.get('/api/photos/:id', async (req, res) => {
    const meta = await metadata(req.params.id);
    if (!meta) return res.status(404).json({ error: '사진이 만료되었거나 주소가 올바르지 않아요.' });
    res.json({ ...meta, imageUrl: `/p/${req.params.id}/image`, videoUrl: meta.videoStatus === 'ready' ? `/p/${req.params.id}/video` : null });
  });
  app.get('/p/:id/video',async (req,res) => {
    const meta = await metadata(req.params.id);
    if (!meta || meta.videoStatus !== 'ready') return res.status(404).end();
    const type = meta.videoContentType, extension = type === 'video/mp4' ? 'mp4' : 'webm';
    res.type(type).set('Content-Disposition',`${req.query.download === '1' ? 'attachment' : 'inline'}; filename="photobooth-timelapse-${downloadStamp(meta.createdAt)}.${extension}"`);
    await storage.sendVideo(req.params.id,type,req,res);
  });
  app.get('/p/:id/image', async (req, res) => {
    const meta = await metadata(req.params.id);
    if (!meta) return res.status(404).type('text').send('사진이 만료되었거나 주소가 올바르지 않아요.');
    res.type('png');
    res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="our-four-moments-${downloadStamp(meta.createdAt)}.png"`);
    await storage.sendImage(req.params.id, res);
  });
  app.post('/api/camera/rooms', sameOrigin, requireBooth, rateLimit('camera-room', 40, 15 * 60000), async (req, res) => {
    const room = await signaling.createRoom({ boothCookie: cookieValue(req), origin: originFor(req) });
    scheduleOpportunisticCleanup();
    res.status(201).json(room);
  });
  app.post('/api/camera/rooms/:roomId/join', sameOrigin, rateLimit('camera-join', 40, 15 * 60000), async (req, res) => {
    const joined = await signaling.joinRoom({ roomId: req.params.roomId, senderToken: cameraToken(req) });
    res.json(joined);
  });
  app.post('/api/camera/rooms/:roomId/signals', sameOrigin, rateLimit('camera-signal-post', 400, 15 * 60000), express.json({ limit: '48kb' }), async (req, res) => {
    const role = (req.get('x-camera-role') || '').trim();
    const result = await signaling.postSignals({
      roomId: req.params.roomId,
      role,
      token: cameraToken(req),
      boothCookie: cookieValue(req),
      isBoothAuthenticated: authenticated(req),
      messages: req.body?.messages
    });
    res.json(result);
  });
  app.get('/api/camera/rooms/:roomId/signals', rateLimit('camera-signal-poll', 1800, 15 * 60000), async (req, res) => {
    const role = (req.get('x-camera-role') || '').trim();
    const after = req.query.after === undefined ? 0 : Number(req.query.after);
    const result = await signaling.pollSignals({
      roomId: req.params.roomId,
      role,
      token: cameraToken(req),
      boothCookie: cookieValue(req),
      isBoothAuthenticated: authenticated(req),
      after
    });
    res.json(result);
  });
  app.post('/api/camera/rooms/:roomId/close', sameOrigin, rateLimit('camera-close', 60, 15 * 60000), async (req, res) => {
    const role = (req.get('x-camera-role') || '').trim();
    const result = await signaling.closeRoom({
      roomId: req.params.roomId,
      role,
      token: cameraToken(req),
      boothCookie: cookieValue(req),
      isBoothAuthenticated: authenticated(req)
    });
    res.json(result);
  });
  app.get('/camera', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'camera.html')));
  app.get('/p/:id', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'pickup.html')));
  app.get('/healthz', async (req, res) => {
    if (req.query.deep === '1' && typeof storage.healthCheck === 'function') {
      const status = await storage.healthCheck();
      return res.json(status);
    }
    res.json({ ok: true, mode: storage.mode });
  });
  app.use(express.static(PUBLIC_DIR, { etag: true, maxAge: 0, setHeaders(res, filename) { if (filename.endsWith('sw.js')) res.set('Cache-Control', 'no-cache'); } }));
  app.use('/api', (_req, res) => res.status(404).json({ error: '요청한 기능을 찾지 못했어요.' }));
  app.use((_req, res) => res.status(404).type('text').send('페이지를 찾지 못했어요.'));
  app.use((error, req, res, _next) => {
    if (res.headersSent) return _next(error);
    if (error.status === 404 || error.code === 'ENOENT') return res.status(404).json({ error: error.status === 404 && error.message ? error.message : '사진이나 페이지를 찾지 못했어요.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: req.path.startsWith('/api/camera/') ? '신호 요청 크기가 너무 커요.' : '사진 용량이 너무 커요. 최대 12MB까지 전송할 수 있어요.' });
    if (error instanceof SyntaxError || error.status === 400) return res.status(400).json({ error: error.status === 400 && error.message ? error.message : '요청 형식이 올바르지 않아요.' });
    if (error.status === 429 && Number.isFinite(Number(error.retryAfter)) && Number(error.retryAfter) > 0) {
      res.set('Retry-After', String(Math.ceil(Number(error.retryAfter))));
    }
    const safePath = String(req.path || '').replace(/[a-f0-9]{16,}/gi, ':id');
    if ([401, 403, 409, 410, 429, 503].includes(error.status)) {
      if (error.status === 503 || error.status === 429) {
        console.error('Photo booth request failed:', req.method, safePath, error.status, error.code || error.constructor?.name || error.name);
      }
      const isParticipantPickup = req.path.startsWith('/p/') || (req.method === 'GET' && req.path.startsWith('/api/photos/'));
      const isStorageCode = /^(BLOB_|SUPABASE_)/.test(String(error.code || ''));
      if (isParticipantPickup && error.status === 503 && isStorageCode) {
        return res.status(503).json({ error: '사진을 불러오는 중 잠시 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
      }
      return res.status(error.status).json({ error: error.message || '요청을 처리하지 못했어요.', ...(error.code ? { code: error.code } : {}) });
    }
    console.error('Photo booth request failed:', req.method, safePath, error.code || error.constructor?.name || error.name);
    if (req.path.startsWith('/api/camera/')) {
      return res.status(500).json({ error: '카메라 연결 서버 처리 중 오류가 발생했어요. 잠시 후 다시 시도해 주세요.', code: 'CAMERA_SERVER_ERROR' });
    }
    res.status(500).json({ error: '사진 서버에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
  });
  async function cleanup() {
    for (const id of await storage.listIds()) await metadata(id);
    if (typeof storage.cleanupExpired === 'function') await storage.cleanupExpired();
    await signaling.cleanup();
  }
  return { app, cleanup };
}
