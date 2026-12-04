import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';

const ROOM_ID = /^[a-f0-9]{32}$/;
const CAP_TOKEN = /^[a-f0-9]{64}$/;
const CLIENT_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const ICE_URL = /^(stuns?|turns?):[^\s]+$/i;
const MAX_BATCH = 20;
const MAX_TOTAL_MESSAGES = 300;
const MAX_RETAINED_MESSAGES = 120;
const MAX_SDP_LENGTH = 24000;
const MAX_CANDIDATE_LENGTH = 2048;
const CLOSED_RETENTION_MS = 30000;

const ROLE_TYPES = Object.freeze({
  sender: new Set(['offer', 'ice', 'bye', 'status']),
  host: new Set(['answer', 'ice', 'restart', 'bye'])
});

const hashHex = value => createHash('sha256').update(String(value)).digest('hex');
function equalHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export const DEFAULT_STUN_SERVERS = Object.freeze([
  Object.freeze({ urls: Object.freeze(['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302']) })
]);

export function parseIceServers(env = process.env) {
  const raw = typeof env?.WEBRTC_ICE_SERVERS === 'string' ? env.WEBRTC_ICE_SERVERS.trim() : '';
  if (!raw) return DEFAULT_STUN_SERVERS.map(entry => ({ urls: [...entry.urls] }));
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('WEBRTC_ICE_SERVERS must be a valid JSON array.'); }
  if (!Array.isArray(parsed) || parsed.length > 8) throw new Error('WEBRTC_ICE_SERVERS must be a JSON array with at most 8 entries.');
  return parsed.map(entry => {
    if (!isPlainObject(entry)) throw new Error('Each WEBRTC_ICE_SERVERS entry must be an object.');
    const urls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === 'string' ? [entry.urls] : [];
    if (!urls.length || urls.length > 8 || urls.some(url => typeof url !== 'string' || !ICE_URL.test(url))) {
      throw new Error('Each WEBRTC_ICE_SERVERS entry requires valid stun:/stuns:/turn:/turns: urls.');
    }
    const server = { urls: Array.isArray(entry.urls) ? urls : urls[0] };
    if (entry.username !== undefined) {
      if (typeof entry.username !== 'string' || entry.username.length > 256) throw new Error('Invalid ICE username.');
      server.username = entry.username;
    }
    if (entry.credential !== undefined) {
      if (typeof entry.credential !== 'string' || entry.credential.length > 256) throw new Error('Invalid ICE credential.');
      server.credential = entry.credential;
    }
    return server;
  });
}

export function hasStunServer(iceServers = []) {
  return iceServers.some(entry => {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    return urls.some(url => /^stuns?:/i.test(String(url)));
  });
}

export function hasTurnServer(iceServers = []) {
  return iceServers.some(entry => {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    return urls.some(url => /^turns?:/i.test(String(url)));
  });
}

function sanitizeMessage(role, raw) {
  if (!isPlainObject(raw) || typeof raw.type !== 'string' || !ROLE_TYPES[role]?.has(raw.type)) {
    throw httpError(400, '허용되지 않는 카메라 신호 형식이에요.');
  }
  const clientId = raw.clientId === undefined ? undefined : String(raw.clientId);
  if (clientId !== undefined && !CLIENT_ID.test(clientId)) throw httpError(400, '신호 식별자가 올바르지 않아요.');
  let gen;
  if (raw.gen !== undefined) {
    if (!Number.isInteger(raw.gen) || raw.gen < 0 || raw.gen > 10000) throw httpError(400, '신호 세대 번호가 올바르지 않아요.');
    gen = raw.gen;
  }
  const metaFields = { ...(clientId ? { clientId } : {}), ...(gen !== undefined ? { gen } : {}) };
  const { type, payload } = raw;
  if (type === 'offer' || type === 'answer') {
    if (!isPlainObject(payload) || payload.type !== type || typeof payload.sdp !== 'string' || !payload.sdp.length || payload.sdp.length > MAX_SDP_LENGTH) {
      throw httpError(400, '연결 SDP 정보가 올바르지 않아요.');
    }
    return { type, payload: { type, sdp: payload.sdp }, ...metaFields };
  }
  if (type === 'ice') {
    if (payload === null) return { type, payload: null, ...metaFields };
    if (!isPlainObject(payload) || typeof payload.candidate !== 'string' || payload.candidate.length > MAX_CANDIDATE_LENGTH) {
      throw httpError(400, '네트워크 후보 정보가 올바르지 않아요.');
    }
    const candidate = { candidate: payload.candidate };
    if (payload.sdpMid !== undefined && payload.sdpMid !== null) {
      if (typeof payload.sdpMid !== 'string' || payload.sdpMid.length > 64) throw httpError(400, '네트워크 후보 정보가 올바르지 않아요.');
      candidate.sdpMid = payload.sdpMid;
    }
    if (payload.sdpMLineIndex !== undefined && payload.sdpMLineIndex !== null) {
      if (!Number.isInteger(payload.sdpMLineIndex) || payload.sdpMLineIndex < 0 || payload.sdpMLineIndex > 64) throw httpError(400, '네트워크 후보 정보가 올바르지 않아요.');
      candidate.sdpMLineIndex = payload.sdpMLineIndex;
    }
    if (payload.usernameFragment !== undefined && payload.usernameFragment !== null) {
      if (typeof payload.usernameFragment !== 'string' || payload.usernameFragment.length > 64) throw httpError(400, '네트워크 후보 정보가 올바르지 않아요.');
      candidate.usernameFragment = payload.usernameFragment;
    }
    return { type, payload: candidate, ...metaFields };
  }
  if (type === 'restart' || type === 'bye') {
    const reason = isPlainObject(payload) && typeof payload.reason === 'string' ? payload.reason.slice(0, 64) : '';
    return { type, payload: reason ? { reason } : {}, ...metaFields };
  }
  if (type === 'status') {
    if (!isPlainObject(payload)) throw httpError(400, '상태 신호 형식이 올바르지 않아요.');
    const safe = {};
    if (typeof payload.state === 'string') safe.state = payload.state.slice(0, 32);
    if (typeof payload.facingMode === 'string') safe.facingMode = payload.facingMode.slice(0, 32);
    if (Number.isFinite(payload.width) && payload.width >= 0 && payload.width <= 8192) safe.width = Math.round(payload.width);
    if (Number.isFinite(payload.height) && payload.height >= 0 && payload.height <= 8192) safe.height = Math.round(payload.height);
    if (Number.isFinite(payload.fps) && payload.fps >= 0 && payload.fps <= 240) safe.fps = Math.round(payload.fps);
    if (JSON.stringify(safe).length > 512) throw httpError(400, '상태 신호 크기가 너무 커요.');
    return { type, payload: safe, ...metaFields };
  }
  throw httpError(400, '지원하지 않는 신호 형식이에요.');
}

export function createSignaling({
  storage,
  secret,
  joinTtlMs = 10 * 60000,
  roomTtlMs = 4 * 3600000,
  iceServers = [],
  now = () => Date.now()
}) {
  if (!Number.isFinite(joinTtlMs) || joinTtlMs <= 0) throw new Error('signalingJoinTtlMs must be positive.');
  if (!Number.isFinite(roomTtlMs) || roomTtlMs <= 0) throw new Error('signalingRoomTtlMs must be positive.');
  const supported = typeof storage?.readSignalDoc === 'function' &&
    typeof storage?.createSignalDoc === 'function' &&
    typeof storage?.writeSignalDoc === 'function' &&
    typeof storage?.removeSignalDocs === 'function';

  function requireStore() {
    if (!supported) throw httpError(503, '원격 카메라 신호 저장소가 준비되지 않았어요.');
  }
  const boothDigest = cookie => createHmac('sha256', secret).update(String(cookie || '')).digest('hex');
  const roomKeys = roomId => [`${roomId}-meta`, `${roomId}-claim`, `${roomId}-box-host`, `${roomId}-box-sender`];

  async function readRoomState(roomId) {
    requireStore();
    if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) throw httpError(404, '카메라 연결 세션을 찾지 못했어요.');
    const [metaDoc, claimDoc] = await Promise.all([
      storage.readSignalDoc(`${roomId}-meta`),
      storage.readSignalDoc(`${roomId}-claim`)
    ]);
    if (!metaDoc?.data) throw httpError(404, '카메라 연결 세션을 찾지 못했어요.');
    return { meta: metaDoc.data, metaEtag: metaDoc.etag, claim: claimDoc?.data || null };
  }

  async function ensureActive(roomId, { meta, metaEtag, claim }) {
    const t = now();
    if (meta.closed) throw httpError(410, '카메라 연결이 종료되었어요.', 'CLOSED');
    if (t >= meta.expiresAt || (!claim && t >= meta.joinExpiresAt)) {
      await storage.removeSignalDocs(roomKeys(roomId)).catch(() => {});
      throw httpError(410, '카메라 연결 유효 시간이 지났어요. 아이패드에서 새 QR을 만들어 주세요.', 'EXPIRED');
    }
    return { meta, metaEtag, claim };
  }

  function verifyRoleAuth({ role, token, boothCookie, isBoothAuthenticated, meta, claim }) {
    if (role !== 'host' && role !== 'sender') throw httpError(403, '카메라 역할이 올바르지 않아요.');
    if (typeof token !== 'string' || !CAP_TOKEN.test(token)) throw httpError(401, '카메라 연결 인증이 필요해요.');
    if (role === 'host') {
      if (!isBoothAuthenticated || !equalHex(boothDigest(boothCookie), meta.boothHash) || !equalHex(hashHex(token), meta.hostHash)) {
        throw httpError(403, '이 카메라 세션에 대한 호스트 권한이 없어요.');
      }
      return;
    }
    if (!claim || !equalHex(hashHex(token), claim.sessionHash)) {
      throw httpError(403, '이 카메라 세션에 대한 송신 권한이 없어요.');
    }
  }

  return {
    iceServers,
    hasStun: hasStunServer(iceServers),
    hasTurn: hasTurnServer(iceServers),
    async createRoom({ boothCookie, origin }) {
      requireStore();
      const hostToken = randomBytes(32).toString('hex');
      const senderToken = randomBytes(32).toString('hex');
      const createdAt = now();
      const joinExpiresAt = createdAt + Math.min(joinTtlMs, roomTtlMs);
      const expiresAt = createdAt + roomTtlMs;
      let roomId = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        roomId = randomBytes(16).toString('hex');
        try {
          await storage.createSignalDoc(`${roomId}-meta`, {
            roomId,
            hostHash: hashHex(hostToken),
            senderHash: hashHex(senderToken),
            boothHash: boothDigest(boothCookie),
            createdAt,
            joinExpiresAt,
            expiresAt,
            closed: false
          });
          break;
        } catch (error) {
          // Guard against dropped-response internal SDK retry causing EEXIST on a fresh room key.
          if (error?.code === 'EEXIST' && attempt < 2) continue;
          throw error;
        }
      }
      // Keep the sender capability strictly in the URL fragment, never in query strings or server logs.
      const senderUrl = `${origin}/camera.html#room=${roomId}&token=${senderToken}`;
      const qr = await QRCode.toDataURL(senderUrl, { width: 320, margin: 4, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
      return { roomId, hostToken, senderUrl, qr, createdAt, joinExpiresAt, expiresAt, iceServers, hasStun: hasStunServer(iceServers), hasTurn: hasTurnServer(iceServers) };
    },

    async joinRoom({ roomId, senderToken }) {
      if (typeof senderToken !== 'string' || !CAP_TOKEN.test(senderToken)) throw httpError(401, '카메라 연결 코드가 올바르지 않아요.');
      const state = await readRoomState(roomId);
      const { meta, claim } = await ensureActive(roomId, state);
      if (!equalHex(hashHex(senderToken), meta.senderHash)) throw httpError(401, '카메라 연결 코드가 올바르지 않아요.');
      if (now() >= meta.joinExpiresAt) throw httpError(410, '연결 QR의 유효 시간이 지났어요. 아이패드에서 새 QR을 만들어 주세요.', 'EXPIRED');
      if (claim) throw httpError(409, '이미 다른 아이폰이 이 연결 코드로 접속해 있어요. 아이패드에서 새 연결 코드를 만들어 주세요.', 'ALREADY_CLAIMED');
      const senderSessionToken = randomBytes(32).toString('hex');
      try {
        await storage.createSignalDoc(`${roomId}-claim`, { claimedAt: now(), expiresAt: meta.expiresAt, sessionHash: hashHex(senderSessionToken) });
      } catch (error) {
        if (error?.code === 'EEXIST') {
          throw httpError(409, '이미 다른 아이폰이 이 연결 코드로 접속해 있어요. 아이패드에서 새 연결 코드를 만들어 주세요.', 'ALREADY_CLAIMED');
        }
        throw error;
      }
      return { roomId, senderSessionToken, expiresAt: meta.expiresAt, iceServers, hasStun: hasStunServer(iceServers), hasTurn: hasTurnServer(iceServers) };
    },

    async postSignals({ roomId, role, token, boothCookie, isBoothAuthenticated, messages }) {
      const state = await readRoomState(roomId);
      verifyRoleAuth({ role, token, boothCookie, isBoothAuthenticated, meta: state.meta, claim: state.claim });
      await ensureActive(roomId, state);
      if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_BATCH) {
        throw httpError(400, `한 번에 1~${MAX_BATCH}개의 신호만 전송할 수 있어요.`);
      }
      const clean = messages.map(entry => sanitizeMessage(role, entry));
      const boxKey = `${roomId}-box-${role}`;
      for (let attempt = 0; attempt < 6; attempt++) {
        const existing = await storage.readSignalDoc(boxKey);
        const box = existing?.data ? {
          seq: Number(existing.data.seq) || 0,
          total: Number(existing.data.total) || 0,
          expiresAt: state.meta.expiresAt,
          messages: Array.isArray(existing.data.messages) ? [...existing.data.messages] : []
        } : { seq: 0, total: 0, expiresAt: state.meta.expiresAt, messages: [] };
        const seenIds = new Set(box.messages.map(item => item.clientId).filter(Boolean));
        const toAppend = [];
        for (const msg of clean) {
          if (msg.clientId && seenIds.has(msg.clientId)) continue;
          if (msg.clientId) seenIds.add(msg.clientId);
          toAppend.push(msg);
        }
        if (box.total + toAppend.length > MAX_TOTAL_MESSAGES) {
          throw httpError(429, '이 세션의 신호 한도를 초과했어요. 아이패드에서 새 QR을 만들어 주세요.');
        }
        if (!toAppend.length) return { accepted: 0, seq: box.seq };
        const timestamp = now();
        for (const msg of toAppend) {
          box.seq += 1;
          box.total += 1;
          box.messages.push({ seq: box.seq, ...msg, at: timestamp });
        }
        if (box.messages.length > MAX_RETAINED_MESSAGES) {
          box.messages = box.messages.slice(-MAX_RETAINED_MESSAGES);
        }
        try {
          if (existing) await storage.writeSignalDoc(boxKey, box, { ifMatch: existing.etag });
          else await storage.createSignalDoc(boxKey, box);
          return { accepted: toAppend.length, seq: box.seq };
        } catch (error) {
          if ((error?.code === 'CONFLICT' || error?.code === 'EEXIST') && attempt < 5) {
            await new Promise(resolve => setTimeout(resolve, 35 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      throw httpError(409, '신호 처리가 겹쳤어요. 다시 시도해 주세요.');
    },

    async pollSignals({ roomId, role, token, boothCookie, isBoothAuthenticated, after = 0 }) {
      const state = await readRoomState(roomId);
      verifyRoleAuth({ role, token, boothCookie, isBoothAuthenticated, meta: state.meta, claim: state.claim });
      const { meta, claim } = await ensureActive(roomId, state);
      const cursor = Number(after);
      if (!Number.isInteger(cursor) || cursor < 0) throw httpError(400, '신호 조회 위치가 올바르지 않아요.');
      const peerRole = role === 'host' ? 'sender' : 'host';
      const peerDoc = await storage.readSignalDoc(`${roomId}-box-${peerRole}`);
      const peerBox = peerDoc?.data;
      const messages = Array.isArray(peerBox?.messages) ? peerBox.messages.filter(item => item.seq > cursor) : [];
      const nextAfter = Math.max(cursor, Number(peerBox?.seq) || 0);
      return {
        roomId,
        senderJoined: !!claim,
        expiresAt: meta.expiresAt,
        joinExpiresAt: meta.joinExpiresAt,
        messages,
        nextAfter
      };
    },

    async closeRoom({ roomId, role, token, boothCookie, isBoothAuthenticated }) {
      const state = await readRoomState(roomId);
      verifyRoleAuth({ role, token, boothCookie, isBoothAuthenticated, meta: state.meta, claim: state.claim });
      if (role === 'host') {
        if (!state.meta.closed) {
          await storage.writeSignalDoc(`${roomId}-meta`, { ...state.meta, closed: true, closedAt: now() }, { ifMatch: state.metaEtag }).catch(async error => {
            if (error?.code === 'CONFLICT') {
              const latest = await storage.readSignalDoc(`${roomId}-meta`);
              if (latest?.data && !latest.data.closed) await storage.writeSignalDoc(`${roomId}-meta`, { ...latest.data, closed: true, closedAt: now() });
            } else throw error;
          });
        }
        // Clean up signal mailboxes immediately while keeping closed meta/claim briefly so sender gets 410 CLOSED.
        await storage.removeSignalDocs([`${roomId}-box-host`, `${roomId}-box-sender`]).catch(() => {});
        return { closed: true };
      }
      // Sender closing notifies the host without prematurely destroying the host's audit of closure.
      if (!state.meta.closed && now() < state.meta.expiresAt) {
        await this.postSignals({ roomId, role: 'sender', token, boothCookie, isBoothAuthenticated, messages: [{ type: 'bye', payload: { reason: 'sender-closed' } }] }).catch(() => {});
      }
      return { closed: true };
    },

    async cleanup() {
      if (!supported || typeof storage.listSignalKeys !== 'function') return;
      const keys = await storage.listSignalKeys();
      const rooms = new Map();
      for (const key of keys) {
        const roomId = key.slice(0, 32);
        if (!rooms.has(roomId)) rooms.set(roomId, []);
        rooms.get(roomId).push(key);
      }
      const t = now();
      for (const [roomId, roomDocKeys] of rooms) {
        const [metaDoc, claimDoc] = await Promise.all([
          storage.readSignalDoc(`${roomId}-meta`),
          storage.readSignalDoc(`${roomId}-claim`)
        ]);
        const meta = metaDoc?.data;
        const expired = !meta || t >= meta.expiresAt || (!claimDoc?.data && t >= meta.joinExpiresAt);
        const closedOld = meta?.closed && t - (meta.closedAt || 0) >= CLOSED_RETENTION_MS;
        if (expired || closedOld) await storage.removeSignalDocs(roomDocKeys);
      }
    }
  };
}
