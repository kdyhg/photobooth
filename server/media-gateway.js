import { createHmac, timingSafeEqual } from 'node:crypto';

function base64UrlEncode(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function base64UrlDecode(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}

function hmacSign(secret, payloadB64) {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

function equalStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function createMediaGatewayClient({
  url = process.env.MEDIA_GATEWAY_URL,
  secret = process.env.MEDIA_GATEWAY_SECRET,
  now = Date.now,
  fetchImpl = globalThis.fetch
} = {}) {
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  const rawSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!rawUrl || !rawSecret) {
    return {
      enabled: false,
      origin: null,
      checkHealth: async () => ({ configured: false, ok: false, code: 'GATEWAY_UNCONFIGURED' })
    };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('MEDIA_GATEWAY_URL must be a valid HTTP(S) origin.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error('MEDIA_GATEWAY_URL must be a clean HTTP(S) origin without credentials or query strings.');
  }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('MEDIA_GATEWAY_URL must use HTTPS outside localhost.');
  }
  if (rawSecret.length < 32) {
    throw new Error('MEDIA_GATEWAY_SECRET must have at least 32 characters.');
  }
  const baseOrigin = parsed.origin;
  const basePath = parsed.pathname.replace(/\/+$/, '');

  function signToken(payload) {
    const encoded = base64UrlEncode(JSON.stringify(payload));
    const sig = hmacSign(rawSecret, encoded);
    return `${encoded}.${sig}`;
  }

  function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const expected = hmacSign(rawSecret, parts[0]);
    if (!equalStrings(expected, parts[1])) return null;
    let payload;
    try {
      payload = JSON.parse(base64UrlDecode(parts[0]));
    } catch {
      return null;
    }
    if (!payload || typeof payload !== 'object' || Number(payload.exp) <= now()) return null;
    return payload;
  }

  function createDownloadUrl({ id, kind, target, fileId, objectPath, contentType, filename, disposition = 'inline', linkExpiresAt, ttlMs = 15 * 60000 }) {
    const exp = Math.min(Number(linkExpiresAt) || (now() + ttlMs), now() + ttlMs);
    if (exp <= now()) return null;
    const cap = signToken({
      v: 1,
      op: 'download',
      id,
      kind,
      target,
      ...(fileId ? { fileId } : {}),
      ...(objectPath ? { objectPath } : {}),
      contentType,
      filename,
      disposition,
      exp
    });
    return `${baseOrigin}${basePath}/media?cap=${encodeURIComponent(cap)}`;
  }

  function createUploadUrl({ id, kind, target, objectPath, contentType, maxBytes = 12 * 1024 * 1024, day, name, boothKey, ttlMs = 5 * 60000 }) {
    const cap = signToken({
      v: 1,
      op: 'upload',
      id,
      kind,
      target,
      ...(objectPath ? { objectPath } : {}),
      ...(day ? { day } : {}),
      ...(name ? { name } : {}),
      ...(boothKey ? { boothKey } : {}),
      contentType,
      maxBytes,
      exp: now() + ttlMs
    });
    return `${baseOrigin}${basePath}/upload?cap=${encodeURIComponent(cap)}`;
  }

  function verifyUploadReceipt(receiptToken, { expectedId, expectedKind, expectedContentType }) {
    const payload = verifyToken(receiptToken);
    if (!payload || payload.v !== 1 || payload.op !== 'receipt') return null;
    if (payload.id !== expectedId || payload.kind !== expectedKind) return null;
    if (expectedContentType && payload.contentType !== expectedContentType) return null;
    const size = Number(payload.size);
    if (!Number.isInteger(size) || size <= 0 || size > 12 * 1024 * 1024) return null;
    return payload;
  }

  async function checkHealth({ timeoutMs = 4500 } = {}) {
    const endpoint = `${baseOrigin}${basePath}/healthz`;
    const started = now();
    try {
      const response = await fetchImpl(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      const latencyMs = Math.max(0, now() - started);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok !== true) {
        return {
          configured: true,
          ok: false,
          status: response.status,
          latencyMs,
          code: response.ok ? 'GATEWAY_UNHEALTHY' : `GATEWAY_HTTP_${response.status}`
        };
      }
      return {
        configured: true,
        ok: true,
        status: response.status,
        latencyMs,
        driveConfigured: typeof data.driveConfigured === 'boolean' ? data.driveConfigured : null
      };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return {
        configured: true,
        ok: false,
        latencyMs: Math.max(0, now() - started),
        code: isTimeout ? 'GATEWAY_TIMEOUT' : 'GATEWAY_UNREACHABLE'
      };
    }
  }

  return {
    enabled: true,
    origin: baseOrigin,
    signToken,
    verifyToken,
    createDownloadUrl,
    createUploadUrl,
    verifyUploadReceipt,
    checkHealth
  };
}
