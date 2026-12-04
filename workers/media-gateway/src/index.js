// Cloudflare Workers FREE Media Transfer Gateway for "우리의 네컷"
// - Native Web Fetch + Web Crypto only (stays well within Free 10ms CPU limit)
// - No image/video encoding, no full-file buffering on download, strict HMAC capabilities
// - Fixed allowlisted upstreams (Google Drive API v3 + configured Supabase Storage origin)
// - Exact CORS origin matching ALLOWED_ORIGIN; server secrets never exposed to clients.

const DRIVE_FILE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SINGLE_RANGE = /^bytes=(\d+-\d*|\d*-\d+)$/;
const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const WEBM_SIG = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ALLOWED_CONTENT_TYPES = new Set(['image/png', 'video/mp4', 'video/webm']);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedDriveToken = null;
let cachedDriveExpiresAt = 0;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signToken(secret, payload) {
  const key = await importHmacKey(secret);
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64)));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function verifyToken(secret, token, nowMs = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32 || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  let sigBytes;
  try {
    sigBytes = fromBase64Url(parts[1]);
  } catch {
    return null;
  }
  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(parts[0]));
  if (!valid) return null;
  let payload;
  try {
    payload = JSON.parse(decoder.decode(fromBase64Url(parts[0])));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Number(payload.exp) <= nowMs) return null;
  return payload;
}

function corsHeaders(request, env) {
  const allowed = typeof env?.ALLOWED_ORIGIN === 'string' ? env.ALLOWED_ORIGIN.trim() : '';
  const origin = request.headers.get('Origin') || '';
  if (!allowed || origin !== allowed) return {};
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range, X-Upsert, X-Media-Cap',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Content-Disposition, Accept-Ranges',
    'Vary': 'Origin'
  };
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

function sanitizeRange(rangeHeader) {
  if (!rangeHeader) return null;
  const trimmed = rangeHeader.trim();
  if (trimmed.includes(',') || !SINGLE_RANGE.test(trimmed)) return 'INVALID';
  return trimmed;
}

function validateHeaderBytes(head, contentType) {
  if (contentType === 'image/png') {
    if (head.length < 24) return { ok: false, reason: 'PNG header too short' };
    for (let i = 0; i < 8; i++) if (head[i] !== PNG_SIG[i]) return { ok: false, reason: 'Invalid PNG signature' };
    const ihdr = String.fromCharCode(head[12], head[13], head[14], head[15]);
    if (ihdr !== 'IHDR') return { ok: false, reason: 'Missing IHDR' };
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const validDims = ((width === 600 || width === 1200) && height === 1800) || (width === 1800 && height === 1200);
    if (!validDims) return { ok: false, reason: 'Unsupported PNG dimensions' };
    return { ok: true, width, height };
  }
  if (contentType === 'video/mp4') {
    if (head.length < 12) return { ok: false, reason: 'MP4 header too short' };
    const box = String.fromCharCode(head[4], head[5], head[6], head[7]);
    if (box !== 'ftyp') return { ok: false, reason: 'Invalid MP4 signature' };
    return { ok: true };
  }
  if (contentType === 'video/webm') {
    if (head.length < 4) return { ok: false, reason: 'WebM header too short' };
    for (let i = 0; i < 4; i++) if (head[i] !== WEBM_SIG[i]) return { ok: false, reason: 'Invalid WebM signature' };
    return { ok: true };
  }
  return { ok: false, reason: 'Unsupported content type' };
}

function encodeObjectPath(objectPath) {
  return String(objectPath).split('/').map(s => encodeURIComponent(s)).join('/');
}

function supabaseAuthHeaders(secretKey) {
  const headers = { apikey: secretKey };
  if (JWT_SHAPE.test(secretKey)) headers.Authorization = `Bearer ${secretKey}`;
  return headers;
}

async function getDriveAccessToken(env, fetchImpl, nowMs = Date.now()) {
  if (cachedDriveToken && nowMs < cachedDriveExpiresAt - 60000) return cachedDriveToken;
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret, GOOGLE_REFRESH_TOKEN: refreshToken } = env;
  if (!clientId || !clientSecret || !refreshToken) {
    throw Object.assign(new Error('Drive OAuth not configured on gateway'), { status: 503, code: 'GATEWAY_DRIVE_UNCONFIGURED' });
  }
  const oauthUrl = env.GOOGLE_OAUTH_URL || 'https://oauth2.googleapis.com/token';
  const res = await fetchImpl(oauthUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });
  if (!res.ok) throw Object.assign(new Error(`Drive token HTTP ${res.status}`), { status: 503, code: 'DRIVE_AUTH_ERROR' });
  const data = await res.json();
  if (!data.access_token) throw Object.assign(new Error('Missing Drive access token'), { status: 503, code: 'DRIVE_AUTH_ERROR' });
  cachedDriveToken = data.access_token;
  cachedDriveExpiresAt = nowMs + Number(data.expires_in || 3600) * 1000;
  return cachedDriveToken;
}

async function driveFetch(env, fetchImpl, url, options = {}, nowMs = Date.now()) {
  let token = await getDriveAccessToken(env, fetchImpl, nowMs);
  let res = await fetchImpl(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    cachedDriveToken = null;
    token = await getDriveAccessToken(env, fetchImpl, nowMs);
    res = await fetchImpl(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
  }
  return res;
}

async function resolveDriveFolder(env, fetchImpl, day, nowMs) {
  const apiOrigin = env.DRIVE_API_ORIGIN || 'https://www.googleapis.com';
  const root = env.GOOGLE_DRIVE_FOLDER_ID;
  if (!root) throw Object.assign(new Error('Missing GOOGLE_DRIVE_FOLDER_ID'), { status: 503, code: 'GATEWAY_DRIVE_UNCONFIGURED' });
  const safeRoot = String(root).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const safeDay = String(day).replace(/[^0-9-]/g, '');
  const q = `'${safeRoot}' in parents and name = '${safeDay}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const listRes = await driveFetch(env, fetchImpl, `${apiOrigin}/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1' })}`, {}, nowMs);
  if (!listRes.ok) throw Object.assign(new Error(`Drive folder list HTTP ${listRes.status}`), { status: 503, code: 'DRIVE_API_ERROR' });
  const listData = await listRes.json();
  if (listData.files?.length) return listData.files[0].id;
  const createRes = await driveFetch(env, fetchImpl, `${apiOrigin}/drive/v3/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: safeDay, mimeType: 'application/vnd.google-apps.folder', parents: [root] })
  }, nowMs);
  if (!createRes.ok) throw Object.assign(new Error(`Drive folder create HTTP ${createRes.status}`), { status: 503, code: 'DRIVE_API_ERROR' });
  const created = await createRes.json();
  return created.id;
}

async function handleDownload(request, env, cap, cors, fetchImpl, nowMs) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { error: 'Method not allowed' }, cors);
  }
  const range = sanitizeRange(request.headers.get('Range'));
  if (range === 'INVALID') {
    return new Response(null, { status: 416, headers: { 'Cache-Control': 'no-store, private', ...cors } });
  }
  const disposition = cap.disposition === 'attachment' ? 'attachment' : 'inline';
  const safeFilename = String(cap.filename || (cap.kind === 'photo' ? 'our-four-moments.png' : 'photobooth-timelapse.mp4')).replace(/["\\\r\n]/g, '');
  const baseHeaders = {
    'Content-Type': cap.contentType,
    'Content-Disposition': `${disposition}; filename="${safeFilename}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...cors
  };

  if (cap.target === 'drive') {
    if (!DRIVE_FILE_ID.test(String(cap.fileId || ''))) {
      return jsonResponse(400, { error: 'Invalid Drive file ID' }, cors);
    }
    const apiOrigin = env.DRIVE_API_ORIGIN || 'https://www.googleapis.com';
    if (request.method === 'HEAD') {
      const infoRes = await driveFetch(env, fetchImpl, `${apiOrigin}/drive/v3/files/${encodeURIComponent(cap.fileId)}?fields=size,mimeType`, {}, nowMs);
      if (infoRes.status === 404) return jsonResponse(404, { error: 'File not found' }, cors);
      if (!infoRes.ok) return jsonResponse(503, { error: 'Upstream Drive unavailable', code: 'DRIVE_API_ERROR' }, cors);
      const info = await infoRes.json();
      return new Response(null, {
        status: 200,
        headers: { ...baseHeaders, ...(info.size !== undefined ? { 'Content-Length': String(info.size) } : {}) }
      });
    }
    const upstream = await driveFetch(
      env,
      fetchImpl,
      `${apiOrigin}/drive/v3/files/${encodeURIComponent(cap.fileId)}?alt=media`,
      { method: 'GET', headers: range ? { Range: range } : {} },
      nowMs
    );
    if (upstream.status === 404) return jsonResponse(404, { error: 'File not found' }, cors);
    if (upstream.status === 416) {
      return new Response(null, { status: 416, headers: { 'Cache-Control': 'no-store, private', ...(upstream.headers.get('Content-Range') ? { 'Content-Range': upstream.headers.get('Content-Range') } : {}), ...cors } });
    }
    if (!upstream.ok && upstream.status !== 206) {
      return jsonResponse(503, { error: 'Upstream Drive error', code: 'DRIVE_API_ERROR' }, cors);
    }
    const outHeaders = new Headers(baseHeaders);
    for (const h of ['Content-Length', 'Content-Range']) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  }

  if (cap.target === 'supabase') {
    const supabaseOrigin = env.SUPABASE_URL ? new URL(env.SUPABASE_URL).origin : '';
    const supabaseKey = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
    const bucket = env.SUPABASE_BUCKET || 'photobooth';
    if (!supabaseOrigin || !supabaseKey || !cap.objectPath || !/^photos\/[a-f0-9]{64}\.(png|mp4|webm)$/.test(cap.objectPath)) {
      return jsonResponse(503, { error: 'Gateway Supabase configuration invalid', code: 'GATEWAY_CONFIG_ERROR' }, cors);
    }
    const upstream = await fetchImpl(
      `${supabaseOrigin}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(cap.objectPath)}`,
      {
        method: request.method === 'HEAD' ? 'GET' : 'GET',
        headers: { ...supabaseAuthHeaders(supabaseKey), ...(range ? { Range: range } : {}) }
      }
    );
    if (upstream.status === 404 || upstream.status === 400) {
      return jsonResponse(404, { error: 'File not found' }, cors);
    }
    if (upstream.status === 416) {
      return new Response(null, { status: 416, headers: { 'Cache-Control': 'no-store, private', ...cors } });
    }
    if (!upstream.ok && upstream.status !== 206) {
      return jsonResponse(503, { error: 'Upstream Storage error', code: 'SUPABASE_STORAGE_ERROR' }, cors);
    }
    const outHeaders = new Headers(baseHeaders);
    for (const h of ['Content-Length', 'Content-Range']) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }
    if (request.method === 'HEAD') {
      await upstream.body?.cancel?.().catch(() => {});
      return new Response(null, { status: 200, headers: outHeaders });
    }
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  }

  return jsonResponse(400, { error: 'Unsupported target' }, cors);
}

async function readBoundedAndValidate(request, contentType, maxBytes) {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error('Payload too large'), { status: 413 });
  }
  if (!request.body) throw Object.assign(new Error('Empty body'), { status: 400 });
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('Payload too large'), { status: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const check = validateHeaderBytes(bytes, contentType);
  if (!check.ok) throw Object.assign(new Error(check.reason), { status: 400 });
  if (contentType === 'image/png') {
    if (bytes.length < 57) throw Object.assign(new Error('PNG truncated'), { status: 400 });
    const tail = String.fromCharCode(bytes[bytes.length - 8], bytes[bytes.length - 7], bytes[bytes.length - 6], bytes[bytes.length - 5]);
    if (tail !== 'IEND') throw Object.assign(new Error('PNG missing IEND'), { status: 400 });
  } else if (bytes.length < 32) {
    throw Object.assign(new Error('Video file too short'), { status: 400 });
  }
  return { bytes, size: bytes.length, width: check.width, height: check.height };
}

async function handleUpload(request, env, cap, cors, fetchImpl, nowMs) {
  if (request.method !== 'PUT') return jsonResponse(405, { error: 'Method not allowed' }, cors);
  if (!ALLOWED_CONTENT_TYPES.has(cap.contentType)) return jsonResponse(400, { error: 'Unsupported content type' }, cors);
  const maxBytes = Math.min(12 * 1024 * 1024, Number(cap.maxBytes) || 12 * 1024 * 1024);

  let validated;
  try {
    validated = await readBoundedAndValidate(request, cap.contentType, maxBytes);
  } catch (error) {
    return jsonResponse(error.status || 400, { error: error.message || 'Invalid media payload' }, cors);
  }

  let fileId = null;
  let objectPath = null;

  if (cap.target === 'drive') {
    const apiOrigin = env.DRIVE_API_ORIGIN || 'https://www.googleapis.com';
    const parent = await resolveDriveFolder(env, fetchImpl, cap.day || 'photobooth', nowMs);
    const safeParent = String(parent).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const safeKey = String(cap.boothKey || `${cap.id}:${cap.kind}`).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const dedupQ = `'${safeParent}' in parents and appProperties has { key='boothKey' and value='${safeKey}' } and trashed = false`;
    const foundRes = await driveFetch(env, fetchImpl, `${apiOrigin}/drive/v3/files?${new URLSearchParams({ q: dedupQ, fields: 'files(id)', pageSize: '1' })}`, {}, nowMs);
    const foundData = foundRes.ok ? await foundRes.json() : {};
    if (foundData.files?.length && foundData.files[0].id) {
      fileId = foundData.files[0].id;
    } else {
      // Resumable upload initiation + binary PUT avoids base64/multipart overhead.
      const initRes = await driveFetch(env, fetchImpl, `${apiOrigin}/upload/drive/v3/files?uploadType=resumable&fields=id`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': cap.contentType,
          'X-Upload-Content-Length': String(validated.size)
        },
        body: JSON.stringify({
          name: cap.name || `${cap.id.slice(0, 6)}-${cap.kind}`,
          parents: [parent],
          appProperties: { boothKey: cap.boothKey || `${cap.id}:${cap.kind}` }
        })
      }, nowMs);
      if (!initRes.ok) return jsonResponse(503, { error: 'Drive resumable init failed', code: 'DRIVE_API_ERROR' }, cors);
      const sessionUrl = initRes.headers.get('Location');
      if (!sessionUrl || new URL(sessionUrl).origin !== new URL(apiOrigin).origin) {
        return jsonResponse(503, { error: 'Invalid Drive upload session origin', code: 'DRIVE_API_ERROR' }, cors);
      }
      const putRes = await fetchImpl(sessionUrl, {
        method: 'PUT',
        headers: { 'Content-Type': cap.contentType, 'Content-Length': String(validated.size) },
        body: validated.bytes
      });
      if (!putRes.ok) return jsonResponse(503, { error: 'Drive upload failed', code: 'DRIVE_API_ERROR' }, cors);
      const created = await putRes.json();
      if (!created?.id) return jsonResponse(503, { error: 'Missing Drive file ID', code: 'DRIVE_API_ERROR' }, cors);
      fileId = created.id;
    }
  } else if (cap.target === 'supabase') {
    const supabaseOrigin = env.SUPABASE_URL ? new URL(env.SUPABASE_URL).origin : '';
    const supabaseKey = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
    const bucket = env.SUPABASE_BUCKET || 'photobooth';
    if (!supabaseOrigin || !supabaseKey || !cap.objectPath || !/^photos\/[a-f0-9]{64}\.(png|mp4|webm)$/.test(cap.objectPath)) {
      return jsonResponse(503, { error: 'Gateway Supabase config invalid', code: 'GATEWAY_CONFIG_ERROR' }, cors);
    }
    const upRes = await fetchImpl(
      `${supabaseOrigin}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(cap.objectPath)}`,
      {
        method: 'POST',
        headers: { ...supabaseAuthHeaders(supabaseKey), 'Content-Type': cap.contentType, 'x-upsert': 'true' },
        body: validated.bytes
      }
    );
    if (!upRes.ok) return jsonResponse(503, { error: 'Supabase upload failed', code: 'SUPABASE_STORAGE_ERROR' }, cors);
    objectPath = cap.objectPath;
  } else {
    return jsonResponse(400, { error: 'Unsupported upload target' }, cors);
  }

  const receipt = await signToken(env.MEDIA_GATEWAY_SECRET, {
    v: 1,
    op: 'receipt',
    id: cap.id,
    kind: cap.kind,
    target: cap.target,
    ...(fileId ? { fileId } : {}),
    ...(objectPath ? { objectPath } : {}),
    size: validated.size,
    ...(validated.width ? { width: validated.width, height: validated.height } : {}),
    contentType: cap.contentType,
    exp: nowMs + 10 * 60000
  });

  return jsonResponse(200, {
    ok: true,
    receipt,
    size: validated.size,
    ...(validated.width ? { width: validated.width, height: validated.height } : {})
  }, cors);
}

export function createGatewayHandler({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  return async function handleRequest(request, env) {
    const cors = corsHeaders(request, env);
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      if (!cors['Access-Control-Allow-Origin']) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '600' } });
    }
    if (url.pathname === '/healthz') {
      return jsonResponse(200, {
        ok: true,
        gateway: 'photobooth-media',
        driveConfigured: Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET && env?.GOOGLE_REFRESH_TOKEN && env?.GOOGLE_DRIVE_FOLDER_ID),
        supabaseConfigured: Boolean(env?.SUPABASE_URL && (env?.SUPABASE_SECRET_KEY || env?.SUPABASE_SERVICE_ROLE_KEY))
      }, cors);
    }

    const capToken = url.searchParams.get('cap') || request.headers.get('X-Media-Cap') || '';
    const nowMs = now();
    const cap = await verifyToken(env?.MEDIA_GATEWAY_SECRET, capToken, nowMs);
    if (!cap || cap.v !== 1) {
      return jsonResponse(401, { error: 'Invalid or expired media capability' }, cors);
    }

    try {
      if (url.pathname === '/media' && cap.op === 'download') {
        return await handleDownload(request, env, cap, cors, fetchImpl, nowMs);
      }
      if (url.pathname === '/upload' && cap.op === 'upload') {
        return await handleUpload(request, env, cap, cors, fetchImpl, nowMs);
      }
      return jsonResponse(403, { error: 'Capability does not match endpoint' }, cors);
    } catch (error) {
      return jsonResponse(error.status || 503, { error: 'Media gateway upstream error', code: error.code || 'GATEWAY_ERROR' }, cors);
    }
  };
}

export function resetGatewayTokenCacheForTests() {
  cachedDriveToken = null;
  cachedDriveExpiresAt = 0;
}

const defaultHandler = createGatewayHandler();

export default {
  fetch(request, env) {
    return defaultHandler(request, env);
  }
};
