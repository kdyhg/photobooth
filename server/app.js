import express from 'express';
import QRCode from 'qrcode';
import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { fileStorage } from './storage.js';
import { createDriveBackup, driveAssetName } from './drive-backup.js';
import { createSignaling, parseIceServers } from './signaling.js';
import { createMediaGatewayClient } from './media-gateway.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TOKEN = /^[a-f0-9]{64}$/;
const SESSION_AGE = 30 * 24 * 60 * 60 * 1000;
const DEVICE_AGE = 365 * 24 * 60 * 60 * 1000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => timingSafeEqual(digest(String(a)), digest(String(b)));
function downloadStamp(createdAt) {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(createdAt));
  const part = type=>parts.find(item=>item.type===type).value;
  return `${part('year')}${part('month')}${part('day')}-${part('hour')}${part('minute')}`;
}
function kstTodayInfo(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(nowMs));
  const p = t => parts.find(item => item.type === t).value;
  const dateStr = `${p('year')}-${p('month')}-${p('day')}`;
  return { dateStr, startMs: Date.parse(`${dateStr}T00:00:00+09:00`) };
}

export async function createApp({ dataDir, storage, pin, secret = randomBytes(32).toString('hex'), publicUrl = '', ttlMs = 86400000, trustProxy = false, scheduleBackground = () => {}, driveBackup = createDriveBackup(), mediaGateway = createMediaGatewayClient(), primaryMediaStorage = String(process.env.MEDIA_PRIMARY_STORAGE || '').trim().toLowerCase(), gatewaySupabaseFallback = String(process.env.MEDIA_GATEWAY_SUPABASE_FALLBACK || '').trim() === '1', iceServers = parseIceServers(), signalingJoinTtlMs, signalingRoomTtlMs, signalingNow, preflightTimeoutMs = 4500 }) {
  if (!pin || pin.length < 6) throw new Error('BOOTH_PIN must have at least 6 characters.');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('PHOTO_TTL_HOURS must be positive.');
  const drivePrimaryRequested = primaryMediaStorage === 'drive';
  const drivePrimaryActive = drivePrimaryRequested && driveBackup.enabled;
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
  async function archiveRecord(id) {
    if (!drivePrimaryRequested) return { status: 'skipped' };
    if (typeof storage.claimArchiveLease === 'function') {
      const acquired = await storage.claimArchiveLease(id, { now: Date.now(), leaseMs: 60000 }).catch(() => false);
      if (!acquired) return { status: 'busy' };
    }
    let meta = await storage.readMetadata(id);
    if (!meta || meta.expiresAt <= Date.now()) return { status: 'expired' };
    if (!driveBackup.enabled) {
      await storage.saveMetadata(id, {
        ...meta,
        archiveStatus: 'failed',
        archiveError: 'DRIVE_CONFIG_MISSING',
        archiveLeaseUntil: 0
      }).catch(() => {});
      return { status: 'failed', code: 'DRIVE_CONFIG_MISSING' };
    }
    try {
      let current = { ...meta };
      if (current.photoStorage !== 'drive') {
        const photoBytes = await storage.readImage(id);
        if (!photoBytes) throw Object.assign(new Error('Staged photo missing'), { code: 'STAGING_MISSING' });
        const uploaded = await driveBackup.uploadAsset({ id, bytes: photoBytes, type: 'image/png', createdAt: current.createdAt, kind: 'photo' });
        current = {
          ...current,
          photoStorage: 'drive',
          photoDriveId: uploaded.fileId,
          photoBytes: uploaded.size || photoBytes.length,
          archiveAttempts: (Number(current.archiveAttempts) || 0) + 1,
          archiveError: null
        };
        // Persist confirmed Drive file ID BEFORE removing staging object.
        await storage.saveMetadata(id, current);
        if (typeof storage.removeStagingObject === 'function' && typeof storage.imagePath === 'function') {
          await storage.removeStagingObject(storage.imagePath(id)).catch(() => {});
        }
      }
      if (current.videoStatus === 'ready' && current.videoStorage !== 'drive' && current.videoContentType) {
        const videoBytes = await storage.readVideo(id, current.videoContentType);
        if (!videoBytes) throw Object.assign(new Error('Staged video missing'), { code: 'STAGING_MISSING' });
        const uploaded = await driveBackup.uploadAsset({ id, bytes: videoBytes, type: current.videoContentType, createdAt: current.createdAt, kind: 'timelapse' });
        current = {
          ...current,
          videoStorage: 'drive',
          videoDriveId: uploaded.fileId,
          videoBytes: uploaded.size || videoBytes.length,
          archiveAttempts: (Number(current.archiveAttempts) || 0) + 1,
          archiveError: null
        };
        // Persist confirmed Drive file ID BEFORE removing staging object.
        await storage.saveMetadata(id, current);
        if (typeof storage.removeStagingObject === 'function' && typeof storage.videoPath === 'function') {
          await storage.removeStagingObject(storage.videoPath(id, current.videoContentType)).catch(() => {});
        }
      }
      const fullyArchived = current.photoStorage === 'drive' && current.videoStatus !== 'pending' && (current.videoStatus !== 'ready' || current.videoStorage === 'drive');
      current = {
        ...current,
        archiveStatus: fullyArchived ? 'archived' : 'pending',
        archivedAt: fullyArchived ? Date.now() : (current.archivedAt || null),
        archiveError: null,
        archiveLeaseUntil: 0
      };
      await storage.saveMetadata(id, current);
      return { status: current.archiveStatus };
    } catch (error) {
      const latest = (await storage.readMetadata(id).catch(() => null)) || meta;
      await storage.saveMetadata(id, {
        ...latest,
        archiveStatus: 'failed',
        archiveError: String(error?.code || 'DRIVE_ARCHIVE_FAILED').slice(0, 64),
        archiveAttempts: (Number(latest.archiveAttempts) || 0) + 1,
        archiveLeaseUntil: 0
      }).catch(() => {});
      console.error('Drive primary archive failed:', error?.code || error?.name || 'Error');
      return { status: 'failed', code: error?.code || 'DRIVE_ARCHIVE_FAILED' };
    }
  }
  function scheduleArchive(id) {
    if (!drivePrimaryRequested) return;
    const job = Promise.resolve().then(() => archiveRecord(id)).catch(error => console.error('Drive archive scheduling error:', error?.code || error?.name));
    try { scheduleBackground(job); } catch { /* Ignore scheduler errors. */ }
  }
  function backup(id,bytes,type,meta,kind){
    if(drivePrimaryRequested)return;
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
  if (mediaGateway.enabled && mediaGateway.origin && !connectSources.includes(mediaGateway.origin)) {
    connectSources.push(mediaGateway.origin);
  }
  const cspHeader = `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src ${connectSources.join(' ')}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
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
  function readCookie(req, name) {
    const prefix = `${name}=`;
    return req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(prefix))?.slice(prefix.length) || '';
  }
  function cookieValue(req) {
    return readCookie(req, 'booth_session');
  }
  function verifiedDeviceId(req) {
    const raw = readCookie(req, 'booth_device');
    const parts = raw.split('.');
    if (parts.length !== 2 || !/^[a-f0-9]{32}$/.test(parts[0]) || !/^[a-f0-9]{64}$/.test(parts[1])) return '';
    return equal(sign(`dev:${parts[0]}`), parts[1]) ? parts[0] : '';
  }
  function parseSession(req) {
    const cookie = cookieValue(req);
    const parts = cookie.split('.');
    if (parts.length === 4) {
      if (!/^\d+$/.test(parts[0]) || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{32}$/.test(parts[2])) return null;
      const expires = Number(parts[0]);
      if (expires > Date.now() && expires <= Date.now() + SESSION_AGE + 10000 && equal(sign(`${parts[0]}.${parts[1]}.${parts[2]}`), parts[3])) {
        return { raw: cookie, deviceId: parts[2] };
      }
      return null;
    }
    if (parts.length === 3) {
      if (!/^\d+$/.test(parts[0]) || !/^[a-f0-9]{32}$/.test(parts[1])) return null;
      const expires = Number(parts[0]);
      if (expires > Date.now() && expires <= Date.now() + SESSION_AGE + 10000 && equal(sign(`${parts[0]}.${parts[1]}`), parts[2])) {
        return { raw: cookie, deviceId: '' };
      }
    }
    return null;
  }
  function authenticated(req) {
    return Boolean(parseSession(req));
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
  app.get('/api/session', (req, res) => res.json({
    paired: authenticated(req),
    ttlHours: ttlMs / 3600000,
    publicUrl: publicOrigin || null,
    uploadMode: storage.mode === 'supabase' || (mediaGateway.enabled && drivePrimaryActive) ? 'supabase' : storage.mode,
    primaryMediaStorage: drivePrimaryRequested ? 'drive' : storage.mode,
    gatewayEnabled: mediaGateway.enabled,
    driveConfigured: driveBackup.enabled
  }));
  app.post('/api/pair', sameOrigin, rateLimit('pair', 12, 15 * 60000), express.json({ limit: '2kb' }), (req, res) => {
    if (typeof req.body?.pin !== 'string' || !equal(req.body.pin, pin)) return res.status(401).json({ error: '운영 PIN이 맞지 않아요.' });
    const deviceId = verifiedDeviceId(req) || randomBytes(16).toString('hex');
    const payload = `${Date.now() + SESSION_AGE}.${randomBytes(16).toString('hex')}.${deviceId}`;
    const secure = originFor(req).startsWith('https:');
    // Set booth_session first to preserve Set-Cookie ordering, plus a stable signed HttpOnly device cookie
    // so re-pairing on the same kiosk retains upload ownership without weakening cross-device isolation.
    res.cookie('booth_session', `${payload}.${sign(payload)}`, { httpOnly: true, secure, sameSite: 'strict', maxAge: SESSION_AGE, path: '/' });
    res.cookie('booth_device', `${deviceId}.${sign(`dev:${deviceId}`)}`, { httpOnly: true, secure, sameSite: 'strict', maxAge: DEVICE_AGE, path: '/' });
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
  function normalizeRequestId(requestId) {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId)) throw Object.assign(new Error('사진 전송 번호가 올바르지 않아요.'), { status: 400 });
    return requestId;
  }
  function uploadKey(req, requestId) {
    const cleanId = normalizeRequestId(requestId);
    const sess = parseSession(req);
    const ownerScope = sess?.deviceId ? `dev:${sess.deviceId}` : cookieValue(req);
    return createHmac('sha256', secret).update(`${ownerScope}:${cleanId}`).digest('hex');
  }
  function createContinuationToken(id, requestId, expiresAt) {
    const payload = Buffer.from(JSON.stringify({ v: 1, op: 'upload-cont', id, uploadId: requestId, exp: Number(expiresAt) || 0 }), 'utf8').toString('base64url');
    const sig = createHmac('sha256', secret).update(`cont:${payload}`).digest('base64url');
    return `${payload}.${sig}`;
  }
  function verifyContinuationToken(token, expectedRequestId) {
    if (typeof token !== 'string' || !token) return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const expectedSig = createHmac('sha256', secret).update(`cont:${parts[0]}`).digest('base64url');
    if (!equal(expectedSig, parts[1])) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { return null; }
    if (!payload || payload.v !== 1 || payload.op !== 'upload-cont') return null;
    if (!TOKEN.test(String(payload.id || '')) || payload.uploadId !== expectedRequestId) return null;
    if (Number(payload.exp) <= Date.now()) return null;
    return payload;
  }
  function pngDimensions(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 57 || bytes.length > 12 * 1024 * 1024 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND') throw Object.assign(new Error('올바른 PNG 사진이 아니에요.'), { status: 400 });
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!((width===600||width===1200)&&height===1800 || width===1800&&height===1200)) throw Object.assign(new Error('사진 크기가 올바르지 않아요.'), { status: 400 });
    return { width, height };
  }
  async function photoResponse(req, id, meta, requestId = null) {
    const url = `${originFor(req)}/p/${id}`;
    const qr = await QRCode.toDataURL(url, { width: 360, margin: 4, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
    return {
      url,
      qr,
      expiresAt: meta.expiresAt,
      videoStatus: meta.videoStatus || 'none',
      ...(requestId ? { continuationToken: createContinuationToken(id, requestId, meta.expiresAt) } : {})
    };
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
  async function resolveOwnedPhoto(req, requestId, continuationToken) {
    const cleanId = normalizeRequestId(requestId);
    const primaryId = uploadKey(req, cleanId);
    const primaryMeta = await metadata(primaryId);
    if (primaryMeta) return { id: primaryId, meta: primaryMeta };
    const cont = verifyContinuationToken(continuationToken, cleanId);
    if (cont) {
      const contMeta = await metadata(cont.id);
      if (contMeta) return { id: cont.id, meta: contMeta };
    }
    return null;
  }
  async function ownedPhoto(req) {
    const requestId = req.body?.uploadId || req.get('x-upload-id');
    const contToken = req.body?.continuationToken || req.get('x-upload-continuation') || '';
    const resolved = await resolveOwnedPhoto(req, requestId, contToken);
    if (!resolved) throw Object.assign(new Error('연결할 사진을 찾지 못했어요.'),{status:404});
    return resolved;
  }
  // Pre-issue deterministic pickup QR before composing final PNG so both saved PNG and printed JPEG embed the exact same pickup URL.
  // Uses its own rate-limit bucket ('photo-qr') so it does not consume '/api/photos/prepare' quota,
  // and errorCorrectionLevel 'L' for lower module density on compact 1:3 dye-sub prints.
  app.post('/api/photos/qr', sameOrigin, requireBooth, rateLimit('photo-qr', 180, 3600000), express.json({ limit: '2kb' }), async (req, res) => {
    const requestId = normalizeRequestId(req.body?.uploadId);
    const id = uploadKey(req, requestId);
    const url = `${originFor(req)}/p/${id}`;
    const qr = await QRCode.toDataURL(url, { width: 360, margin: 2, errorCorrectionLevel: 'L', color: { dark: '#111111', light: '#ffffff' } });
    res.json({ url, qr });
  });
  if (storage.mode === 'blob' || storage.mode === 'supabase' || (mediaGateway.enabled && drivePrimaryActive)) {
    app.post('/api/photos/prepare', sameOrigin, requireBooth, rateLimit('upload-prepare', 180, 3600000), express.json({ limit: '2kb' }), async (req, res) => {
      const requestId = normalizeRequestId(req.body?.uploadId);
      const id = uploadKey(req, requestId);
      const meta = await metadata(id);
      const pathname = typeof storage.imagePath === 'function' ? storage.imagePath(id) : `photos/${id}.png`;
      if (meta) return res.json({ pathname, existing: await photoResponse(req, id, meta, requestId) });
      if (mediaGateway.enabled && drivePrimaryActive) {
        const { day, name, boothKey } = driveAssetName({ id, type: 'image/png', createdAt: Date.now(), kind: 'photo' });
        const uploadUrl = mediaGateway.createUploadUrl({ id, kind: 'photo', target: 'drive', contentType: 'image/png', maxBytes: 12 * 1024 * 1024, day, name, boothKey });
        return res.json({ pathname, uploadUrl, via: 'gateway', existing: null });
      }
      if (storage.mode === 'supabase') {
        const signed = await storage.createSignedUpload(pathname);
        return res.json({ pathname, uploadUrl: signed.uploadUrl, via: 'supabase', existing: null });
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
            const isVideo = data.kind === 'video', type = isVideo ? videoType(data.contentType) : 'image/png';
            let id;
            if (isVideo) {
              const resolved = await resolveOwnedPhoto(req, data.uploadId, data.continuationToken || '');
              if (!resolved) throw new Error('연결할 사진을 찾지 못했어요.');
              id = resolved.id;
            } else {
              id = uploadKey(req, data.uploadId);
            }
            if (pathname !== (isVideo ? storage.videoPath(id,type) : storage.imagePath(id))) throw new Error('전송 경로가 올바르지 않아요.');
            return { allowedContentTypes: [type], maximumSizeInBytes: 12 * 1024 * 1024, validUntil: Date.now() + 5 * 60000, addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ttlDays: storage.ttlDays };
          }
        });
        res.json(result);
      });
    }
    app.post('/api/photos/complete', sameOrigin, requireBooth, express.json({ limit: '4kb' }), async (req, res) => {
      const requestId = normalizeRequestId(req.body?.uploadId);
      const id = uploadKey(req, requestId);
      let meta = await metadata(id);
      if (!meta) {
        const expectVideo = !!req.body?.expectVideo;
        if (req.body?.receipt && mediaGateway.enabled) {
          const receipt = mediaGateway.verifyUploadReceipt(req.body.receipt, { expectedId: id, expectedKind: 'photo', expectedContentType: 'image/png' });
          if (!receipt || receipt.target !== 'drive' || !receipt.fileId || !receipt.width || !receipt.height) {
            return res.status(400).json({ error: '게이트웨이 업로드 확인 정보가 올바르지 않아요.' });
          }
          const nowMs = Date.now();
          meta = {
            createdAt: nowMs,
            expiresAt: nowMs + ttlMs,
            width: Number(receipt.width),
            height: Number(receipt.height),
            videoStatus: expectVideo ? 'pending' : 'none',
            photoBytes: Number(receipt.size),
            photoStorage: 'drive',
            photoDriveId: receipt.fileId,
            archiveStatus: expectVideo ? 'pending' : 'archived',
            archivedAt: expectVideo ? null : nowMs
          };
          await storage.saveMetadata(id, meta);
          scheduleOpportunisticCleanup();
        } else {
          const bytes = await storage.readImage(id);
          if (!bytes) return res.status(409).json({ error: '사진 전송이 아직 끝나지 않았어요. 다시 시도해 주세요.' });
          let dimensions;
          try { dimensions = pngDimensions(bytes); } catch (error) { await storage.remove(id); throw error; }
          const nowMs = Date.now();
          meta = {
            createdAt: nowMs,
            expiresAt: nowMs + ttlMs,
            ...dimensions,
            videoStatus: expectVideo ? 'pending' : 'none',
            photoBytes: bytes.length,
            photoStorage: storage.mode,
            archiveStatus: drivePrimaryRequested ? 'pending' : 'local'
          };
          await storage.saveMetadata(id, meta);
          if (drivePrimaryRequested) scheduleArchive(id);
          else backup(id, bytes, 'image/png', meta, 'photo');
          scheduleOpportunisticCleanup();
        }
      }
      res.status(201).json(await photoResponse(req, id, meta, requestId));
    });
    app.post('/api/videos/prepare',sameOrigin,requireBooth,rateLimit('video-prepare', 180, 3600000),express.json({limit:'4kb'}),async (req,res) => {
      const {id,meta} = await ownedPhoto(req), type = videoType(req.body?.contentType);
      const pathname = typeof storage.videoPath === 'function' ? storage.videoPath(id,type) : `photos/${id}.${type === 'video/mp4' ? 'mp4' : 'webm'}`;
      if (meta.videoStatus === 'ready') return res.json({pathname,existing:true});
      if (mediaGateway.enabled && drivePrimaryActive) {
        const { day, name, boothKey } = driveAssetName({ id, type, createdAt: meta.createdAt, kind: 'timelapse' });
        const uploadUrl = mediaGateway.createUploadUrl({ id, kind: 'video', target: 'drive', contentType: type, maxBytes: 12 * 1024 * 1024, day, name, boothKey });
        return res.json({ pathname, uploadUrl, via: 'gateway', existing: false });
      }
      if (storage.mode === 'supabase') {
        const signed = await storage.createSignedUpload(pathname);
        return res.json({ pathname, uploadUrl: signed.uploadUrl, via: 'supabase', existing: false });
      }
      res.json({pathname,existing:false});
    });
    app.post('/api/videos/complete',sameOrigin,requireBooth,express.json({limit:'4kb'}),async (req,res) => {
      const {id,meta} = await ownedPhoto(req), type = videoType(req.body?.contentType);
      if(meta.videoStatus==='ready')return res.status(201).json({ready:true,existing:true});
      if (req.body?.receipt && mediaGateway.enabled) {
        const receipt = mediaGateway.verifyUploadReceipt(req.body.receipt, { expectedId: id, expectedKind: 'video', expectedContentType: type });
        if (!receipt || receipt.target !== 'drive' || !receipt.fileId) {
          return res.status(400).json({ error: '게이트웨이 영상 업로드 확인 정보가 올바르지 않아요.' });
        }
        const photoInDrive = meta.photoStorage === 'drive';
        await storage.saveMetadata(id, {
          ...meta,
          videoStatus: 'ready',
          videoContentType: type,
          videoBytes: Number(receipt.size),
          videoStorage: 'drive',
          videoDriveId: receipt.fileId,
          archiveStatus: photoInDrive ? 'archived' : (drivePrimaryRequested ? 'pending' : meta.archiveStatus || 'local'),
          archivedAt: photoInDrive ? Date.now() : (meta.archivedAt || null)
        });
        if (drivePrimaryRequested && !photoInDrive) scheduleArchive(id);
        return res.status(201).json({ ready: true });
      }
      const bytes = await storage.readVideo(id,type);
      try { validateVideo(bytes,type); } catch (error) { await storage.removeVideo(id,type); throw error; }
      await storage.saveMetadata(id,{
        ...meta,
        videoStatus:'ready',
        videoContentType:type,
        videoBytes: bytes.length,
        videoStorage: storage.mode,
        archiveStatus: drivePrimaryRequested ? 'pending' : (meta.archiveStatus || 'local')
      });
      if (drivePrimaryRequested) scheduleArchive(id);
      else backup(id,bytes,type,meta,'timelapse');
      res.status(201).json({ready:true});
    });
  }
  app.post('/api/photos', sameOrigin, requireBooth, rateLimit('upload', 180, 3600000), express.raw({ type: 'image/png', limit: '12mb', inflate: false }), async (req, res) => {
    const bytes = req.body;
    const { width, height } = pngDimensions(bytes);
    // Same upload retry + same paired device resolves to the same unguessable URL.
    const requestId = normalizeRequestId(req.get('x-upload-id'));
    const id = uploadKey(req, requestId);
    let meta = await metadata(id);
    if (!meta) {
      meta = {
        createdAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
        width,
        height,
        videoStatus: req.get('x-expect-video') === '1' ? 'pending' : 'none',
        photoBytes: bytes.length,
        photoStorage: storage.mode,
        archiveStatus: drivePrimaryRequested ? 'pending' : 'local'
      };
      await storage.save(id, bytes, meta);
      if (drivePrimaryRequested) scheduleArchive(id);
      else backup(id,bytes,'image/png',meta,'photo');
    }
    res.status(201).json(await photoResponse(req, id, meta, requestId));
  });
  app.post('/api/videos',sameOrigin,requireBooth,rateLimit('video-upload',180,3600000),express.raw({type:['video/mp4','video/webm'],limit:'12mb',inflate:false}),async (req,res) => {
    const {id,meta} = await ownedPhoto(req), type = videoType(req.get('content-type')?.split(';')[0]);
    if(meta.videoStatus==='ready')return res.status(201).json({ready:true,existing:true});
    validateVideo(req.body,type);
    await storage.saveVideo(id,req.body,type);
    await storage.saveMetadata(id,{
      ...meta,
      videoStatus:'ready',
      videoContentType:type,
      videoBytes: req.body.length,
      videoStorage: storage.mode,
      archiveStatus: drivePrimaryRequested ? 'pending' : (meta.archiveStatus || 'local')
    });
    if (drivePrimaryRequested) scheduleArchive(id);
    else backup(id,req.body,type,meta,'timelapse');
    res.status(201).json({ready:true});
  });
  app.post('/api/videos/unavailable',sameOrigin,requireBooth,express.json({limit:'4kb'}),async (req,res) => {
    const {id,meta} = await ownedPhoto(req);
    if (meta.videoStatus !== 'ready') {
      const photoInDrive = meta.photoStorage === 'drive';
      await storage.saveMetadata(id,{
        ...meta,
        videoStatus:'unavailable',
        ...(drivePrimaryRequested && photoInDrive ? { archiveStatus: 'archived', archivedAt: Date.now() } : {})
      });
    }
    res.json({ok:true});
  });
  async function streamFromDrive(fileId, req, res) {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    req.on('close', onClose);
    try {
      const media = await driveBackup.openMedia(fileId, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        range: req.get('range') || null,
        signal: controller.signal
      });
      res.set('Accept-Ranges', 'bytes');
      const len = media.headers?.get?.('content-length');
      const cr = media.headers?.get?.('content-range');
      if (len) res.set('Content-Length', len);
      if (cr) res.set('Content-Range', cr);
      if (req.method === 'HEAD' || media.status === 416 || !media.body) {
        await media.body?.cancel?.().catch(() => {});
        return res.status(media.status).end();
      }
      res.status(media.status);
      await pipeline(Readable.fromWeb(media.body), res);
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || res.headersSent) return;
      throw error;
    } finally {
      req.off('close', onClose);
    }
  }
  function noteDownload(id, kind, req) {
    if (req.method !== 'GET' || typeof storage.recordDownload !== 'function') return;
    const range = req.get('range');
    if (range && !/^bytes=0-/i.test(range.trim())) return;
    const job = Promise.resolve().then(() => storage.recordDownload(id, kind)).catch(() => {});
    try { scheduleBackground(job); } catch { /* Ignore scheduler errors. */ }
  }
  app.get('/api/photos/:id', async (req, res) => {
    const meta = await metadata(req.params.id);
    if (!meta) return res.status(404).json({ error: '사진이 만료되었거나 주소가 올바르지 않아요.' });
    const id = req.params.id;
    const stamp = downloadStamp(meta.createdAt);
    let imageUrl = `/p/${id}/image`;
    let videoUrl = meta.videoStatus === 'ready' ? `/p/${id}/video` : null;
    if (mediaGateway.enabled) {
      if (meta.photoStorage === 'drive' && meta.photoDriveId) {
        const gwImg = mediaGateway.createDownloadUrl({
          id, kind: 'photo', target: 'drive', fileId: meta.photoDriveId,
          contentType: 'image/png', filename: `our-four-moments-${stamp}.png`,
          disposition: 'inline', linkExpiresAt: meta.expiresAt
        });
        if (gwImg) imageUrl = gwImg;
      } else if (storage.mode === 'supabase' && gatewaySupabaseFallback) {
        const gwImg = mediaGateway.createDownloadUrl({
          id, kind: 'photo', target: 'supabase', objectPath: storage.imagePath(id),
          contentType: 'image/png', filename: `our-four-moments-${stamp}.png`,
          disposition: 'inline', linkExpiresAt: meta.expiresAt
        });
        if (gwImg) imageUrl = gwImg;
      }
      if (meta.videoStatus === 'ready' && meta.videoContentType) {
        const ext = meta.videoContentType === 'video/mp4' ? 'mp4' : 'webm';
        if (meta.videoStorage === 'drive' && meta.videoDriveId) {
          const gwVid = mediaGateway.createDownloadUrl({
            id, kind: 'video', target: 'drive', fileId: meta.videoDriveId,
            contentType: meta.videoContentType, filename: `photobooth-timelapse-${stamp}.${ext}`,
            disposition: 'inline', linkExpiresAt: meta.expiresAt
          });
          if (gwVid) videoUrl = gwVid;
        } else if (storage.mode === 'supabase' && gatewaySupabaseFallback) {
          const gwVid = mediaGateway.createDownloadUrl({
            id, kind: 'video', target: 'supabase', objectPath: storage.videoPath(id, meta.videoContentType),
            contentType: meta.videoContentType, filename: `photobooth-timelapse-${stamp}.${ext}`,
            disposition: 'inline', linkExpiresAt: meta.expiresAt
          });
          if (gwVid) videoUrl = gwVid;
        }
      }
    }
    // Expose only participant-safe fields; never leak Drive IDs or internal archive/provider status.
    res.json({
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      width: meta.width,
      height: meta.height,
      videoStatus: meta.videoStatus || 'none',
      ...(meta.videoContentType ? { videoContentType: meta.videoContentType } : {}),
      imageUrl,
      videoUrl
    });
  });
  app.get('/p/:id/video',async (req,res) => {
    const meta = await metadata(req.params.id);
    if (!meta || meta.videoStatus !== 'ready') return res.status(404).end();
    const type = meta.videoContentType, extension = type === 'video/mp4' ? 'mp4' : 'webm';
    res.type(type).set('Content-Disposition',`${req.query.download === '1' ? 'attachment' : 'inline'}; filename="photobooth-timelapse-${downloadStamp(meta.createdAt)}.${extension}"`);
    noteDownload(req.params.id, 'video', req);
    if (meta.videoStorage === 'drive' && meta.videoDriveId && driveBackup.enabled) {
      return streamFromDrive(meta.videoDriveId, req, res);
    }
    await storage.sendVideo(req.params.id,type,req,res);
  });
  app.get('/p/:id/image', async (req, res) => {
    const meta = await metadata(req.params.id);
    if (!meta) return res.status(404).type('text').send('사진이 만료되었거나 주소가 올바르지 않아요.');
    res.type('png');
    res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="our-four-moments-${downloadStamp(meta.createdAt)}.png"`);
    noteDownload(req.params.id, 'photo', req);
    if (meta.photoStorage === 'drive' && meta.photoDriveId && driveBackup.enabled) {
      return streamFromDrive(meta.photoDriveId, req, res);
    }
    await storage.sendImage(req.params.id, res, req);
  });
  app.get('/api/ops/stats', requireBooth, rateLimit('ops-stats', 60, 15 * 60000), async (req, res) => {
    const nowMs = Date.now();
    const { dateStr: todayKst, startMs: todayStartMs } = kstTodayInfo(nowMs);
    const summary = typeof storage.getOpsSummary === 'function'
      ? await storage.getOpsSummary({ todayStartMs, now: nowMs })
      : {
          migration002Applied: false,
          todayTeams: 0,
          activeTeams: 0,
          totalTeamsRecorded: 0,
          totalFinalPhotoBytes: 0,
          totalFinalVideoBytes: 0,
          avgBytesPerTeam: 0,
          pendingArchiveCount: 0,
          failedArchiveCount: 0,
          archivedCount: 0,
          approxTransferBytes: 0
        };
    let driveQuota = { configured: driveBackup.enabled };
    if (driveBackup.enabled && typeof driveBackup.getQuota === 'function') {
      try {
        const q = await driveBackup.getQuota({ force: req.query.refresh === '1' });
        const avg = summary.avgBytesPerTeam || Math.round(4.5 * 1024 * 1024);
        driveQuota = {
          configured: true,
          ...q,
          projectedTeamsRemaining: q?.remaining !== null && q?.remaining !== undefined ? Math.floor(q.remaining / avg) : null,
          projectionBasis: summary.avgBytesPerTeam > 0 ? 'measured' : 'estimate-4.5mb'
        };
      } catch (error) {
        driveQuota = { configured: true, errorCode: error?.code || 'DRIVE_QUOTA_ERROR' };
      }
    }
    const warnings = [];
    if (drivePrimaryRequested && !driveBackup.enabled) {
      warnings.push({ level: 'error', code: 'DRIVE_CONFIG_MISSING', message: 'Drive 원본 보관 모드가 켜져 있지만 Google Drive OAuth 환경변수 4개가 설정되지 않았어요. 임시 저장 파일은 보존됩니다.' });
    }
    if (storage.mode === 'supabase' && summary.migration002Applied === false) {
      warnings.push({ level: 'warn', code: 'MIGRATION_002_PENDING', message: 'Supabase 002_drive_archive_ops.sql 마이그레이션이 아직 적용되지 않아 용량·아카이브 상세 집계가 제한돼요.' });
    }
    if (summary.failedArchiveCount > 0) {
      warnings.push({ level: 'warn', code: 'ARCHIVE_FAILED_BACKLOG', message: `Drive 보관에 실패한 팀이 ${summary.failedArchiveCount}건 있어요. 임시 저장소는 유지 중이며 오른쪽 위 ‘보관 재시도’ 버튼으로 재시도할 수 있어요.` });
    }
    if (summary.pendingArchiveCount > 5) {
      warnings.push({ level: 'warn', code: 'ARCHIVE_PENDING_BACKLOG', message: `Drive 보관 대기 중인 팀이 ${summary.pendingArchiveCount}건이에요.` });
    }
    if (driveQuota.errorCode) {
      warnings.push({ level: 'warn', code: driveQuota.errorCode, message: `Google Drive 용량 조회에 실패했어요(${driveQuota.errorCode}).` });
    } else if (driveQuota.limit && driveQuota.remaining !== null) {
      const pctLeft = driveQuota.remaining / driveQuota.limit;
      if (driveQuota.remaining < 1024 * 1024 * 1024 || pctLeft < 0.15) {
        warnings.push({ level: 'warn', code: 'DRIVE_QUOTA_LOW', message: 'Google Drive 잔여 용량이 1GB 미만 또는 15% 미만이에요. 불필요한 파일을 정리하거나 용량을 확보해 주세요.' });
      }
    }
    res.json({
      todayKst,
      storageMode: storage.mode,
      primaryMediaStorage: drivePrimaryRequested ? 'drive' : storage.mode,
      drivePrimaryActive,
      driveConfigured: driveBackup.enabled,
      gatewayEnabled: mediaGateway.enabled,
      ...summary,
      transferNote: '앱 내 측정 기반 추정치(제공사 전체 계정 사용량과 다를 수 있음)',
      driveQuota,
      warnings
    });
  });
  app.post('/api/ops/retry-archives', sameOrigin, requireBooth, rateLimit('ops-retry', 20, 15 * 60000), async (_req, res) => {
    if (!drivePrimaryRequested || !driveBackup.enabled) {
      return res.status(400).json({ error: 'Drive 원본 보관 모드와 Google Drive OAuth 설정이 모두 활성화되어야 재시도할 수 있어요.', code: 'DRIVE_CONFIG_MISSING' });
    }
    if (typeof storage.listPendingArchives !== 'function') {
      return res.json({ attempted: 0, archived: 0, failed: 0 });
    }
    const items = await storage.listPendingArchives({ now: Date.now(), limit: 10 });
    let archived = 0, failed = 0;
    for (const item of items) {
      const outcome = await archiveRecord(item.id);
      if (outcome.status === 'archived') archived += 1;
      else if (outcome.status === 'failed') failed += 1;
    }
    res.json({ attempted: items.length, archived, failed });
  });
  function withTimeout(promise, ms, code = 'PREFLIGHT_TIMEOUT') {
    let timer;
    return Promise.race([
      Promise.resolve().then(() => promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('점검 응답 시간이 초과되었어요.'), { code })), ms);
      })
    ]).finally(() => clearTimeout(timer));
  }
  app.post('/api/ops/preflight', sameOrigin, requireBooth, rateLimit('ops-preflight', 20, 15 * 60000), async (_req, res) => {
    const checkedAt = Date.now();
    const timeoutMs = Math.max(200, Math.min(10000, Number(preflightTimeoutMs) || 4500));

    const storageTask = (async () => {
      const started = Date.now();
      try {
        if (typeof storage.healthCheck === 'function') {
          const result = await withTimeout(storage.healthCheck(), timeoutMs, 'STORAGE_TIMEOUT');
          const latencyMs = Date.now() - started;
          if (!result?.ok) {
            return { id: 'storage', status: 'fail', latencyMs, scope: 'read-only', code: result?.code || 'STORAGE_UNHEALTHY', detail: '저장소 상태 확인에 실패했어요.' };
          }
          if (storage.mode === 'supabase' && result.migration002Applied === false) {
            return { id: 'storage', status: 'warn', latencyMs, scope: 'read-only', code: 'MIGRATION_002_PENDING', detail: '저장소 연결 확인 · 002 마이그레이션 미적용 (실제 쓰기 미검증)' };
          }
          return { id: 'storage', status: 'ok', latencyMs, scope: 'read-only', detail: `${storage.mode} 저장소 읽기 확인 (실제 쓰기 미검증)` };
        }
        await withTimeout(storage.listIds(), timeoutMs, 'STORAGE_TIMEOUT');
        return {
          id: 'storage',
          status: 'ok',
          latencyMs: Date.now() - started,
          scope: 'read-only',
          detail: storage.mode === 'file'
            ? '로컬 파일 저장소 읽기 확인 (로컬 모드 · 실제 쓰기 미검증)'
            : `${storage.mode} 저장소 읽기 확인 (실제 쓰기 미검증)`
        };
      } catch (error) {
        return {
          id: 'storage',
          status: 'fail',
          latencyMs: Date.now() - started,
          scope: 'read-only',
          code: String(error?.code || 'STORAGE_CHECK_FAILED').slice(0, 48),
          detail: '사진 저장소 연결을 확인하지 못했어요.'
        };
      }
    })();

    const driveTask = (async () => {
      const started = Date.now();
      if (!driveBackup.enabled) {
        if (drivePrimaryRequested) {
          return { id: 'drive', status: 'fail', latencyMs: 0, scope: 'config', code: 'DRIVE_CONFIG_MISSING', detail: 'Drive 원본 보관 모드이지만 Google Drive OAuth 설정이 비어 있어요.' };
        }
        return {
          id: 'drive',
          status: 'unconfigured',
          latencyMs: 0,
          scope: 'config',
          detail: storage.mode === 'file'
            ? '로컬 파일 모드 · Google Drive 미설정(정상)'
            : 'Google Drive 미설정 · 기본 저장소만 사용'
        };
      }
      if (typeof driveBackup.getQuota !== 'function') {
        return { id: 'drive', status: 'warn', latencyMs: 0, scope: 'config-only', detail: 'Drive 설정은 존재하지만 실시간 용량 조회를 지원하지 않아요 (실제 저장 미검증).' };
      }
      try {
        const q = await withTimeout(driveBackup.getQuota({ force: true }), timeoutMs, 'DRIVE_TIMEOUT');
        const latencyMs = Date.now() - started;
        if (!q || typeof q !== 'object') {
          return { id: 'drive', status: 'warn', latencyMs, scope: 'token-quota-read', detail: 'Drive 응답이 비어 있어요 (실제 저장 미검증).' };
        }
        const limit = Number.isFinite(Number(q.limit)) && q.limit !== null ? Number(q.limit) : null;
        const remaining = Number.isFinite(Number(q.remaining)) && q.remaining !== null ? Number(q.remaining) : null;
        const lowQuota = limit !== null && remaining !== null && (remaining < 1024 * 1024 * 1024 || remaining / limit < 0.15);
        return {
          id: 'drive',
          status: lowQuota ? 'warn' : 'ok',
          latencyMs,
          scope: 'token-quota-read',
          remainingBytes: remaining,
          limitBytes: limit,
          ...(lowQuota ? { code: 'DRIVE_QUOTA_LOW' } : {}),
          detail: lowQuota
            ? 'OAuth 토큰·용량 읽기 확인 · 잔여 용량 부족 주의 (실제 파일 쓰기 미검증)'
            : 'OAuth 토큰·용량 읽기 확인 (실제 파일 쓰기 미검증)'
        };
      } catch (error) {
        return {
          id: 'drive',
          status: 'fail',
          latencyMs: Date.now() - started,
          scope: 'token-quota-read',
          code: String(error?.code || 'DRIVE_CHECK_FAILED').slice(0, 48),
          detail: error?.code === 'DRIVE_TIMEOUT'
            ? 'Google Drive 점검 응답 시간이 초과되었어요.'
            : 'Google Drive 토큰 또는 용량 조회에 실패했어요.'
        };
      }
    })();

    const gatewayTask = (async () => {
      if (!mediaGateway.enabled) {
        return {
          id: 'gateway',
          status: 'unconfigured',
          latencyMs: 0,
          scope: 'config',
          detail: storage.mode === 'file'
            ? '로컬 파일 모드 · 미디어 게이트웨이 미설정(정상)'
            : '미디어 게이트웨이 미설정 · 기본 서버 경로 사용'
        };
      }
      if (typeof mediaGateway.checkHealth !== 'function') {
        return { id: 'gateway', status: 'warn', latencyMs: 0, scope: 'config-only', detail: '게이트웨이 설정됨 · 상태 점검 함수 없음 (실제 업로드 미검증)' };
      }
      const result = await withTimeout(mediaGateway.checkHealth({ timeoutMs }), timeoutMs + 200, 'GATEWAY_TIMEOUT')
        .catch(error => ({ configured: true, ok: false, latencyMs: timeoutMs, code: error?.code || 'GATEWAY_TIMEOUT' }));
      if (!result.ok) {
        return {
          id: 'gateway',
          status: 'fail',
          latencyMs: Number(result.latencyMs) || 0,
          scope: 'health-only',
          code: String(result.code || 'GATEWAY_UNAVAILABLE').slice(0, 48),
          detail: result.code === 'GATEWAY_TIMEOUT'
            ? '미디어 게이트웨이 응답 시간이 초과되었어요.'
            : '미디어 게이트웨이 헬스 확인에 실패했어요.'
        };
      }
      if (drivePrimaryRequested && result.driveConfigured === false) {
        return {
          id: 'gateway',
          status: 'warn',
          latencyMs: Number(result.latencyMs) || 0,
          scope: 'health-only',
          code: 'GATEWAY_DRIVE_UNCONFIGURED',
          detail: '게이트웨이 응답 정상 · 단 게이트웨이 측 Drive 설정이 비활성 상태예요.'
        };
      }
      return {
        id: 'gateway',
        status: 'ok',
        latencyMs: Number(result.latencyMs) || 0,
        scope: 'health-only',
        detail: '게이트웨이 헬스 응답 확인 (실제 업로드 미검증)'
      };
    })();

    const [storageRes, driveRes, gatewayRes] = await Promise.all([storageTask, driveTask, gatewayTask]);
    res.json({
      checkedAt,
      storageMode: storage.mode,
      primaryMediaStorage: drivePrimaryRequested ? 'drive' : storage.mode,
      checks: {
        auth: { id: 'auth', status: 'ok', scope: 'session-cookie', detail: '운영 PIN 세션 유효' },
        storage: storageRes,
        drive: driveRes,
        gateway: gatewayRes
      }
    });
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
    if (req.query.deep === '1') {
      const storageStatus = typeof storage.healthCheck === 'function' ? await storage.healthCheck() : { ok: true, mode: storage.mode };
      const driveHealthy = !drivePrimaryRequested || driveBackup.enabled;
      const body = {
        ...storageStatus,
        ok: Boolean(storageStatus.ok && driveHealthy),
        primaryMediaStorage: drivePrimaryRequested ? 'drive' : storage.mode,
        driveConfigured: driveBackup.enabled,
        gatewayEnabled: mediaGateway.enabled,
        ...(!driveHealthy ? { code: 'DRIVE_CONFIG_MISSING' } : {})
      };
      return res.status(body.ok ? 200 : 503).json(body);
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
      const isStorageCode = /^(BLOB_|SUPABASE_|DRIVE_|GATEWAY_)/.test(String(error.code || ''));
      if (isParticipantPickup && (error.status === 503 || error.status === 429) && isStorageCode) {
        return res.status(error.status).json({ error: '사진을 불러오는 중 잠시 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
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
  return { app, cleanup, archiveRecord };
}
