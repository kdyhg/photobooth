import { randomBytes } from 'node:crypto';

const DRIVE_FILE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SINGLE_RANGE = /^bytes=(\d+-\d*|\d*-\d+)$/;

function kstStamp(createdAt) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(createdAt));
  const p = type => parts.find(part => part.type === type).value;
  return { day: `${p('year')}-${p('month')}-${p('day')}`, compact: `${p('year')}${p('month')}${p('day')}-${p('hour')}${p('minute')}` };
}

export function driveAssetName({ id, type, createdAt, kind }) {
  const { day, compact } = kstStamp(createdAt);
  const name = `${compact}-${id.slice(0, 6)}-${kind === 'photo' ? 'photo.png' : `timelapse.${type === 'video/mp4' ? 'mp4' : 'webm'}`}`;
  return { day, name, boothKey: `${id}:${kind}` };
}

export function assertDriveFileId(fileId) {
  if (typeof fileId !== 'string' || !DRIVE_FILE_ID.test(fileId)) {
    throw Object.assign(new Error('올바르지 않은 Drive 파일 식별자예요.'), { status: 400, code: 'INVALID_DRIVE_FILE_ID' });
  }
  return fileId;
}

export function sanitizeRangeHeader(range) {
  if (typeof range !== 'string' || !range.trim()) return null;
  const trimmed = range.trim();
  // Allow only a single byte range; reject multi-range or malformed headers.
  if (trimmed.includes(',') || !SINGLE_RANGE.test(trimmed)) return 'INVALID';
  return trimmed;
}

function isRetryableDriveError(status, bodyText = '') {
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded|backendError/i.test(bodyText)) return true;
  return false;
}

function mapDriveError(status, bodyText = '') {
  if (status === 401) return Object.assign(new Error('Google Drive 인증이 만료되었거나 올바르지 않아요.'), { status: 503, code: 'DRIVE_AUTH_ERROR' });
  if (status === 403 && /storageQuotaExceeded/i.test(bodyText)) return Object.assign(new Error('Google Drive 저장 용량이 가득 찼어요.'), { status: 503, code: 'DRIVE_QUOTA_EXCEEDED' });
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded/i.test(bodyText)) return Object.assign(new Error('Google Drive 요청 한도가 잠시 초과되었어요.'), { status: 429, code: 'DRIVE_RATE_LIMITED' });
  if (status === 403) return Object.assign(new Error('Google Drive 접근 권한을 확인해 주세요.'), { status: 503, code: 'DRIVE_PERMISSION_DENIED' });
  if (status === 404) return Object.assign(new Error('Google Drive 파일을 찾지 못했어요.'), { status: 404, code: 'DRIVE_NOT_FOUND' });
  if (status === 429) return Object.assign(new Error('Google Drive 요청이 집중되었어요. 잠시 후 다시 시도해 주세요.'), { status: 429, code: 'DRIVE_RATE_LIMITED' });
  return Object.assign(new Error(`Drive API HTTP ${status}`), { status: 503, code: 'DRIVE_API_ERROR' });
}

// Optional or primary server-only Google Drive REST v3 integration. Never sends credentials or Drive URLs to clients.
export function createDriveBackup({
  env = process.env,
  fetch: request = globalThis.fetch,
  now = Date.now,
  oauthUrl = 'https://oauth2.googleapis.com/token',
  apiOrigin = 'https://www.googleapis.com',
  retryDelay = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    GOOGLE_REFRESH_TOKEN: refreshToken,
    GOOGLE_DRIVE_FOLDER_ID: root
  } = env;

  if (![clientId, clientSecret, refreshToken, root].every(value => typeof value === 'string' && value.trim())) {
    return {
      enabled: false,
      backup: async () => {},
      uploadAsset: async () => { throw Object.assign(new Error('Google Drive OAuth 환경변수 4개가 설정되지 않았어요.'), { status: 503, code: 'DRIVE_CONFIG_MISSING' }); },
      openMedia: async () => { throw Object.assign(new Error('Google Drive OAuth 환경변수 4개가 설정되지 않았어요.'), { status: 503, code: 'DRIVE_CONFIG_MISSING' }); },
      getQuota: async () => null
    };
  }

  let token = null, expires = 0, tokenJob = null;
  let quotaCache = null, quotaCachedAt = 0;
  const folders = new Map(), jobs = new Map();

  async function accessToken() {
    if (token && now() < expires - 60000) return token;
    if (!tokenJob) {
      tokenJob = (async () => {
        const response = await request(oauthUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token'
          }),
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw Object.assign(new Error(`Drive token HTTP ${response.status}`), { status: 503, code: 'DRIVE_AUTH_ERROR' });
        const data = await response.json();
        if (!data.access_token) throw Object.assign(new Error('Drive token missing'), { status: 503, code: 'DRIVE_AUTH_ERROR' });
        token = data.access_token;
        expires = now() + Number(data.expires_in || 3600) * 1000;
        return token;
      })().finally(() => { tokenJob = null; });
    }
    return tokenJob;
  }

  async function rawApi(url, options = {}, { retries = 2, timeoutMs = 25000, externalSignal } = {}) {
    let refreshed = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const timeoutSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
      const signal = externalSignal && timeoutSignal
        ? AbortSignal.any([externalSignal, timeoutSignal])
        : (externalSignal || timeoutSignal);
      const response = await request(url, {
        ...options,
        headers: { ...options.headers, Authorization: `Bearer ${await accessToken()}` },
        ...(signal ? { signal } : {})
      });
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        token = null;
        await response.body?.cancel?.().catch(() => {});
        attempt -= 1;
        continue;
      }
      if (response.ok || response.status === 206 || response.status === 416) return response;
      const errText = await response.text().catch(() => '');
      if (attempt < retries && isRetryableDriveError(response.status, errText)) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(4000, retryAfter * 1000)
          : Math.min(2000, 250 * (2 ** attempt));
        await retryDelay(waitMs);
        continue;
      }
      throw mapDriveError(response.status, errText);
    }
  }

  async function apiJson(url, options = {}, cfg = {}) {
    const response = await rawApi(url, options, cfg);
    return response.json();
  }

  const quote = value => String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  async function folder(day) {
    if (!folders.has(day)) {
      const job = (async () => {
        const query = `'${quote(root)}' in parents and name = '${day}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const found = await apiJson(`${apiOrigin}/drive/v3/files?${new URLSearchParams({ q: query, fields: 'files(id)', pageSize: '100' })}`);
        if (found.files?.length) return found.files[0].id;
        const created = await apiJson(`${apiOrigin}/drive/v3/files?fields=id`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: day, mimeType: 'application/vnd.google-apps.folder', parents: [root] })
        });
        return created.id;
      })();
      folders.set(day, job);
      job.catch(() => { if (folders.get(day) === job) folders.delete(day); });
      if (folders.size > 32) folders.delete(folders.keys().next().value);
    }
    return folders.get(day);
  }

  async function uploadAsset({ id, bytes, type, createdAt, kind }) {
    const { day, name, boothKey } = driveAssetName({ id, type, createdAt, kind });
    const parent = await folder(day);
    // appProperties deduplicates across serverless instances and dropped responses.
    const q = `'${quote(parent)}' in parents and appProperties has { key='boothKey' and value='${quote(boothKey)}' } and trashed = false`;
    const found = await apiJson(`${apiOrigin}/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id,size)', pageSize: '1' })}`);
    if (found.files?.length && found.files[0].id) {
      return {
        fileId: found.files[0].id,
        size: Number(found.files[0].size) || Buffer.byteLength(bytes),
        reused: true
      };
    }

    const payload = Buffer.from(bytes);
    const boundary = `photobooth-${randomBytes(12).toString('hex')}`;
    const metadata = { name, parents: [parent], appProperties: { boothKey } };
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`),
      payload,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    const created = await apiJson(`${apiOrigin}/upload/drive/v3/files?uploadType=multipart&fields=id,size`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    }, { retries: 2, timeoutMs: 45000 });
    if (!created?.id) throw Object.assign(new Error('Drive upload did not return file ID'), { status: 503, code: 'DRIVE_API_ERROR' });
    return {
      fileId: created.id,
      size: Number(created.size) || payload.length,
      reused: false
    };
  }

  async function backup(asset) {
    const key = `${asset.id}:${asset.kind}`;
    if (jobs.has(key)) return jobs.get(key);
    const job = uploadAsset(asset)
      .catch(error => { console.error('Drive backup failed:', error.message); })
      .finally(() => jobs.delete(key));
    jobs.set(key, job);
    return job;
  }

  async function openMedia(fileId, { method = 'GET', range = null, signal } = {}) {
    const safeId = assertDriveFileId(fileId);
    const cleanRange = sanitizeRangeHeader(range);
    if (cleanRange === 'INVALID') {
      return { status: 416, headers: new Headers(), body: null };
    }
    if (method === 'HEAD') {
      const info = await apiJson(`${apiOrigin}/drive/v3/files/${encodeURIComponent(safeId)}?fields=size,mimeType`, {}, { retries: 1, timeoutMs: 15000, externalSignal: signal });
      const headers = new Headers({
        'Accept-Ranges': 'bytes',
        ...(info.size !== undefined ? { 'Content-Length': String(info.size) } : {}),
        ...(info.mimeType ? { 'Content-Type': String(info.mimeType) } : {})
      });
      return { status: 200, headers, body: null };
    }
    const headers = cleanRange ? { Range: cleanRange } : {};
    const response = await rawApi(
      `${apiOrigin}/drive/v3/files/${encodeURIComponent(safeId)}?alt=media`,
      { method: 'GET', headers },
      { retries: 1, timeoutMs: 55000, externalSignal: signal }
    );
    return { status: response.status, headers: response.headers, body: response.body };
  }

  async function getQuota({ force = false } = {}) {
    if (!force && quotaCache && now() - quotaCachedAt < 60000) return quotaCache;
    const data = await apiJson(`${apiOrigin}/drive/v3/about?fields=storageQuota`, {}, { retries: 1, timeoutMs: 12000 });
    const q = data?.storageQuota || {};
    const limit = q.limit !== undefined && q.limit !== null && q.limit !== '' ? Number(q.limit) : null;
    const usage = Number(q.usage || 0);
    const usageInDrive = Number(q.usageInDrive || 0);
    const usageInDriveTrash = Number(q.usageInDriveTrash || 0);
    const remaining = limit !== null && Number.isFinite(limit) ? Math.max(0, limit - usage) : null;
    quotaCache = { limit, usage, usageInDrive, usageInDriveTrash, remaining, fetchedAt: now() };
    quotaCachedAt = now();
    return quotaCache;
  }

  return { enabled: true, backup, uploadAsset, openMedia, getQuota };
}
