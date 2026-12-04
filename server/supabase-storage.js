import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SIGNAL_KEY = /^[a-f0-9]{32}-(meta|claim|box-host|box-sender)$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DEFAULT_SIGNAL_TTL_MS = 2 * 60 * 60 * 1000;

export const videoExtension = type => (type === 'video/mp4' ? 'mp4' : 'webm');

function assertSignalKey(key) {
  if (typeof key !== 'string' || !SIGNAL_KEY.test(key)) {
    throw Object.assign(new Error('신호 키 형식이 올바르지 않아요.'), { status: 400 });
  }
  return key;
}

function encodeObjectPath(objectPath) {
  return String(objectPath)
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function sendVideoBytes(bytes, request, response) {
  response.set('Accept-Ranges', 'bytes');
  const range = request.get('range');
  if (!range) return response.set('Content-Length', String(bytes.length)).send(bytes);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) {
    return response.status(416).set('Content-Range', `bytes */${bytes.length}`).end();
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
  if (start >= bytes.length || start > end) {
    return response.status(416).set('Content-Range', `bytes */${bytes.length}`).end();
  }
  response
    .status(206)
    .set({
      'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
      'Content-Length': String(end - start + 1)
    })
    .send(bytes.subarray(start, end + 1));
}

function parseSupabaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('SUPABASE_URL is required for Supabase storage mode.');
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('SUPABASE_URL must be a valid HTTP(S) URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error('SUPABASE_URL must be a clean HTTP(S) origin without credentials or query strings.');
  }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('SUPABASE_URL must use HTTPS outside localhost.');
  }
  return parsed.origin;
}

function parseErrorBody(text) {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isStorageNotFound(status, body) {
  if (status === 404) return true;
  if (status === 400) {
    const statusCode = String(body?.statusCode || '');
    const err = String(body?.error || '').toLowerCase();
    const msg = String(body?.message || '').toLowerCase();
    return statusCode === '404' || err === 'not_found' || msg.includes('object not found');
  }
  return false;
}

function mapSupabaseHttpError(status, body, headers, context = 'storage') {
  const code = String(body?.code || body?.error || '');
  const message = String(body?.message || body?.msg || '');
  const combined = `${code} ${message}`.toLowerCase();

  if (status === 429) {
    const retryAfter = Number(headers?.get?.('retry-after'));
    return Object.assign(
      new Error('무료 저장소 요청이 잠시 집중되었어요. 잠시 후 다시 시도해 주세요.'),
      {
        status: 429,
        code: 'SUPABASE_RATE_LIMITED',
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {})
      }
    );
  }
  if (status === 401 || status === 403) {
    return Object.assign(
      new Error('Supabase 서버 키(SUPABASE_SECRET_KEY) 권한을 확인해 주세요. 클라이언트용 publishable/anon 키가 아닌 서버 전용 Secret 키가 필요해요.'),
      { status: 503, code: 'SUPABASE_ACCESS_DENIED' }
    );
  }
  if (
    code === '42P01' ||
    code === 'PGRST205' ||
    combined.includes('bucket not found') ||
    combined.includes('does not exist') ||
    combined.includes('could not find the table')
  ) {
    return Object.assign(
      new Error('Supabase 초기 설정(테이블 또는 비공개 버킷)이 완료되지 않았어요. supabase/migrations/001_photobooth.sql을 SQL Editor에서 실행해 주세요.'),
      { status: 503, code: 'SUPABASE_SETUP_REQUIRED' }
    );
  }
  if (status === 402 || combined.includes('quota') || combined.includes('exceeded') || combined.includes('suspended')) {
    return Object.assign(
      new Error('Supabase 무료 저장소 한도 또는 프로젝트 상태를 확인해 주세요. Supabase 대시보드에서 프로젝트 일시 정지 여부와 사용량을 확인해 주세요.'),
      { status: 503, code: 'SUPABASE_QUOTA_EXCEEDED' }
    );
  }
  if (status >= 500 || status === 502 || status === 503 || status === 504) {
    return Object.assign(
      new Error('Supabase 저장소에 일시적으로 연결할 수 없어요(무료 프로젝트 7일 미사용 일시 정지 포함). 잠시 후 다시 시도하거나 Supabase 대시보드를 확인해 주세요.'),
      { status: 503, code: 'SUPABASE_UNAVAILABLE' }
    );
  }
  return Object.assign(
    new Error(`Supabase ${context === 'db' ? '데이터베이스' : '저장소'} 요청을 처리하지 못했어요.`),
    { status: 503, code: 'SUPABASE_STORAGE_ERROR' }
  );
}

function mapNetworkError(error) {
  if (error?.status || error?.code === 'EEXIST' || error?.code === 'CONFLICT') return error;
  return Object.assign(
    new Error('Supabase 저장소 서버에 연결하지 못했어요. 네트워크 상태 또는 Supabase 프로젝트 활성 상태를 확인해 주세요.'),
    { status: 503, code: 'SUPABASE_UNAVAILABLE' }
  );
}

export async function supabaseStorage({
  url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY,
  bucket = process.env.SUPABASE_BUCKET || 'photobooth',
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000
} = {}) {
  const origin = parseSupabaseUrl(url);
  const secretKey = typeof key === 'string' ? key.trim() : '';
  if (!secretKey) {
    throw new Error('SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) is required for Supabase storage mode.');
  }
  if (secretKey.startsWith('sb_publishable_')) {
    throw new Error('SUPABASE_SECRET_KEY must be a server-only secret key (sb_secret_... or service_role), not a publishable key.');
  }
  const bucketName = String(bucket || 'photobooth').trim();
  if (!BUCKET_NAME.test(bucketName)) {
    throw new Error('SUPABASE_BUCKET must be a valid lowercase bucket name.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is required for Supabase storage mode.');
  }

  // Modern opaque sb_secret_ keys must be sent ONLY via apikey header (gateway mints internal JWT).
  // Legacy 3-segment service_role JWTs require both apikey and Authorization: Bearer headers.
  const isLegacyJwt = JWT_SHAPE.test(secretKey);
  function authHeaders(extra = {}) {
    return {
      apikey: secretKey,
      ...(isLegacyJwt ? { Authorization: `Bearer ${secretKey}` } : {}),
      ...extra
    };
  }

  async function request(endpointPath, { method = 'GET', headers = {}, body, context = 'storage' } = {}) {
    try {
      return await fetchImpl(`${origin}${endpointPath}`, {
        method,
        headers: authHeaders(headers),
        body,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw mapNetworkError(error);
    }
  }

  const filename = (id, extension) => `photos/${id}.${extension}`;
  const CORE_COLS = 'created_at,expires_at,width,height,video_status,video_content_type';
  const EXTENDED_COLS = `${CORE_COLS},photo_bytes,video_bytes,photo_storage,video_storage,photo_drive_id,video_drive_id,archive_status,archive_error,archive_attempts,archive_lease_until,archived_at,download_photo_count,download_video_count`;
  let migration002Supported = null; // null = unknown, true = 002 applied, false = 001-only fallback

  function isMissingColumnError(status, body) {
    if (status !== 400 && status !== 404) return false;
    const code = String(body?.code || '');
    const msg = String(body?.message || '').toLowerCase();
    return code === '42703' || code === 'PGRST204' || (msg.includes('column') && msg.includes('does not exist')) || msg.includes('could not find the');
  }

  function rowToMeta(row) {
    if (!row) return null;
    const meta = {
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      width: Number(row.width),
      height: Number(row.height),
      videoStatus: row.video_status || 'none',
      ...(row.video_content_type ? { videoContentType: row.video_content_type } : {})
    };
    if (row.photo_bytes !== undefined) meta.photoBytes = Number(row.photo_bytes) || 0;
    if (row.video_bytes !== undefined) meta.videoBytes = Number(row.video_bytes) || 0;
    if (row.photo_storage !== undefined) meta.photoStorage = row.photo_storage || 'supabase';
    if (row.video_storage !== undefined) meta.videoStorage = row.video_storage || 'none';
    if (row.photo_drive_id) meta.photoDriveId = String(row.photo_drive_id);
    if (row.video_drive_id) meta.videoDriveId = String(row.video_drive_id);
    if (row.archive_status !== undefined) meta.archiveStatus = row.archive_status || 'local';
    if (row.archive_error) meta.archiveError = String(row.archive_error);
    if (row.archive_attempts !== undefined) meta.archiveAttempts = Number(row.archive_attempts) || 0;
    if (row.archive_lease_until !== undefined) meta.archiveLeaseUntil = Number(row.archive_lease_until) || 0;
    if (row.archived_at) meta.archivedAt = Number(row.archived_at);
    if (row.download_photo_count !== undefined) meta.downloadPhotoCount = Number(row.download_photo_count) || 0;
    if (row.download_video_count !== undefined) meta.downloadVideoCount = Number(row.download_video_count) || 0;
    return meta;
  }

  function metaToRow(id, meta, extended) {
    const base = {
      id,
      created_at: Number(meta.createdAt),
      expires_at: Number(meta.expiresAt),
      width: Number(meta.width),
      height: Number(meta.height),
      video_status: meta.videoStatus || 'none',
      video_content_type: meta.videoContentType || null
    };
    if (!extended) return base;
    return {
      ...base,
      photo_bytes: Number(meta.photoBytes) || 0,
      video_bytes: Number(meta.videoBytes) || 0,
      photo_storage: meta.photoStorage || 'supabase',
      video_storage: meta.videoStorage || (meta.videoStatus === 'ready' ? 'supabase' : 'none'),
      photo_drive_id: meta.photoDriveId || null,
      video_drive_id: meta.videoDriveId || null,
      archive_status: meta.archiveStatus || 'local',
      archive_error: meta.archiveError || null,
      archive_attempts: Number(meta.archiveAttempts) || 0,
      archive_lease_until: Number(meta.archiveLeaseUntil) || 0,
      archived_at: meta.archivedAt ? Number(meta.archivedAt) : null,
      download_photo_count: Number(meta.downloadPhotoCount) || 0,
      download_video_count: Number(meta.downloadVideoCount) || 0
    };
  }

  async function readObject(objectPath, { range = null } = {}) {
    const response = await request(
      `/storage/v1/object/authenticated/${encodeURIComponent(bucketName)}/${encodeObjectPath(objectPath)}`,
      { method: 'GET', headers: range ? { Range: range } : {}, context: 'storage' }
    );
    if (response.ok || response.status === 206 || response.status === 416) return response;
    const body = parseErrorBody(await response.text().catch(() => ''));
    if (isStorageNotFound(response.status, body)) return null;
    throw mapSupabaseHttpError(response.status, body, response.headers, 'storage');
  }

  async function uploadObject(objectPath, bytes, contentType) {
    const response = await request(
      `/storage/v1/object/${encodeURIComponent(bucketName)}/${encodeObjectPath(objectPath)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'x-upsert': 'true' },
        body: bytes,
        context: 'storage'
      }
    );
    if (response.ok) return;
    const body = parseErrorBody(await response.text().catch(() => ''));
    throw mapSupabaseHttpError(response.status, body, response.headers, 'storage');
  }

  async function deleteObjects(prefixes) {
    const list = prefixes.filter(Boolean);
    if (!list.length) return;
    const response = await request(`/storage/v1/object/${encodeURIComponent(bucketName)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: list }),
      context: 'storage'
    });
    if (response.ok) return;
    const body = parseErrorBody(await response.text().catch(() => ''));
    if (isStorageNotFound(response.status, body)) return;
    throw mapSupabaseHttpError(response.status, body, response.headers, 'storage');
  }

  return {
    mode: 'supabase',
    connectOrigin: origin,
    bucket: bucketName,
    imagePath: id => filename(id, 'png'),
    videoPath: (id, type) => filename(id, videoExtension(type)),

    async createSignedUpload(objectPath) {
      const response = await request(
        `/storage/v1/object/upload/sign/${encodeURIComponent(bucketName)}/${encodeObjectPath(objectPath)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ upsert: true }),
          context: 'storage'
        }
      );
      const rawText = await response.text().catch(() => '');
      const body = parseErrorBody(rawText);
      if (!response.ok) throw mapSupabaseHttpError(response.status, body, response.headers, 'storage');
      const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (!rawUrl) {
        throw Object.assign(new Error('Supabase 업로드 URL을 생성하지 못했어요.'), { status: 503, code: 'SUPABASE_STORAGE_ERROR' });
      }
      let resolved;
      if (/^https?:\/\//i.test(rawUrl)) resolved = new URL(rawUrl);
      else if (rawUrl.startsWith('/storage/v1/')) resolved = new URL(rawUrl, origin);
      else resolved = new URL(`/storage/v1${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`, origin);
      if (resolved.origin !== origin) {
        throw Object.assign(new Error('Supabase 업로드 주소가 올바르지 않아요.'), { status: 503, code: 'SUPABASE_STORAGE_ERROR' });
      }
      return { uploadUrl: resolved.toString(), token: typeof body.token === 'string' ? body.token : '' };
    },

    async readMetadata(id) {
      const tryExtended = migration002Supported !== false;
      const selectCols = tryExtended ? EXTENDED_COLS : CORE_COLS;
      let response = await request(
        `/rest/v1/booth_photos?id=eq.${encodeURIComponent(id)}&select=${selectCols}&limit=1`,
        { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
      );
      let rawText = await response.text().catch(() => '');
      let body = parseErrorBody(rawText);
      if (!response.ok && tryExtended && isMissingColumnError(response.status, body)) {
        migration002Supported = false;
        response = await request(
          `/rest/v1/booth_photos?id=eq.${encodeURIComponent(id)}&select=${CORE_COLS}&limit=1`,
          { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
        );
        rawText = await response.text().catch(() => '');
        body = parseErrorBody(rawText);
      } else if (response.ok && tryExtended) {
        migration002Supported = true;
      }
      if (!response.ok) throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      return rowToMeta(rows[0]);
    },

    async saveMetadata(id, meta) {
      const tryExtended = migration002Supported !== false;
      let response = await request('/rest/v1/booth_photos?on_conflict=id', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(metaToRow(id, meta, tryExtended)),
        context: 'db'
      });
      if (!response.ok && tryExtended) {
        const body = parseErrorBody(await response.text().catch(() => ''));
        if (isMissingColumnError(response.status, body)) {
          migration002Supported = false;
          response = await request('/rest/v1/booth_photos?on_conflict=id', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'resolution=merge-duplicates,return=minimal'
            },
            body: JSON.stringify(metaToRow(id, meta, false)),
            context: 'db'
          });
          if (response.ok) return;
          const retryBody = parseErrorBody(await response.text().catch(() => ''));
          throw mapSupabaseHttpError(response.status, retryBody, response.headers, 'db');
        }
        throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      }
      if (response.ok) {
        if (tryExtended) migration002Supported = true;
        return;
      }
      const body = parseErrorBody(await response.text().catch(() => ''));
      throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
    },

    async save(id, bytes, meta) {
      await uploadObject(filename(id, 'png'), bytes, 'image/png');
      await this.saveMetadata(id, { ...meta, photoBytes: Buffer.byteLength(bytes), photoStorage: meta.photoStorage || 'supabase' });
    },

    async readImage(id) {
      const response = await readObject(filename(id, 'png'));
      if (!response) return null;
      return Buffer.from(await response.arrayBuffer());
    },

    async readVideo(id, type) {
      const response = await readObject(filename(id, videoExtension(type)));
      if (!response) return null;
      return Buffer.from(await response.arrayBuffer());
    },

    async saveVideo(id, bytes, type) {
      await uploadObject(filename(id, videoExtension(type)), bytes, type);
    },

    async removeVideo(id, type) {
      await deleteObjects([filename(id, videoExtension(type))]);
    },

    async removeStagingObject(objectPath) {
      if (typeof objectPath !== 'string' || !/^photos\/[a-f0-9]{64}\.(png|mp4|webm)$/.test(objectPath)) return;
      await deleteObjects([objectPath]);
    },

    async sendVideo(id, type, req, res) {
      const range = req.get('range');
      const response = await readObject(filename(id, videoExtension(type)), { range: range || null });
      if (!response) return res.status(404).end();
      if (req.method === 'HEAD') {
        res.set('Accept-Ranges', 'bytes');
        const len = response.headers.get('content-length');
        if (len) res.set('Content-Length', len);
        await response.body?.cancel?.().catch(() => {});
        return res.status(200).end();
      }
      if (response.status === 416) {
        await response.body?.cancel?.().catch(() => {});
        const cr = response.headers.get('content-range');
        if (cr) res.set('Content-Range', cr);
        return res.status(416).end();
      }
      if (range && response.status === 200) {
        // Upstream ignored Range header; fall back to exact byte-range slicing.
        const bytes = Buffer.from(await response.arrayBuffer());
        return sendVideoBytes(bytes, req, res);
      }
      res.status(response.status);
      res.set('Accept-Ranges', 'bytes');
      const len = response.headers.get('content-length');
      const cr = response.headers.get('content-range');
      if (len) res.set('Content-Length', len);
      if (cr) res.set('Content-Range', cr);
      if (!response.body) return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    },

    async sendImage(id, res, req = null) {
      const response = await readObject(filename(id, 'png'));
      if (!response) return res.status(404).end();
      const len = response.headers.get('content-length');
      if (len) res.set('Content-Length', len);
      if (req?.method === 'HEAD') {
        await response.body?.cancel?.().catch(() => {});
        return res.status(200).end();
      }
      if (!response.body) return res.status(404).end();
      await pipeline(Readable.fromWeb(response.body), res);
    },

    async claimArchiveLease(id, { now = Date.now(), leaseMs = 60000 } = {}) {
      if (migration002Supported === false) return false;
      const leaseUntil = now + leaseMs;
      const response = await request(
        `/rest/v1/booth_photos?id=eq.${encodeURIComponent(id)}&archive_lease_until=lte.${Math.floor(now)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify({ archive_status: 'archiving', archive_lease_until: leaseUntil }),
          context: 'db'
        }
      );
      const rawText = await response.text().catch(() => '');
      const body = parseErrorBody(rawText);
      if (!response.ok) {
        if (isMissingColumnError(response.status, body)) { migration002Supported = false; return false; }
        throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      }
      migration002Supported = true;
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      return Array.isArray(rows) && rows.length > 0;
    },

    async listPendingArchives({ now = Date.now(), limit = 10 } = {}) {
      if (migration002Supported === false) return [];
      const capped = Math.max(1, Math.min(25, Number(limit) || 10));
      const response = await request(
        `/rest/v1/booth_photos?archive_status=in.(pending,failed)&expires_at=gt.${Math.floor(now)}&archive_lease_until=lte.${Math.floor(now)}&select=id,${EXTENDED_COLS}&order=created_at.asc&limit=${capped}`,
        { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
      );
      const rawText = await response.text().catch(() => '');
      const body = parseErrorBody(rawText);
      if (!response.ok) {
        if (isMissingColumnError(response.status, body)) { migration002Supported = false; return []; }
        throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      }
      migration002Supported = true;
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      return rows.map(row => ({ id: row.id, meta: rowToMeta(row) }));
    },

    async recordDownload(id, kind) {
      if (migration002Supported === false) return;
      const col = kind === 'video' ? 'download_video_count' : 'download_photo_count';
      const current = await this.readMetadata(id).catch(() => null);
      if (!current || migration002Supported === false) return;
      const nextCount = (kind === 'video' ? current.downloadVideoCount || 0 : current.downloadPhotoCount || 0) + 1;
      await request(`/rest/v1/booth_photos?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ [col]: nextCount }),
        context: 'db'
      }).catch(() => {});
    },

    async getOpsSummary({ todayStartMs, now = Date.now() } = {}) {
      const tryExtended = migration002Supported !== false;
      const cols = tryExtended
        ? 'created_at,expires_at,video_status,photo_bytes,video_bytes,archive_status,download_photo_count,download_video_count'
        : 'created_at,expires_at,video_status';
      let response = await request(
        `/rest/v1/booth_photos?select=${cols}&order=created_at.desc&limit=1000`,
        { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
      );
      let rawText = await response.text().catch(() => '');
      let body = parseErrorBody(rawText);
      if (!response.ok && tryExtended && isMissingColumnError(response.status, body)) {
        migration002Supported = false;
        response = await request(
          '/rest/v1/booth_photos?select=created_at,expires_at,video_status&order=created_at.desc&limit=1000',
          { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
        );
        rawText = await response.text().catch(() => '');
        body = parseErrorBody(rawText);
      } else if (response.ok && tryExtended) {
        migration002Supported = true;
      }
      if (!response.ok) throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      let todayTeams = 0, activeTeams = 0, totalFinalPhotoBytes = 0, totalFinalVideoBytes = 0;
      let pendingArchiveCount = 0, failedArchiveCount = 0, archivedCount = 0;
      let approxTransferBytes = 0, measuredTeams = 0;
      for (const r of rows) {
        const created = Number(r.created_at) || 0;
        const expires = Number(r.expires_at) || 0;
        const pBytes = Number(r.photo_bytes) || 0;
        const vBytes = Number(r.video_bytes) || 0;
        if (todayStartMs && created >= todayStartMs) todayTeams += 1;
        if (expires > now) activeTeams += 1;
        totalFinalPhotoBytes += pBytes;
        totalFinalVideoBytes += vBytes;
        if (pBytes > 0) measuredTeams += 1;
        const status = r.archive_status || 'local';
        if (status === 'pending' || status === 'archiving') pendingArchiveCount += 1;
        else if (status === 'failed') failedArchiveCount += 1;
        else if (status === 'archived') archivedCount += 1;
        approxTransferBytes += pBytes * (Number(r.download_photo_count) || 0) + vBytes * (Number(r.download_video_count) || 0);
      }
      return {
        migration002Applied: migration002Supported === true,
        todayTeams,
        activeTeams,
        totalTeamsRecorded: rows.length,
        totalFinalPhotoBytes,
        totalFinalVideoBytes,
        avgBytesPerTeam: measuredTeams > 0 ? Math.round((totalFinalPhotoBytes + totalFinalVideoBytes) / measuredTeams) : 0,
        pendingArchiveCount,
        failedArchiveCount,
        archivedCount,
        approxTransferBytes
      };
    },

    async remove(id) {
      await deleteObjects(['png', 'mp4', 'webm'].map(ext => filename(id, ext)));
      const response = await request(`/rest/v1/booth_photos?id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
        context: 'db'
      });
      if (!response.ok) {
        const body = parseErrorBody(await response.text().catch(() => ''));
        throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      }
    },

    async listIds() { return []; },

    async readSignalDoc(key) {
      assertSignalKey(key);
      const response = await request(
        `/rest/v1/booth_signals?key=eq.${encodeURIComponent(key)}&select=data,etag&limit=1`,
        { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
      );
      const rawText = await response.text().catch(() => '');
      const body = parseErrorBody(rawText);
      if (!response.ok) throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      const row = rows[0];
      return row ? { data: row.data, etag: String(row.etag) } : null;
    },

    async createSignalDoc(key, data) {
      assertSignalKey(key);
      const etag = randomBytes(12).toString('hex');
      const nowMs = Date.now();
      const expiresAt = Number(data?.expiresAt) || nowMs + DEFAULT_SIGNAL_TTL_MS;
      const response = await request('/rest/v1/booth_signals', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify({
          key,
          room_id: key.slice(0, 32),
          data,
          etag,
          expires_at: expiresAt,
          updated_at: nowMs
        }),
        context: 'db'
      });
      if (response.ok) return { etag };
      const body = parseErrorBody(await response.text().catch(() => ''));
      if (response.status === 409 || String(body?.code || '') === '23505') {
        throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
      }
      throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
    },

    async writeSignalDoc(key, data, { ifMatch } = {}) {
      assertSignalKey(key);
      const etag = randomBytes(12).toString('hex');
      const nowMs = Date.now();
      const expiresAt = Number(data?.expiresAt) || nowMs + DEFAULT_SIGNAL_TTL_MS;
      if (ifMatch) {
        const response = await request(
          `/rest/v1/booth_signals?key=eq.${encodeURIComponent(key)}&etag=eq.${encodeURIComponent(String(ifMatch))}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              Prefer: 'return=representation'
            },
            body: JSON.stringify({
              data,
              etag,
              updated_at: nowMs,
              ...(data?.expiresAt ? { expires_at: Number(data.expiresAt) } : {})
            }),
            context: 'db'
          }
        );
        const rawText = await response.text().catch(() => '');
        const body = parseErrorBody(rawText);
        if (!response.ok) throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
        const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
        if (!Array.isArray(rows) || rows.length === 0) {
          throw Object.assign(new Error('Signal conflict'), { code: 'CONFLICT' });
        }
        return { etag };
      }

      const response = await request('/rest/v1/booth_signals?on_conflict=key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({
          key,
          room_id: key.slice(0, 32),
          data,
          etag,
          expires_at: expiresAt,
          updated_at: nowMs
        }),
        context: 'db'
      });
      if (response.ok) return { etag };
      const body = parseErrorBody(await response.text().catch(() => ''));
      throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
    },

    async removeSignalDocs(keys) {
      const valid = keys.filter(key => typeof key === 'string' && SIGNAL_KEY.test(key));
      if (!valid.length) return;
      const response = await request(`/rest/v1/booth_signals?key=in.(${valid.join(',')})`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
        context: 'db'
      });
      if (response.ok) return;
      const body = parseErrorBody(await response.text().catch(() => ''));
      throw mapSupabaseHttpError(response.status, body, response.headers, 'db');
    },

    async listSignalKeys() { return []; },

    async cleanupExpired({ now = Date.now(), limit = 50 } = {}) {
      const cutoff = Math.floor(Number(now));
      // 1) Purge expired signaling docs.
      const sigRes = await request(`/rest/v1/booth_signals?expires_at=lte.${cutoff}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
        context: 'db'
      });
      if (!sigRes.ok) {
        const body = parseErrorBody(await sigRes.text().catch(() => ''));
        throw mapSupabaseHttpError(sigRes.status, body, sigRes.headers, 'db');
      }

      // 2) Purge bounded batch of expired photos (private storage objects + metadata rows).
      const photoRes = await request(
        `/rest/v1/booth_photos?expires_at=lte.${cutoff}&select=id&limit=${Math.max(1, Math.min(100, Number(limit) || 50))}`,
        { method: 'GET', headers: { Accept: 'application/json' }, context: 'db' }
      );
      const rawText = await photoRes.text().catch(() => '');
      const body = parseErrorBody(rawText);
      if (!photoRes.ok) throw mapSupabaseHttpError(photoRes.status, body, photoRes.headers, 'db');
      const rows = Array.isArray(body) ? body : JSON.parse(rawText || '[]');
      const ids = rows.map(r => r?.id).filter(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
      if (!ids.length) return { purgedPhotos: 0 };

      const prefixes = ids.flatMap(id => ['png', 'mp4', 'webm'].map(ext => filename(id, ext)));
      await deleteObjects(prefixes);
      const delRes = await request(`/rest/v1/booth_photos?id=in.(${ids.join(',')})`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
        context: 'db'
      });
      if (!delRes.ok) {
        const delBody = parseErrorBody(await delRes.text().catch(() => ''));
        throw mapSupabaseHttpError(delRes.status, delBody, delRes.headers, 'db');
      }
      return { purgedPhotos: ids.length };
    },

    async healthCheck() {
      const dbRes = await request('/rest/v1/booth_signals?select=key&limit=1', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        context: 'db'
      });
      if (!dbRes.ok) {
        const body = parseErrorBody(await dbRes.text().catch(() => ''));
        throw mapSupabaseHttpError(dbRes.status, body, dbRes.headers, 'db');
      }
      const bucketRes = await request(`/storage/v1/bucket/${encodeURIComponent(bucketName)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        context: 'storage'
      });
      if (!bucketRes.ok) {
        const body = parseErrorBody(await bucketRes.text().catch(() => ''));
        throw mapSupabaseHttpError(bucketRes.status, body, bucketRes.headers, 'storage');
      }
      let migration002Applied = migration002Supported === true;
      if (migration002Supported === null) {
        const mRes = await request('/rest/v1/booth_photos?select=archive_status&limit=1', {
          method: 'GET',
          headers: { Accept: 'application/json' },
          context: 'db'
        });
        if (mRes.ok) { migration002Supported = true; migration002Applied = true; }
        else {
          const mBody = parseErrorBody(await mRes.text().catch(() => ''));
          if (isMissingColumnError(mRes.status, mBody)) { migration002Supported = false; migration002Applied = false; }
        }
      }
      return { ok: true, mode: 'supabase', migration002Applied };
    }
  };
}
