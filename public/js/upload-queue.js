import { openBoothDb, completeTransaction } from './storage.js';

// Device-local IndexedDB queue for failed/offline final booth outputs.
// Stores ONLY final PNG and final silent timelapse video Blobs (never raw clips,
// individual 6 shots, or operator secrets). Enforces strict 20-team / 250 MiB caps
// with ZERO silent eviction, idempotent uploadId reuse, single-flight retry,
// exponential backoff, auth-401 pause, and permanent-4xx stop.

export const MAX_PENDING_TEAMS = 20;
export const MAX_PENDING_BYTES = 250 * 1024 * 1024; // 250 MiB
const STORAGE_HEADROOM_BYTES = 16 * 1024 * 1024; // 16 MiB safety margin when estimate() is available
const MAX_RECOVERY_LOG = 50;
const MAX_AUTO_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 60000;
const TAB_LOCK_KEY = 'photobooth:queue-drain-lock';
const TAB_LOCK_TTL_MS = 35000;

function blobSize(blob) {
  return blob && typeof blob.size === 'number' && Number.isFinite(blob.size) ? blob.size : 0;
}

function recordBytes(record) {
  const computed = blobSize(record?.photoBlob) + blobSize(record?.videoBlob);
  return Math.max(computed, Number(record?.totalBytes) || 0);
}

function summarizeRecord(record) {
  const photoBytes = blobSize(record.photoBlob) || Number(record.photoBytes) || 0;
  const videoBytes = blobSize(record.videoBlob) || Number(record.videoBytes) || 0;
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
    photoBytes,
    videoBytes,
    totalBytes: Math.max(photoBytes + videoBytes, Number(record.totalBytes) || 0),
    resultUrl: record.resultUrl || '',
    qrDataUrl: record.qrDataUrl || '',
    expiresAt: record.expiresAt || 0,
    attempts: Number(record.attempts) || 0,
    nextRetryAt: Number(record.nextRetryAt) || 0,
    lastError: record.lastError || '',
    lastErrorCode: record.lastErrorCode || ''
  };
}

function classifyHttpFailure(status, body, fallback) {
  const message = body?.error || fallback;
  const code = typeof body?.code === 'string' ? body.code : '';
  if (status === 401) {
    return Object.assign(new Error(message || '운영 PIN 재연결이 필요해요.'), { status: 401, code: 'AUTH_REQUIRED', kind: 'auth' });
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return Object.assign(new Error(message || '전송할 수 없는 파일 형식이에요.'), { status, code: code || `HTTP_${status}`, kind: 'permanent' });
  }
  return Object.assign(new Error(message || `전송 실패(HTTP ${status})`), { status, code: code || `HTTP_${status}`, kind: 'retryable' });
}

function classifyError(error) {
  if (error?.kind) return error;
  const msg = String(error?.message || '');
  if (/HTTP 401\b/.test(msg) || error?.status === 401) {
    return Object.assign(new Error(msg || '운영 PIN 재연결이 필요해요.'), { status: 401, code: 'AUTH_REQUIRED', kind: 'auth' });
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
  onAuthExpired = () => {},
  onChange = () => {},
  onItemCompleted = () => {},
  maxTeams = MAX_PENDING_TEAMS,
  maxBytes = MAX_PENDING_BYTES
} = {}) {
  const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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

  async function saveRecord(entry) {
    if (isTestMode()) return { saved: false, code: 'TEST_MODE', message: '테스트 모드에서는 기기 전송 대기열에 보관하지 않아요.' };
    if (!entry?.uploadId) return { saved: false, code: 'INVALID_ENTRY', message: '전송 식별자가 올바르지 않아요.' };

    const existing = await readQueueRecord(entry.uploadId).catch(() => null);
    const now = Date.now();
    const photoBlob = entry.photoBlob !== undefined ? entry.photoBlob : (existing?.photoBlob || null);
    const videoBlob = entry.videoBlob !== undefined ? entry.videoBlob : (existing?.videoBlob || null);
    const photoBytes = blobSize(photoBlob) || Number(entry.photoBytes ?? existing?.photoBytes) || 0;
    const videoBytes = blobSize(videoBlob) || Number(entry.videoBytes ?? existing?.videoBytes) || 0;
    const totalBytes = Math.max(photoBytes + videoBytes, Number(entry.totalBytes) || 0);

    const capacity = await checkCapacity(totalBytes, existing ? entry.uploadId : null);
    if (!capacity.ok) {
      return { saved: false, code: capacity.code, message: capacity.message };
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
      resultUrl: entry.resultUrl !== undefined ? entry.resultUrl : (existing?.resultUrl || ''),
      qrDataUrl: entry.qrDataUrl !== undefined ? entry.qrDataUrl : (existing?.qrDataUrl || ''),
      expiresAt: entry.expiresAt !== undefined ? entry.expiresAt : (existing?.expiresAt || 0),
      attempts: entry.attempts !== undefined ? entry.attempts : (existing?.attempts || 0),
      nextRetryAt: entry.nextRetryAt !== undefined ? entry.nextRetryAt : (existing?.nextRetryAt || 0),
      lastError: entry.lastError !== undefined ? entry.lastError : (existing?.lastError || ''),
      lastErrorCode: entry.lastErrorCode !== undefined ? entry.lastErrorCode : (existing?.lastErrorCode || '')
    };

    try {
      const db = await openBoothDb();
      const tx = db.transaction('uploadQueue', 'readwrite');
      tx.objectStore('uploadQueue').put(merged);
      await completeTransaction(tx);
      broadcast();
      emitChange();
      return { saved: true, record: summarizeRecord(merged) };
    } catch (error) {
      const isQuota = error?.name === 'QuotaExceededError' || /quota/i.test(String(error?.message || ''));
      return {
        saved: false,
        code: isQuota ? 'QUOTA_EXCEEDED' : (error?.code || 'IDB_WRITE_FAILED'),
        message: isQuota
          ? '기기 저장 공간이 가득 차 임시 보관하지 못했어요. 이 기기에 직접 저장해 주세요.'
          : (error?.message || '기기 임시 보관에 실패했어요.')
      };
    }
  }

  async function finalizeToRecovery(record) {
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

  async function sendVideo(record, session, signal) {
    if (session.uploadMode === 'supabase') {
      const { uploadVideo } = await import('./direct-upload.js');
      await uploadVideo(record.videoBlob, record.uploadId, signal);
      return;
    }
    if (session.uploadMode === 'blob') {
      const { uploadVideo } = await import('./blob-upload.js');
      await uploadVideo(record.videoBlob, record.uploadId, signal);
      return;
    }
    const response = await fetch('/api/videos', {
      method: 'POST',
      headers: {
        'Content-Type': record.videoBlob.type || record.videoMime || 'video/webm',
        'X-Upload-Id': record.uploadId
      },
      body: record.videoBlob,
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw classifyHttpFailure(response.status, data, '영상을 전송하지 못했어요.');
  }

  async function markVideoUnavailableOnServer(uploadId, signal) {
    const response = await fetch('/api/videos/unavailable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw classifyHttpFailure(response.status, data, '영상 생략 상태를 저장하지 못했어요.');
  }

  async function processOne(record, { manual = false } = {}) {
    const session = getSession?.() || {};
    if (isTestMode() || !session.paired || navigator.onLine === false) return { stop: true };
    if (record.status === 'encoding_video') return { skipped: true };
    if (!manual && record.status === 'failed_permanent') return { skipped: true };
    if (!manual && record.status === 'needs_auth') return { stop: true };
    if (!manual && record.attempts >= MAX_AUTO_ATTEMPTS) return { skipped: true };
    if (!manual && record.nextRetryAt > Date.now()) return { skipped: true };

    let working = { ...record, status: 'uploading', lastError: '', lastErrorCode: '' };
    await saveRecord(working);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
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
        await saveRecord(working);
      }

      if (working.videoExpected && !working.videoUploaded) {
        if (working.videoUnavailable || !(working.videoBlob instanceof Blob)) {
          await markVideoUnavailableOnServer(working.uploadId, controller.signal);
          working = { ...working, videoUnavailable: true };
        } else {
          await sendVideo(working, session, controller.signal);
          working = { ...working, videoUploaded: true, videoBlob: null };
        }
      }

      await finalizeToRecovery(working);
      return { completed: true };
    } catch (rawError) {
      const err = classifyError(rawError);
      if (err.kind === 'auth') {
        await saveRecord({
          ...working,
          status: 'needs_auth',
          lastError: '운영 PIN 연결이 해제되었어요. ‘기기 연결’에서 다시 연결해 주세요.',
          lastErrorCode: 'AUTH_REQUIRED',
          nextRetryAt: 0
        });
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
        });
        return { failedPermanent: true };
      }
      const nextAttempts = (Number(record.attempts) || 0) + 1;
      const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** Math.max(0, nextAttempts - 1)));
      const nextStatus = working.photoUploaded ? 'pending_video' : 'pending_photo';
      await saveRecord({
        ...working,
        status: nextStatus,
        attempts: nextAttempts,
        nextRetryAt: nextAttempts >= MAX_AUTO_ATTEMPTS ? 0 : Date.now() + backoff,
        lastError: rawError?.name === 'AbortError' ? '응답 시간이 초과되었어요. 잠시 후 다시 시도해요.' : err.message,
        lastErrorCode: err.code || 'RETRYABLE_ERROR'
      });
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
    for (const item of records) {
      if (['pending_photo', 'pending_video'].includes(item.status) && item.attempts < MAX_AUTO_ATTEMPTS && item.nextRetryAt > 0) {
        soonest = Math.min(soonest, Math.max(250, item.nextRetryAt - now));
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
        const records = await readAllQueueRecords();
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

  async function recoverInterruptedOnStartup() {
    const records = await readAllQueueRecords().catch(() => []);
    let recovered = 0;
    for (const item of records) {
      if (item.ownerTabId === tabId) continue;
      if (item.status === 'encoding_video') {
        await saveRecord({
          ...item,
          ownerTabId: tabId,
          videoUnavailable: !(item.videoBlob instanceof Blob),
          status: item.photoUploaded ? 'pending_video' : 'pending_photo',
          attempts: 0,
          nextRetryAt: 0
        });
        recovered++;
      } else if (item.status === 'uploading') {
        await saveRecord({
          ...item,
          ownerTabId: tabId,
          status: item.photoUploaded ? 'pending_video' : 'pending_photo',
          attempts: 0,
          nextRetryAt: 0
        });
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
        });
      }
    }
    if (triggerDrain) drain({ manual: false });
  }

  async function getSummary() {
    const [pending, recovery] = await Promise.all([
      readAllQueueRecords().catch(() => []),
      readRecoveryLog().catch(() => [])
    ]);
    const items = pending.map(summarizeRecord);
    const totalBytes = items.reduce((sum, item) => sum + item.totalBytes, 0);
    return {
      pendingCount: items.length,
      totalBytes,
      maxTeams,
      maxBytes,
      items,
      recovery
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

  function handleOnline() {
    if (disposed || isTestMode()) return;
    readAllQueueRecords().then(async records => {
      for (const item of records) {
        if (['pending_photo', 'pending_video'].includes(item.status)) {
          await saveRecord({ ...item, attempts: 0, nextRetryAt: 0 });
        }
      }
      drain({ manual: false });
    }).catch(() => {});
  }

  window.addEventListener('online', handleOnline);

  return {
    saveRecord,
    finalizeToRecovery,
    removePending,
    drain,
    recoverInterruptedOnStartup,
    resetAuthPaused,
    getSummary,
    downloadPendingPhoto,
    readRecord: readQueueRecord,
    isDraining: () => Boolean(drainPromise),
    dispose() {
      disposed = true;
      clearTimeout(retryTimer);
      window.removeEventListener('online', handleOnline);
      try { channel?.close(); } catch { /* Ignore. */ }
    }
  };
}
