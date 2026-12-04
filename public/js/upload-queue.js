import { openBoothDb, completeTransaction } from './storage.js';

// Device-local IndexedDB queue for failed/offline final booth outputs.
// Stores ONLY final PNG and final silent timelapse video Blobs (never raw clips,
// individual 6 shots, or operator secrets). Enforces strict 20-team / 250 MiB caps
// with ZERO silent eviction, idempotent uploadId reuse, single-flight retry,
// exponential backoff with slow recovery probing, auth-401 pause, and permanent-4xx stop.

export const MAX_PENDING_TEAMS = 20;
export const MAX_PENDING_BYTES = 250 * 1024 * 1024; // 250 MiB
const STORAGE_HEADROOM_BYTES = 16 * 1024 * 1024; // 16 MiB safety margin when estimate() is available
const MAX_RECOVERY_LOG = 50;
const MAX_FAST_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 2000;
const MAX_FAST_BACKOFF_MS = 60000;
const DEFAULT_SLOW_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes slow recovery probe while app stays open
const TAB_LOCK_KEY = 'photobooth:queue-drain-lock';
const TAB_LOCK_TTL_MS = 35000;

function blobSize(blob) {
  return blob && typeof blob.size === 'number' && Number.isFinite(blob.size) ? blob.size : 0;
}

function recordBytes(record) {
  const computed = blobSize(record?.photoBlob) + blobSize(record?.videoBlob);
  return Math.max(computed, Number(record?.totalBytes) || 0);
}

function classifyStorageFailure(error) {
  const name = String(error?.name || '');
  const msg = String(error?.message || '');
  if (error?.code === 'IDB_BLOCKED') {
    return { code: 'IDB_BLOCKED', message: msg || '다른 탭이 기기 저장소를 사용 중이에요. 다른 부스 탭을 닫고 다시 시도해 주세요.' };
  }
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return { code: 'QUOTA_EXCEEDED', message: '기기 저장 공간이 가득 차 임시 보관하지 못했어요. 이 기기에 직접 저장해 주세요.' };
  }
  if (name === 'SecurityError' || /security|denied|access/i.test(msg)) {
    return { code: 'IDB_ACCESS_DENIED', message: '기기 저장소(IndexedDB) 접근이 차단되어 임시 보관할 수 없어요. 이 기기에 직접 저장해 주세요.' };
  }
  return { code: error?.code || 'IDB_UNAVAILABLE', message: msg || '기기 저장소(IndexedDB)에 접근하지 못했어요. 이 기기에 직접 저장해 주세요.' };
}

function summarizeRecord(record, inMemoryVideo = null) {
  const photoBytes = blobSize(record.photoBlob) || Number(record.photoBytes) || 0;
  const videoBytes = blobSize(record.videoBlob) || blobSize(inMemoryVideo?.blob) || Number(record.videoBytes) || 0;
  return {
    uploadId: record.uploadId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    status: record.status,
    layout: record.layout || 'strip',
    videoExpected: Boolean(record.videoExpected),
    photoUploaded: Boolean(record.photoUploaded),
    videoUploaded: Boolean(record.videoUploaded),
    videoUnavailable: Boolean(record.videoUnavailable),
    hasPhotoBlob: record.photoBlob instanceof Blob,
    hasVideoBlob: record.videoBlob instanceof Blob,
    hasInMemoryVideo: inMemoryVideo?.blob instanceof Blob,
    videoStorageError: inMemoryVideo?.message || record.videoStorageError || '',
    videoStorageErrorCode: inMemoryVideo?.code || record.videoStorageErrorCode || '',
    photoBytes,
    videoBytes,
    totalBytes: Math.max(photoBytes + (record.videoBlob instanceof Blob ? blobSize(record.videoBlob) : 0), Number(record.totalBytes) || 0),
    resultUrl: record.resultUrl || '',
    qrDataUrl: record.qrDataUrl || '',
    expiresAt: record.expiresAt || 0,
    attempts: Number(record.attempts) || 0,
    nextRetryAt: Number(record.nextRetryAt) || 0,
    lastError: record.lastError || '',
    lastErrorCode: record.lastErrorCode || ''
  };
}

function classifyHttpFailure(status, body, fallback, { isVideo = false } = {}) {
  const message = body?.error || fallback;
  const code = typeof body?.code === 'string' ? body.code : '';
  if (status === 401) {
    return Object.assign(new Error(message || '운영 PIN 재연결이 필요해요.'), { status: 401, code: 'AUTH_REQUIRED', kind: 'auth' });
  }
  if (isVideo && status === 404) {
    return Object.assign(
      new Error(message || '서버에서 연결할 기존 사진을 찾지 못했어요(만료되었거나 재연결 전 사진).'),
      { status: 404, code: code || 'PHOTO_NOT_FOUND', kind: 'permanent' }
    );
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return Object.assign(new Error(message || '전송할 수 없는 파일 형식이에요.'), { status, code: code || `HTTP_${status}`, kind: 'permanent' });
  }
  return Object.assign(new Error(message || `전송 실패(HTTP ${status})`), { status, code: code || `HTTP_${status}`, kind: 'retryable' });
}

function classifyError(error, { isVideo = false } = {}) {
  if (error?.kind) return error;
  const msg = String(error?.message || '');
  // Upstream direct-PUT 401 means the short-lived signed upload URL/cap expired, NOT booth PIN logout.
  if (error?.stage === 'direct-put' && (error?.status === 401 || /HTTP 401\b/.test(msg))) {
    return Object.assign(new Error('업로드 서명 유효 시간이 지나 다시 시도해요.'), { status: 401, code: 'UPLOAD_URL_EXPIRED', kind: 'retryable' });
  }
  if (/HTTP 401\b/.test(msg) || error?.status === 401) {
    return Object.assign(new Error(msg || '운영 PIN 재연결이 필요해요.'), { status: 401, code: 'AUTH_REQUIRED', kind: 'auth' });
  }
  if (isVideo && (error?.status === 404 || /HTTP 404\b/.test(msg))) {
    return Object.assign(new Error(msg || '서버에서 연결할 기존 사진을 찾지 못했어요(만료되었거나 재연결 전 사진).'), { status: 404, code: error?.code || 'PHOTO_NOT_FOUND', kind: 'permanent' });
  }
  if (/HTTP (400|413|415|422)\b/.test(msg) || [400, 413, 415, 422].includes(error?.status)) {
    return Object.assign(new Error(msg || '파일 형식 오류로 재시도할 수 없어요.'), { status: error?.status || 400, code: error?.code || 'PERMANENT_CLIENT_ERROR', kind: 'permanent' });
  }
  return Object.assign(new Error(msg || '네트워크 연결이 불안정해요.'), { status: error?.status || 0, code: error?.code || 'NETWORK_ERROR', kind: 'retryable' });
}

export async function readAllQueueRecords() {
  const db = await openBoothDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('uploadQueue').objectStore('uploadQueue').getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)));
    req.onerror = () => reject(req.error);
  });
}

export async function readQueueRecord(uploadId) {
  const db = await openBoothDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('uploadQueue').objectStore('uploadQueue').get(uploadId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function readRecoveryLog() {
  const db = await openBoothDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('recoveryLog').objectStore('recoveryLog').getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0)));
    req.onerror = () => reject(req.error);
  });
}

export function createUploadQueue({
  getSession,
  isTestMode = () => false,
  getForegroundUploadId = () => null,
  onAuthExpired = () => {},
  onChange = () => {},
  onItemCompleted = () => {},
  maxTeams = MAX_PENDING_TEAMS,
  maxBytes = MAX_PENDING_BYTES,
  baseBackoffMs = BASE_BACKOFF_MS,
  maxFastBackoffMs = MAX_FAST_BACKOFF_MS,
  slowBackoffMs = DEFAULT_SLOW_BACKOFF_MS,
  minWakeupMs = 250
} = {}) {
  const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const inMemoryVideos = new Map();
  let channel = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel('school-photobooth-queue');
      channel.onmessage = () => { emitChange(); };
    }
  } catch { /* Optional cross-tab broadcast. */ }

  let drainPromise = null;
  let retryTimer = 0;
  let disposed = false;

  function broadcast() {
    try { channel?.postMessage({ type: 'queue-updated', from: tabId, at: Date.now() }); } catch { /* Ignore. */ }
  }

  function emitChange() {
    if (!disposed) onChange();
  }

  async function withCrossTabLock(fn) {
    if (navigator.locks?.request) {
      return navigator.locks.request('school-photobooth-upload-queue', { ifAvailable: true }, async lock => {
        if (!lock) return { skipped: true };
        return fn();
      });
    }
    const now = Date.now();
    try {
      const existing = JSON.parse(localStorage.getItem(TAB_LOCK_KEY) || 'null');
      if (existing && existing.owner !== tabId && existing.until > now) {
        return { skipped: true };
      }
      localStorage.setItem(TAB_LOCK_KEY, JSON.stringify({ owner: tabId, until: now + TAB_LOCK_TTL_MS }));
    } catch { /* Ignore storage lock errors in private mode. */ }
    try {
      return await fn();
    } finally {
      try {
        const current = JSON.parse(localStorage.getItem(TAB_LOCK_KEY) || 'null');
        if (current?.owner === tabId) localStorage.removeItem(TAB_LOCK_KEY);
      } catch { /* Ignore. */ }
    }
  }

  async function checkCapacity(incomingBytes, existingUploadId = null) {
    const all = await readAllQueueRecords();
    const others = existingUploadId ? all.filter(item => item.uploadId !== existingUploadId) : all;
    const isNew = !existingUploadId || others.length === all.length;

    if (isNew && others.length >= maxTeams) {
      return {
        ok: false,
        code: 'QUEUE_COUNT_CAP',
        message: `기기 임시 보관 한도(최대 ${maxTeams}팀)에 도달했어요. 기존 대기 항목을 먼저 전송하거나 정리해 주세요.`
      };
    }

    const existingBytes = others.reduce((sum, item) => sum + recordBytes(item), 0);
    if (existingBytes + incomingBytes > maxBytes) {
      const capMb = Math.round(maxBytes / (1024 * 1024));
      return {
        ok: false,
        code: 'QUEUE_BYTES_CAP',
        message: `기기 임시 보관 용량 한도(${capMb}MB)를 초과해 자동 보관할 수 없어요. 이 기기에 직접 저장하거나 대기 항목을 먼저 전송해 주세요.`
      };
    }

    if (navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        if (Number.isFinite(est?.quota) && Number.isFinite(est?.usage) && est.quota > 0) {
          const free = est.quota - est.usage;
          if (free < incomingBytes + STORAGE_HEADROOM_BYTES) {
            return {
              ok: false,
              code: 'QUOTA_INSUFFICIENT',
              message: '기기 저장 공간 여유가 부족해 자동 보관하지 못했어요. 이 기기에 직접 저장하거나 저장 공간을 확보해 주세요.'
            };
          }
        }
      } catch { /* Proceed to actual IDB write if estimate fails. */ }
    }

    return { ok: true };
  }

  async function saveRecord(entry, { bypassCapacity = false } = {}) {
    if (isTestMode()) return { saved: false, code: 'TEST_MODE', message: '테스트 모드에서는 기기 전송 대기열에 보관하지 않아요.' };
    if (!entry?.uploadId) return { saved: false, code: 'INVALID_ENTRY', message: '전송 식별자가 올바르지 않아요.' };

    try {
      const existing = await readQueueRecord(entry.uploadId);
      const now = Date.now();
      const photoBlob = entry.photoBlob !== undefined ? entry.photoBlob : (existing?.photoBlob || null);
      const videoBlob = entry.videoBlob !== undefined ? entry.videoBlob : (existing?.videoBlob || null);
      const photoBytes = blobSize(photoBlob) || Number(entry.photoBytes ?? existing?.photoBytes) || 0;
      const videoBytes = blobSize(videoBlob) || Number(entry.videoBytes ?? existing?.videoBytes) || 0;
      const storedBlobBytes = blobSize(photoBlob) + blobSize(videoBlob);
      const existingStoredBytes = existing ? (blobSize(existing.photoBlob) + blobSize(existing.videoBlob)) : 0;
      const declaredTotal = Number(entry.totalBytes) || 0;
      const totalBytes = Math.max(storedBlobBytes, declaredTotal, existing ? 0 : (photoBytes + videoBytes));

      // Skip capacity check ONLY for existing-record metadata-only updates that do not increase stored bytes.
      const isMetadataOnlyUpdate = Boolean(existing) && storedBlobBytes <= existingStoredBytes && declaredTotal <= (Number(existing.totalBytes) || 0);
      if (!bypassCapacity && !isMetadataOnlyUpdate) {
        const capacity = await checkCapacity(totalBytes, existing ? entry.uploadId : null);
        if (!capacity.ok) {
          return { saved: false, code: capacity.code, message: capacity.message };
        }
      }

      const merged = {
        uploadId: entry.uploadId,
        ownerTabId: entry.ownerTabId || existing?.ownerTabId || tabId,
        createdAt: existing?.createdAt || entry.createdAt || now,
        updatedAt: now,
        status: entry.status || existing?.status || 'pending_photo',
        layout: entry.layout || existing?.layout || 'strip',
        photoBlob,
        videoBlob,
        videoMime: entry.videoMime || videoBlob?.type || existing?.videoMime || '',
        photoBytes,
        videoBytes,
        totalBytes,
        videoExpected: entry.videoExpected !== undefined ? Boolean(entry.videoExpected) : Boolean(existing?.videoExpected),
        photoUploaded: entry.photoUploaded !== undefined ? Boolean(entry.photoUploaded) : Boolean(existing?.photoUploaded),
        videoUploaded: entry.videoUploaded !== undefined ? Boolean(entry.videoUploaded) : Boolean(existing?.videoUploaded),
        videoUnavailable: entry.videoUnavailable !== undefined ? Boolean(entry.videoUnavailable) : Boolean(existing?.videoUnavailable),
        videoStorageError: entry.videoStorageError !== undefined ? entry.videoStorageError : (existing?.videoStorageError || ''),
        videoStorageErrorCode: entry.videoStorageErrorCode !== undefined ? entry.videoStorageErrorCode : (existing?.videoStorageErrorCode || ''),
        continuationToken: entry.continuationToken !== undefined ? entry.continuationToken : (existing?.continuationToken || ''),
        resultUrl: entry.resultUrl !== undefined ? entry.resultUrl : (existing?.resultUrl || ''),
        qrDataUrl: entry.qrDataUrl !== undefined ? entry.qrDataUrl : (existing?.qrDataUrl || ''),
        expiresAt: entry.expiresAt !== undefined ? entry.expiresAt : (existing?.expiresAt || 0),
        attempts: entry.attempts !== undefined ? entry.attempts : (existing?.attempts || 0),
        nextRetryAt: entry.nextRetryAt !== undefined ? entry.nextRetryAt : (existing?.nextRetryAt || 0),
        lastError: entry.lastError !== undefined ? entry.lastError : (existing?.lastError || ''),
        lastErrorCode: entry.lastErrorCode !== undefined ? entry.lastErrorCode : (existing?.lastErrorCode || '')
      };

      const db = await openBoothDb();
      const tx = db.transaction('uploadQueue', 'readwrite');
      tx.objectStore('uploadQueue').put(merged);
      await completeTransaction(tx);
      if (videoBlob instanceof Blob) inMemoryVideos.delete(entry.uploadId);
      broadcast();
      emitChange();
      return { saved: true, record: summarizeRecord(merged, inMemoryVideos.get(entry.uploadId) || null) };
    } catch (error) {
      const classified = classifyStorageFailure(error);
      return {
        saved: false,
        code: classified.code,
        message: classified.message
      };
    }
  }

  // Safely attach a late-finishing timelapse Blob to an already queued record.
  // Never discards the video Blob or silently marks videoUnavailable if IDB cap/quota rejects it.
  async function attachLateVideo(uploadId, blob, mime = '') {
    if (isTestMode()) return { saved: false, inMemory: false, code: 'TEST_MODE', message: '테스트 모드에서는 보관하지 않아요.' };
    if (!uploadId || !(blob instanceof Blob)) return { saved: false, inMemory: false, code: 'INVALID_VIDEO', message: '영상 파일이 올바르지 않아요.' };
    const resolvedMime = mime || blob.type || 'video/webm';
    let existing = null;
    try { existing = await readQueueRecord(uploadId); } catch { existing = null; }

    if (existing) {
      const nextStatus = existing.status === 'needs_auth'
        ? 'needs_auth'
        : existing.status === 'failed_permanent'
          ? 'failed_permanent'
          : (existing.photoUploaded ? 'pending_video' : 'pending_photo');
      const saveRes = await saveRecord({
        ...existing,
        videoBlob: blob,
        videoMime: resolvedMime,
        videoBytes: blobSize(blob),
        videoExpected: true,
        videoUnavailable: false,
        videoStorageError: '',
        videoStorageErrorCode: '',
        status: nextStatus
      });
      if (saveRes.saved) {
        inMemoryVideos.delete(uploadId);
        return { saved: true, inMemory: false, record: saveRes.record };
      }
      // Keep the finished video Blob in memory so operator can retry/save directly and never lose it silently.
      inMemoryVideos.set(uploadId, {
        blob,
        mime: resolvedMime,
        createdAt: existing.createdAt || Date.now(),
        code: saveRes.code,
        message: saveRes.message
      });
      // Transition IDB record out of encoding_video so photo + in-memory video remain retryable and visible.
      await saveRecord({
        ...existing,
        videoBlob: null,
        videoMime: resolvedMime,
        videoBytes: blobSize(blob),
        videoExpected: true,
        videoUnavailable: false,
        videoStorageError: saveRes.message,
        videoStorageErrorCode: saveRes.code,
        lastError: existing.lastError || `사진만 기기 보관됨 · 영상 저장 실패(${saveRes.message})`,
        lastErrorCode: existing.lastErrorCode || saveRes.code,
        status: nextStatus
      }, { bypassCapacity: true });
      emitChange();
      return { saved: false, inMemory: true, code: saveRes.code, message: saveRes.message };
    }

    // Record could not be read from IDB (e.g. IDB error): retain video in memory and surface to operator.
    inMemoryVideos.set(uploadId, {
      blob,
      mime: resolvedMime,
      createdAt: Date.now(),
      code: 'IDB_RECORD_UNAVAILABLE',
      message: '기기 저장소에서 대기 항목을 읽지 못해 영상을 메모리에 임시 보유 중이에요.'
    });
    emitChange();
    return { saved: false, inMemory: true, code: 'IDB_RECORD_UNAVAILABLE', message: '기기 저장소에 영상을 보관하지 못해 메모리에 임시 보유 중이에요.' };
  }

  async function finalizeToRecovery(record) {
    inMemoryVideos.delete(record.uploadId);
    const db = await openBoothDb();
    const existingLog = await readRecoveryLog().catch(() => []);
    const recoveryEntry = {
      uploadId: record.uploadId,
      createdAt: record.createdAt || Date.now(),
      completedAt: Date.now(),
      resultUrl: record.resultUrl || '',
      qrDataUrl: record.qrDataUrl || '',
      expiresAt: Number(record.expiresAt) || 0,
      hasVideo: Boolean(record.videoExpected && record.videoUploaded && !record.videoUnavailable),
      photoBytes: Number(record.photoBytes) || blobSize(record.photoBlob) || 0,
      videoBytes: Number(record.videoBytes) || blobSize(record.videoBlob) || 0
    };
    const tx = db.transaction(['uploadQueue', 'recoveryLog'], 'readwrite');
    tx.objectStore('uploadQueue').delete(record.uploadId);
    const logStore = tx.objectStore('recoveryLog');
    logStore.put(recoveryEntry);
    // Prune only lightweight completed recovery logs above MAX_RECOVERY_LOG (never pending blobs).
    const overflow = existingLog
      .filter(item => item.uploadId !== record.uploadId)
      .slice(MAX_RECOVERY_LOG - 1);
    for (const old of overflow) logStore.delete(old.uploadId);
    await completeTransaction(tx);
    broadcast();
    emitChange();
    onItemCompleted(recoveryEntry);
    return recoveryEntry;
  }

  async function removePending(uploadId) {
    inMemoryVideos.delete(uploadId);
    const db = await openBoothDb();
    const tx = db.transaction('uploadQueue', 'readwrite');
    tx.objectStore('uploadQueue').delete(uploadId);
    await completeTransaction(tx);
    broadcast();
    emitChange();
  }

  async function sendPhoto(record, session, signal) {
    if (session.uploadMode === 'supabase') {
      const { uploadPhoto } = await import('./direct-upload.js');
      return uploadPhoto(record.photoBlob, record.uploadId, signal, Boolean(record.videoExpected));
    }
    if (session.uploadMode === 'blob') {
      const { uploadPhoto } = await import('./blob-upload.js');
      return uploadPhoto(record.photoBlob, record.uploadId, signal, Boolean(record.videoExpected));
    }
    const response = await fetch('/api/photos', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Upload-Id': record.uploadId,
        'X-Expect-Video': record.videoExpected ? '1' : '0'
      },
      body: record.photoBlob,
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw classifyHttpFailure(response.status, data, '사진을 전송하지 못했어요.');
    return data;
  }

  async function sendVideo(record, videoBlob, session, signal) {
    const continuationToken = record.continuationToken || '';
    if (session.uploadMode === 'supabase') {
      const { uploadVideo } = await import('./direct-upload.js');
      await uploadVideo(videoBlob, record.uploadId, signal, () => {}, continuationToken);
      return;
    }
    if (session.uploadMode === 'blob') {
      const { uploadVideo } = await import('./blob-upload.js');
      await uploadVideo(videoBlob, record.uploadId, signal, () => {}, continuationToken);
      return;
    }
    const response = await fetch('/api/videos', {
      method: 'POST',
      headers: {
        'Content-Type': videoBlob.type || record.videoMime || 'video/webm',
        'X-Upload-Id': record.uploadId,
        ...(continuationToken ? { 'X-Upload-Continuation': continuationToken } : {})
      },
      body: videoBlob,
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw classifyHttpFailure(response.status, data, '영상을 전송하지 못했어요.', { isVideo: true });
  }

  async function markVideoUnavailableOnServer(record, signal) {
    const response = await fetch('/api/videos/unavailable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId: record.uploadId,
        ...(record.continuationToken ? { continuationToken: record.continuationToken } : {})
      }),
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw classifyHttpFailure(response.status, data, '영상 생략 상태를 저장하지 못했어요.', { isVideo: true });
  }

  async function processOne(record, { manual = false } = {}) {
    const session = getSession?.() || {};
    if (isTestMode() || !session.paired || navigator.onLine === false) return { stop: true };
    const fgId = getForegroundUploadId?.();
    if (!manual && fgId && record.uploadId === fgId) return { skipped: true };
    if (record.status === 'encoding_video') return { skipped: true };
    if (!manual && record.status === 'failed_permanent') return { skipped: true };
    if (!manual && record.status === 'needs_auth') return { stop: true };
    if (!manual && record.nextRetryAt > Date.now()) return { skipped: true };

    // Stop retrying pending videos whose 24h photo QR link has already expired on the server.
    if (record.photoUploaded && Number(record.expiresAt) > 0 && Number(record.expiresAt) <= Date.now()) {
      await saveRecord({
        ...record,
        status: 'failed_permanent',
        lastError: '사진 수령 링크(24시간)가 만료되어 영상을 연결할 수 없어요.',
        lastErrorCode: 'QR_EXPIRED',
        nextRetryAt: 0
      }, { bypassCapacity: true });
      return { failedPermanent: true };
    }

    // If an in-memory video exists because IDB was previously full, attempt to persist it now that space may be free.
    let activeVideoBlob = record.videoBlob instanceof Blob ? record.videoBlob : (inMemoryVideos.get(record.uploadId)?.blob || null);
    if (!(record.videoBlob instanceof Blob) && activeVideoBlob instanceof Blob) {
      const persisted = await saveRecord({
        ...record,
        videoBlob: activeVideoBlob,
        videoMime: activeVideoBlob.type || record.videoMime || 'video/webm',
        videoStorageError: '',
        videoStorageErrorCode: ''
      });
      if (persisted.saved) {
        record = { ...record, videoBlob: activeVideoBlob, videoStorageError: '', videoStorageErrorCode: '' };
      }
    }

    let working = { ...record, status: 'uploading', lastError: '', lastErrorCode: '' };
    await saveRecord(working, { bypassCapacity: true });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    let inVideoPhase = false;
    try {
      if (!working.photoUploaded) {
        if (!(working.photoBlob instanceof Blob)) {
          throw Object.assign(new Error('보관된 사진 파일이 손실되었어요.'), { status: 400, code: 'MISSING_PHOTO_BLOB', kind: 'permanent' });
        }
        const result = await sendPhoto(working, session, controller.signal);
        working = {
          ...working,
          photoUploaded: true,
          // Keep photoBlob cleared once server confirmed photo receipt (videoBlob kept if still needed).
          photoBlob: null,
          continuationToken: result.continuationToken || working.continuationToken || '',
          resultUrl: result.url || working.resultUrl,
          qrDataUrl: result.qr || working.qrDataUrl,
          expiresAt: Number(result.expiresAt) || working.expiresAt,
          videoUploaded: working.videoUploaded || result.videoStatus === 'ready',
          status: working.videoExpected && !working.videoUploaded && result.videoStatus !== 'ready' && !working.videoUnavailable
            ? 'pending_video'
            : 'uploading',
          attempts: 0,
          nextRetryAt: 0
        };
        await saveRecord(working, { bypassCapacity: true });
      }

      if (working.videoExpected && !working.videoUploaded) {
        inVideoPhase = true;
        activeVideoBlob = working.videoBlob instanceof Blob ? working.videoBlob : (inMemoryVideos.get(working.uploadId)?.blob || null);
        if (working.videoUnavailable) {
          await markVideoUnavailableOnServer(working, controller.signal);
        } else if (!(activeVideoBlob instanceof Blob)) {
          // Do not silently hide lost video if videoStorageError was recorded; fail explicitly so operator sees it.
          if (working.videoStorageError) {
            throw Object.assign(
              new Error('영상 파일이 기기 저장 용량 한도로 보관되지 않아 전송할 수 없어요. 사진 QR은 복구 목록에서 확인할 수 있어요.'),
              { status: 400, code: 'VIDEO_STORAGE_MISSING', kind: 'permanent' }
            );
          }
          await markVideoUnavailableOnServer(working, controller.signal);
          working = { ...working, videoUnavailable: true };
        } else {
          await sendVideo(working, activeVideoBlob, session, controller.signal);
          inMemoryVideos.delete(working.uploadId);
          working = { ...working, videoUploaded: true, videoBlob: null, videoStorageError: '', videoStorageErrorCode: '' };
        }
      }

      await finalizeToRecovery(working);
      return { completed: true };
    } catch (rawError) {
      const err = classifyError(rawError, { isVideo: inVideoPhase });
      if (err.kind === 'auth') {
        await saveRecord({
          ...working,
          status: 'needs_auth',
          lastError: '운영 PIN 연결이 해제되었어요. ‘기기 연결’에서 다시 연결해 주세요.',
          lastErrorCode: 'AUTH_REQUIRED',
          nextRetryAt: 0
        }, { bypassCapacity: true });
        onAuthExpired();
        return { stop: true, authError: true };
      }
      if (err.kind === 'permanent') {
        await saveRecord({
          ...working,
          status: 'failed_permanent',
          lastError: err.message,
          lastErrorCode: err.code || 'PERMANENT_ERROR',
          nextRetryAt: 0
        }, { bypassCapacity: true });
        return { failedPermanent: true };
      }
      const nextAttempts = (Number(record.attempts) || 0) + 1;
      const baseMs = Math.max(1, Number(baseBackoffMs) || BASE_BACKOFF_MS);
      const maxFastMs = Math.max(baseMs, Number(maxFastBackoffMs) || MAX_FAST_BACKOFF_MS);
      const slowMs = Math.max(1, Number(slowBackoffMs) || DEFAULT_SLOW_BACKOFF_MS);
      const backoff = nextAttempts <= MAX_FAST_ATTEMPTS
        ? Math.min(maxFastMs, baseMs * (2 ** Math.max(0, nextAttempts - 1)))
        : slowMs;
      const nextStatus = working.photoUploaded ? 'pending_video' : 'pending_photo';
      await saveRecord({
        ...working,
        status: nextStatus,
        attempts: nextAttempts,
        nextRetryAt: Date.now() + backoff,
        lastError: rawError?.name === 'AbortError'
          ? '응답 시간이 초과되었어요. 잠시 후 다시 시도해요.'
          : (nextAttempts > MAX_FAST_ATTEMPTS ? `${err.message} (연결 복구 대기 중 · 저빈도 자동 재시도)` : err.message),
        lastErrorCode: err.code || 'RETRYABLE_ERROR'
      }, { bypassCapacity: true });
      return { retryLater: true };
    } finally {
      clearTimeout(timeout);
    }
  }

  function scheduleNextWakeup(records) {
    clearTimeout(retryTimer);
    retryTimer = 0;
    if (disposed || isTestMode() || navigator.onLine === false) return;
    const session = getSession?.() || {};
    if (!session.paired) return;
    const now = Date.now();
    let soonest = Infinity;
    const wakeupFloor = Math.max(1, Number(minWakeupMs) || 250);
    const slowMs = Math.max(wakeupFloor, Number(slowBackoffMs) || DEFAULT_SLOW_BACKOFF_MS);
    for (const item of records) {
      if (['pending_photo', 'pending_video'].includes(item.status)) {
        if (item.nextRetryAt > 0) {
          soonest = Math.min(soonest, Math.max(wakeupFloor, item.nextRetryAt - now));
        } else {
          soonest = Math.min(soonest, slowMs);
        }
      }
    }
    if (Number.isFinite(soonest)) {
      retryTimer = setTimeout(() => { drain({ manual: false }); }, soonest);
    }
  }

  async function drain({ manual = false, targetUploadId = null } = {}) {
    if (disposed || isTestMode() || navigator.onLine === false) return { attempted: 0, completed: 0 };
    const session = getSession?.() || {};
    if (!session.paired) return { attempted: 0, completed: 0 };
    if (drainPromise) return drainPromise;

    drainPromise = (async () => {
      let attempted = 0, completed = 0;
      await withCrossTabLock(async () => {
        const records = await readAllQueueRecords().catch(() => []);
        const candidates = targetUploadId
          ? records.filter(item => item.uploadId === targetUploadId)
          : records;
        for (const item of candidates) {
          if (disposed || navigator.onLine === false || !getSession?.()?.paired) break;
          if (manual && item.status === 'needs_auth') {
            item.status = item.photoUploaded ? 'pending_video' : 'pending_photo';
            item.attempts = 0;
            item.nextRetryAt = 0;
          } else if (manual && ['pending_photo', 'pending_video'].includes(item.status)) {
            item.attempts = 0;
            item.nextRetryAt = 0;
          }
          const outcome = await processOne(item, { manual });
          if (outcome.completed) { attempted++; completed++; }
          else if (!outcome.skipped) { attempted++; }
          if (outcome.stop) break;
        }
        const remaining = await readAllQueueRecords().catch(() => []);
        scheduleNextWakeup(remaining);
      });
      return { attempted, completed };
    })().finally(() => {
      drainPromise = null;
      emitChange();
    });

    return drainPromise;
  }

  async function wakeAndDrain({ resetAttempts = false } = {}) {
    if (disposed || isTestMode() || navigator.onLine === false) return { attempted: 0, completed: 0 };
    const session = getSession?.() || {};
    if (!session.paired) return { attempted: 0, completed: 0 };
    const fgId = getForegroundUploadId?.();
    const records = await readAllQueueRecords().catch(() => []);
    let woke = false;
    for (const item of records) {
      if (fgId && item.uploadId === fgId) continue;
      if (['pending_photo', 'pending_video'].includes(item.status)) {
        await saveRecord({
          ...item,
          attempts: resetAttempts ? 0 : Math.min(Number(item.attempts) || 0, MAX_FAST_ATTEMPTS - 1),
          nextRetryAt: 0
        }, { bypassCapacity: true });
        woke = true;
      }
    }
    if (woke) return drain({ manual: false });
    return { attempted: 0, completed: 0 };
  }

  async function recoverInterruptedOnStartup() {
    const records = await readAllQueueRecords().catch(() => []);
    let recovered = 0;
    for (const item of records) {
      if (item.ownerTabId === tabId) continue;
      if (item.status === 'encoding_video') {
        await saveRecord({
          ...item,
          ownerTabId: tabId,
          videoUnavailable: !(item.videoBlob instanceof Blob) && !item.videoStorageError,
          status: item.photoUploaded ? 'pending_video' : 'pending_photo',
          attempts: 0,
          nextRetryAt: 0
        }, { bypassCapacity: true });
        recovered++;
      } else if (item.status === 'uploading') {
        await saveRecord({
          ...item,
          ownerTabId: tabId,
          status: item.photoUploaded ? 'pending_video' : 'pending_photo',
          attempts: 0,
          nextRetryAt: 0
        }, { bypassCapacity: true });
        recovered++;
      }
    }
    return recovered;
  }

  async function resetAuthPaused({ triggerDrain = true } = {}) {
    const records = await readAllQueueRecords().catch(() => []);
    for (const item of records) {
      if (item.status === 'needs_auth') {
        await saveRecord({
          ...item,
          status: item.photoUploaded ? 'pending_video' : 'pending_photo',
          attempts: 0,
          nextRetryAt: 0,
          lastError: '',
          lastErrorCode: ''
        }, { bypassCapacity: true });
      }
    }
    if (triggerDrain) drain({ manual: false });
  }

  async function getSummary() {
    let pending = [];
    let recovery = [];
    let storageError = false;
    let storageErrorCode = '';
    let storageErrorMessage = '';
    try {
      [pending, recovery] = await Promise.all([
        readAllQueueRecords(),
        readRecoveryLog()
      ]);
    } catch (error) {
      const classified = classifyStorageFailure(error);
      storageError = true;
      storageErrorCode = classified.code;
      storageErrorMessage = classified.message;
    }
    const items = pending.map(record => summarizeRecord(record, inMemoryVideos.get(record.uploadId) || null));
    // Surface any in-memory late videos whose IDB record could not be read.
    for (const [id, mem] of inMemoryVideos) {
      if (!items.some(item => item.uploadId === id)) {
        items.push({
          uploadId: id,
          createdAt: mem.createdAt || Date.now(),
          updatedAt: mem.createdAt || Date.now(),
          status: 'pending_video',
          layout: 'strip',
          videoExpected: true,
          photoUploaded: false,
          videoUploaded: false,
          videoUnavailable: false,
          hasPhotoBlob: false,
          hasVideoBlob: false,
          hasInMemoryVideo: mem.blob instanceof Blob,
          videoStorageError: mem.message || '',
          videoStorageErrorCode: mem.code || '',
          photoBytes: 0,
          videoBytes: blobSize(mem.blob),
          totalBytes: blobSize(mem.blob),
          resultUrl: '',
          qrDataUrl: '',
          expiresAt: 0,
          attempts: 0,
          nextRetryAt: 0,
          lastError: mem.message || '',
          lastErrorCode: mem.code || ''
        });
      }
    }
    const totalBytes = items.reduce((sum, item) => sum + item.totalBytes, 0);
    return {
      pendingCount: items.length,
      totalBytes,
      maxTeams,
      maxBytes,
      items,
      recovery,
      storageError,
      storageErrorCode,
      storageErrorMessage
    };
  }

  async function downloadPendingPhoto(uploadId) {
    const record = await readQueueRecord(uploadId);
    if (!record?.photoBlob) return false;
    const url = URL.createObjectURL(record.photoBlob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = `our-four-moments-${uploadId.slice(0, 8)}.png`;
      document.body.append(a);
      a.click();
      a.remove();
      return true;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  async function downloadPendingVideo(uploadId) {
    let blob = inMemoryVideos.get(uploadId)?.blob || null;
    if (!(blob instanceof Blob)) {
      const record = await readQueueRecord(uploadId).catch(() => null);
      blob = record?.videoBlob instanceof Blob ? record.videoBlob : null;
    }
    if (!(blob instanceof Blob)) return false;
    const ext = blob.type?.includes('mp4') ? 'mp4' : 'webm';
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = `photobooth-timelapse-${uploadId.slice(0, 8)}.${ext}`;
      document.body.append(a);
      a.click();
      a.remove();
      return true;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function handleOnline() {
    if (disposed || isTestMode()) return;
    wakeAndDrain({ resetAttempts: true }).catch(() => {});
  }

  function handleVisibilityChange() {
    if (disposed || document.hidden || isTestMode() || navigator.onLine === false) return;
    const session = getSession?.() || {};
    if (!session.paired) return;
    readAllQueueRecords().then(records => {
      const hasDueOrStalled = records.some(item => ['pending_photo', 'pending_video'].includes(item.status) && (item.nextRetryAt <= Date.now() || item.attempts >= MAX_FAST_ATTEMPTS));
      if (hasDueOrStalled) wakeAndDrain({ resetAttempts: false }).catch(() => {});
    }).catch(() => {});
  }

  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibilityChange);

  return {
    saveRecord,
    attachLateVideo,
    finalizeToRecovery,
    removePending,
    drain,
    wakeAndDrain,
    recoverInterruptedOnStartup,
    resetAuthPaused,
    getSummary,
    downloadPendingPhoto,
    downloadPendingVideo,
    hasInMemoryVideo: uploadId => inMemoryVideos.has(uploadId),
    readRecord: readQueueRecord,
    isDraining: () => Boolean(drainPromise),
    dispose() {
      disposed = true;
      clearTimeout(retryTimer);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      try { channel?.close(); } catch { /* Ignore. */ }
    }
  };
}
