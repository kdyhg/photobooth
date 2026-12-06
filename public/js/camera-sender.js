const $ = selector => document.querySelector(selector);
const ROOM_ID = /^[a-f0-9]{32}$/;
const CAP_TOKEN = /^[a-f0-9]{64}$/;
const FAST_POLL_MS = 650;
const STEADY_POLL_MS = 5000;
const GATHER_WAIT_MS = 650;
const CONNECT_TIMEOUT_MS = 16000;
const RECONNECT_TIMEOUT_MS = 10000;
const MAX_SIGNAL_ERRORS = 4;
const MAX_BACKOFF_MS = 8000;
const MAX_TIMEOUT_MS = 2147483647;
const POWER_PROTOCOL_VERSION = 1;

const LIVE_PROFILE = Object.freeze({
  maxFramerate: 30,
  maxBitrate: 4500000,
  scaleResolutionDownBy: 1,
  previewMode: 'live'
});

const STANDBY_LOW_PROFILE = Object.freeze({
  maxFramerate: 4,
  maxBitrate: 450000,
  scaleResolutionDownBy: 2,
  previewMode: 'paused-dim'
});

const TERMINAL_ERROR_CODES = new Set([
  'BLOB_STORE_SUSPENDED',
  'BLOB_ACCESS_DENIED',
  'BLOB_STORE_NOT_FOUND',
  'BLOB_ACCESS_MODE_MISMATCH',
  'SUPABASE_SETUP_REQUIRED',
  'SUPABASE_ACCESS_DENIED',
  'SUPABASE_QUOTA_EXCEEDED',
  'SERVER_CONFIG_ERROR'
]);

function formatErrorWithCode(data, fallback) {
  const base = data?.error || fallback;
  const code = typeof data?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(data.code) ? data.code : '';
  return code && !base.includes(code) ? `${base} [${code}]` : base;
}

function retryDelayMs(response, attempt) {
  const retryAfter = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(MAX_BACKOFF_MS, Math.ceil(retryAfter * 1000));
  return Math.min(MAX_BACKOFF_MS, 1000 * (2 ** Math.max(0, attempt - 1)));
}

const preview = $('#sender-preview');
const placeholder = $('#sender-placeholder');
const standbyVeil = $('#sender-standby-veil');
const standbyTitle = $('#sender-standby-title');
const standbyDetail = $('#sender-standby-detail');
const previewPlayBtn = $('#sender-preview-play');
const badge = $('#sender-badge');
const metrics = $('#sender-metrics');
const statusEl = $('#sender-status');
const diagEl = $('#sender-diag');
const errorEl = $('#sender-error');
const hintEl = $('#sender-network-hint');
const startBtn = $('#sender-start');
const resumeBtn = $('#sender-resume');
const retryBtn = $('#sender-retry');
const stopBtn = $('#sender-stop');
const wakeLockEl = $('#sender-wakelock');

let roomId = '';
let senderToken = '';
let senderSessionToken = '';
let roomExpiresAt = 0;
let roomExpiryTimer = null;
let iceServers = [];
let hasStun = false;
let hasTurn = false;
let stream = null;
const ownedTracks = new Set();
let pc = null;
let videoRtpSender = null;
let controlChannel = null;
let dcHandshaked = false;
let wakeLock = null;
let pollTimer = null;
let pollController = null;
let flushTimer = null;
let connectTimeoutTimer = null;
let reconnectTimer = null;
let after = 0;
let active = false;
let stoppedByRemote = false;
let autoRestarted = false;
let msgCounter = 0;
let currentGen = 0;
let connectionEpoch = 0;
let pendingOut = [];
let flushing = false;
let pendingRemoteIce = [];
let consecutiveSignalErrors = 0;
let encodingApplied = false;

// Power control state (separate from SDP negotiation currentGen).
let powerMode = 'live'; // 'live' | 'standbyLow' | 'suspended' | 'resuming' | 'resume-required'
let appliedEncodingLayer = 'noop'; // 'params+preview' | 'preview-only' | 'sensor-stopped' | 'noop' | 'failed'
let lowEncodingApplied = false;
let encodingParamsSupported = true;
let intentionalTrackStop = false;
let previewPlayError = '';
let lastReceivedPowerSeq = 0;
let lastCompletedPowerSeq = 0;
let lastCompletedPowerAck = null;
let latestPowerCmd = null;
let powerApplying = false;
let lastHostDesiredMode = 'live';
let lastHostDesiredProfile = null;
let manualResuming = false;
let pendingRenegotiationResolve = null;
let baselineCapture = { width: 0, height: 0, fps: 0, facingMode: 'environment' };

let diag = {
  signalingStage: 'idle',
  iceState: 'new',
  connectionState: 'new',
  localTypes: new Set(),
  remoteTypes: new Set()
};

function isRoomExpired(nowMs = Date.now()) {
  return roomExpiresAt > 0 && nowMs >= roomExpiresAt;
}

function clearRoomExpiryTimer() {
  clearTimeout(roomExpiryTimer);
  roomExpiryTimer = null;
}

function scheduleRoomExpiryTimer() {
  clearRoomExpiryTimer();
  if (!active || !roomExpiresAt) return;
  const remaining = roomExpiresAt - Date.now();
  if (remaining <= 0) {
    handleSessionGone({ code: 'EXPIRED' });
    return;
  }
  const wait = Math.min(remaining + 100, MAX_TIMEOUT_MS);
  roomExpiryTimer = setTimeout(() => {
    roomExpiryTimer = null;
    if (!active) return;
    if (isRoomExpired()) handleSessionGone({ code: 'EXPIRED' });
    else scheduleRoomExpiryTimer();
  }, wait);
}

function detectSenderCapabilities() {
  const senderProto = typeof window.RTCRtpSender === 'function' ? window.RTCRtpSender.prototype : null;
  const canParams = Boolean(
    senderProto &&
    typeof senderProto.getParameters === 'function' &&
    typeof senderProto.setParameters === 'function'
  );
  const canReplace = Boolean(senderProto && typeof senderProto.replaceTrack === 'function');
  return {
    powerControl: POWER_PROTOCOL_VERSION,
    setParameters: canParams,
    replaceTrack: canReplace,
    previewPause: true,
    autoSuspend: canReplace
  };
}

function getLiveVideoTrack() {
  const track = stream?.getVideoTracks?.()[0];
  return track && track.readyState === 'live' ? track : null;
}

function getTrackState() {
  const track = stream?.getVideoTracks?.()[0];
  if (!track) return 'none';
  return track.readyState || 'none';
}

function readEncodingSummary() {
  try {
    const params = videoRtpSender?.getParameters?.();
    const enc = params?.encodings?.[0];
    if (!enc) return { encodingActive: false, maxFramerate: null, maxBitrate: null, scaleResolutionDownBy: null };
    return {
      encodingActive: enc.active !== false,
      maxFramerate: Number.isFinite(enc.maxFramerate) ? enc.maxFramerate : null,
      maxBitrate: Number.isFinite(enc.maxBitrate) ? enc.maxBitrate : null,
      scaleResolutionDownBy: Number.isFinite(enc.scaleResolutionDownBy) ? enc.scaleResolutionDownBy : null
    };
  } catch {
    return { encodingActive: false, maxFramerate: null, maxBitrate: null, scaleResolutionDownBy: null };
  }
}

function readActualSenderState() {
  const track = getLiveVideoTrack();
  const settings = track?.getSettings?.() || {};
  const enc = readEncodingSummary();
  const width = track ? (settings.width || preview.videoWidth || baselineCapture.width || 0) : 0;
  const height = track ? (settings.height || preview.videoHeight || baselineCapture.height || 0) : 0;
  const fps = track && Number.isFinite(settings.frameRate) ? Math.round(settings.frameRate) : 0;
  return {
    width,
    height,
    fps,
    facingMode: settings.facingMode || baselineCapture.facingMode || 'environment',
    baselineWidth: baselineCapture.width || width,
    baselineHeight: baselineCapture.height || height,
    baselineFps: baselineCapture.fps || fps || 30,
    trackState: track ? track.readyState : (powerMode === 'suspended' ? 'ended' : getTrackState()),
    trackEnabled: Boolean(track && track.enabled),
    trackMuted: Boolean(track && track.muted),
    previewPaused: Boolean(preview.paused || !preview.srcObject),
    ...(previewPlayError ? { previewPlayError } : {}),
    ...enc
  };
}

function classifyCandidate(candidateStr) {
  if (typeof candidateStr !== 'string' || !candidateStr) return null;
  if (/\.local\b/i.test(candidateStr)) return 'mdns';
  const match = /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(candidateStr);
  return match ? match[1].toLowerCase() : null;
}

function recordSdpCandidates(sdp, targetSet) {
  if (typeof sdp !== 'string') return;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      const kind = classifyCandidate(line);
      if (kind) targetSet.add(kind);
    }
  }
}

function formatCandidateKinds(types) {
  if (!types || !types.size) return '없음';
  const labels = { host: '로컬', mdns: 'mDNS', srflx: 'STUN', prflx: 'P2P', relay: 'TURN' };
  return [...types].map(t => labels[t] || t).join('+');
}

function resetDiagnostics(stage = 'idle') {
  diag = {
    signalingStage: stage,
    iceState: 'new',
    connectionState: 'new',
    localTypes: new Set(),
    remoteTypes: new Set()
  };
  renderDiagnostics();
}

function renderDiagnostics() {
  if (!diagEl) return;
  if (!active && diag.signalingStage === 'idle') {
    diagEl.hidden = true;
    diagEl.textContent = '';
    return;
  }
  const sigLabels = {
    idle: '대기',
    joined: '세션 참여',
    'offer-sent': '연결 제안 전송(아이패드 응답 대기)',
    'answer-received': '신호 교환 완료',
    error: '신호 오류'
  };
  const iceLabels = {
    new: '준비',
    checking: '연결 확인 중',
    connected: '연결됨',
    completed: '연결 완료',
    disconnected: '일시 끊김',
    failed: '연결 실패',
    closed: '종료'
  };
  const connLabels = {
    new: '준비',
    connecting: '보안(DTLS) 연결 중',
    connected: '전송 중',
    disconnected: '일시 끊김',
    failed: '연결 실패',
    closed: '종료'
  };
  const parts = [
    `신호: ${sigLabels[diag.signalingStage] || diag.signalingStage}`,
    `ICE: ${iceLabels[diag.iceState] || diag.iceState}`
  ];
  if (diag.connectionState && diag.connectionState !== 'new') {
    parts.push(`상태: ${connLabels[diag.connectionState] || diag.connectionState}`);
  }
  if (diag.localTypes.size || diag.remoteTypes.size) {
    parts.push(`후보(내 기기 ${formatCandidateKinds(diag.localTypes)} / 아이패드 ${formatCandidateKinds(diag.remoteTypes)})`);
  }
  diagEl.textContent = parts.join(' · ');
  diagEl.hidden = false;
}

function diagnoseConnectionFailure() {
  if (diag.signalingStage === 'error') {
    return {
      error: '신호 서버와 통신하지 못했어요. 인터넷 연결을 확인한 뒤 다시 연결을 눌러 주세요.',
      hint: ''
    };
  }
  if (diag.signalingStage !== 'answer-received') {
    return {
      error: '아이패드로부터 연결 응답(Answer)을 받지 못했어요.',
      hint: '아이패드 운영 설정 화면이 열려 있는지 확인하고, 필요하면 아이패드에서 새 연결 QR을 만들어 주세요.'
    };
  }
  if (['connected', 'completed'].includes(diag.iceState) && diag.connectionState !== 'connected') {
    return {
      error: '네트워크 경로는 열렸지만 보안(DTLS) 연결이 완료되지 않았어요.',
      hint: '다시 연결 시도를 눌러 주세요.'
    };
  }
  if (hasTurn) {
    return {
      error: '아이패드와의 영상(ICE) 연결이 시간 내에 완료되지 않았어요.',
      hint: '네트워크 방화벽이나 TURN 서버 설정을 확인한 뒤 다시 연결을 눌러 주세요.'
    };
  }
  const onlyLocalOrMdns = ![...diag.localTypes, ...diag.remoteTypes].some(t => t === 'srflx' || t === 'relay');
  return {
    error: '신호는 교환되었지만 기기 간 직접 영상(ICE) 연결이 완료되지 않았어요.',
    hint: onlyLocalOrMdns && !hasStun
      ? 'STUN/TURN이 비어 있어 로컬 주소로만 시도했어요. 네트워크 환경에 따라 STUN 또는 TURN 설정이 필요해요.'
      : '현재 TURN 중계가 미설정 상태예요. 핫스팟·학교 Wi-Fi에서 기기 간 직접 통신(AP 격리/NAT)이 차단된 경우 TURN 서버(WEBRTC_ICE_SERVERS) 설정이 필요해요.'
  };
}

function parseFragment() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const room = (params.get('room') || '').trim();
  const token = (params.get('token') || '').trim();
  // Remove the pairing secret from the URL bar and history immediately.
  if (location.hash) {
    try { history.replaceState(null, '', '/camera.html'); } catch { /* Ignore restricted history contexts. */ }
  }
  if (!ROOM_ID.test(room) || !CAP_TOKEN.test(token)) return false;
  roomId = room;
  senderToken = token;
  return true;
}

function syncStandbyOverlay() {
  const mode = active ? powerMode : 'idle';
  document.body.dataset.powerMode = mode;
  if (!standbyVeil) return;
  if (!active || mode === 'live') {
    standbyVeil.hidden = true;
    standbyTitle.textContent = '';
    standbyDetail.textContent = '';
    if (previewPlayBtn) previewPlayBtn.hidden = !(active && mode === 'live' && previewPlayError && getLiveVideoTrack());
    return;
  }
  if (previewPlayBtn) previewPlayBtn.hidden = true;
  if (mode === 'standbyLow') {
    standbyTitle.textContent = '저전력 대기 중';
    standbyDetail.textContent = '미리보기 일시정지 · 전송 화질 절전 중 (카메라 센서는 켜져 있으며 촬영 시 원래 화질로 자동 복귀해요)';
    standbyVeil.hidden = false;
  } else if (mode === 'suspended') {
    standbyTitle.textContent = '카메라 자동 꺼짐 (절전)';
    standbyDetail.textContent = '메인 화면 2분 무입력으로 후면 카메라를 껐어요. 아이패드에서 시작하면 자동으로 다시 준비해요.';
    standbyVeil.hidden = false;
  } else if (mode === 'resuming') {
    standbyTitle.textContent = '카메라 다시 켜는 중';
    standbyDetail.textContent = '아이패드에서 촬영 준비를 요청해 후면 카메라를 다시 켜고 있어요.';
    standbyVeil.hidden = false;
  } else if (mode === 'resume-required') {
    standbyTitle.textContent = '카메라 재시작 필요';
    standbyDetail.textContent = '자동 재시작이 제한되었어요. 아래 ‘후면 카메라 다시 켜기’ 버튼을 눌러 주세요.';
    standbyVeil.hidden = false;
  } else {
    standbyVeil.hidden = true;
  }
}

function setState(state, label, statusText, { error = '', hint = '' } = {}) {
  badge.dataset.state = state;
  badge.textContent = label;
  if (statusText !== undefined) statusEl.textContent = statusText;
  errorEl.textContent = error;
  errorEl.hidden = !error;
  hintEl.textContent = hint;
  hintEl.hidden = !hint;
  const connectedFlow = ['starting', 'connecting', 'streaming', 'reconnecting', 'standby-low', 'suspended', 'resuming'].includes(state);
  const needsManualResume = active && powerMode === 'resume-required' && !stoppedByRemote && !isRoomExpired();
  startBtn.hidden = connectedFlow || needsManualResume || state === 'invalid' || state === 'expired' || state === 'error' || state === 'stopped';
  if (resumeBtn) resumeBtn.hidden = !needsManualResume;
  retryBtn.hidden = !(!needsManualResume && ['error', 'stopped'].includes(state) && !stoppedByRemote && !!roomId && !!senderToken && !isRoomExpired());
  stopBtn.hidden = !(connectedFlow || needsManualResume);
  const hasLiveOrStandby = active && (powerMode === 'standbyLow' || powerMode === 'suspended' || powerMode === 'resuming' || powerMode === 'resume-required' || Boolean(stream && stream.active && preview.srcObject));
  placeholder.hidden = hasLiveOrStandby;
  syncStandbyOverlay();
  renderDiagnostics();
}

function updateMetrics() {
  if (active && powerMode === 'suspended') {
    metrics.textContent = '센서 꺼짐 · 연결 유지';
    metrics.hidden = false;
    return;
  }
  const track = getLiveVideoTrack();
  if (!track) {
    metrics.hidden = true;
    metrics.textContent = '';
    return;
  }
  const settings = track.getSettings?.() || {};
  const width = settings.width || preview.videoWidth;
  const height = settings.height || preview.videoHeight;
  const fps = settings.frameRate ? Math.round(settings.frameRate) : null;
  if (width && height && powerMode === 'live') {
    baselineCapture = {
      width,
      height,
      fps: fps || baselineCapture.fps || 30,
      facingMode: settings.facingMode || baselineCapture.facingMode || 'environment'
    };
  }
  const parts = [];
  if (powerMode === 'standbyLow') {
    const enc = readEncodingSummary();
    parts.push('저전력 송출');
    if (enc.maxFramerate) parts.push(`≤${Math.round(enc.maxFramerate)}fps`);
    parts.push('미리보기 정지');
  } else {
    if (width && height) parts.push(`${width}×${height}`);
    if (fps) parts.push(`${fps}fps`);
    parts.push('무음');
  }
  metrics.textContent = parts.join(' · ');
  metrics.hidden = false;
}

function cameraErrorMessage(error) {
  const map = {
    NotAllowedError: '카메라 권한이 거부되었어요. Safari 설정에서 이 사이트의 카메라 접근을 허용한 뒤 다시 시도해 주세요.',
    NotFoundError: '후면 카메라를 찾지 못했어요. 기기 카메라 상태를 확인해 주세요.',
    NotReadableError: '다른 앱이 카메라를 사용 중이에요. 다른 앱을 닫고 다시 시도해 주세요.',
    OverconstrainedError: '요청한 카메라 해상도를 지원하지 않아 기본 설정으로 다시 시도해 주세요.'
  };
  return map[error?.name] || error?.message || '카메라를 시작하지 못했어요.';
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    wakeLockEl.textContent = '화면 켜짐 유지: 이 브라우저에서는 자동 유지가 지원되지 않아 자동 잠금을 꺼 두는 것을 권장해요.';
    return;
  }
  if (wakeLock || document.hidden) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    wakeLock = lock;
    wakeLockEl.textContent = '화면 켜짐 유지: 활성화됨 (화면이 자동으로 꺼지지 않아요).';
    lock.addEventListener('release', () => {
      if (wakeLock === lock) {
        wakeLock = null;
        if (!active) wakeLockEl.textContent = '화면 켜짐 유지: 중지됨.';
      }
    });
  } catch {
    wakeLockEl.textContent = '화면 켜짐 유지: 요청하지 못했어요. 아이폰 설정에서 자동 잠금을 해제해 두면 안정적이에요.';
  }
}

function releaseWakeLock() {
  const current = wakeLock;
  wakeLock = null;
  current?.release().catch(() => {});
  if ('wakeLock' in navigator) wakeLockEl.textContent = '화면 켜짐 유지: 중지됨.';
}

function stopStreamTracks(targetStream) {
  if (!targetStream) return;
  for (const track of targetStream.getTracks()) {
    track.onended = null;
    track.onmute = null;
    track.onunmute = null;
    try { track.stop(); } catch { /* Ignore. */ }
    ownedTracks.delete(track);
  }
}

function stopAllOwnedTracks() {
  for (const track of [...ownedTracks]) {
    track.onended = null;
    track.onmute = null;
    track.onunmute = null;
    try { track.stop(); } catch { /* Ignore. */ }
    ownedTracks.delete(track);
  }
}

async function acquireRearCamera() {
  if (!window.isSecureContext) throw Object.assign(new Error('카메라를 사용하려면 HTTPS 주소로 접속해야 해요.'), { code: 'INSECURE_CONTEXT' });
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('이 브라우저에서는 카메라 API를 사용할 수 없어요. iOS Safari에서 열어 주세요.'), { code: 'UNSUPPORTED' });
  const attempts = [
    { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } }, audio: false },
    { video: { facingMode: 'environment' }, audio: false },
    { video: true, audio: false }
  ];
  let lastError;
  for (const constraints of attempts) {
    try {
      const acquired = await navigator.mediaDevices.getUserMedia(constraints);
      // Enforce video-only strictly: never transmit microphone audio.
      acquired.getAudioTracks().forEach(track => { try { track.stop(); } catch { /* Ignore. */ } });
      const videoTrack = acquired.getVideoTracks()[0];
      if (!videoTrack) {
        stopStreamTracks(acquired);
        throw Object.assign(new Error('후면 카메라 영상 트랙을 찾지 못했어요.'), { code: 'NO_VIDEO_TRACK' });
      }
      try { if ('contentHint' in videoTrack) videoTrack.contentHint = 'motion'; } catch { /* Optional hint. */ }
      return acquired;
    } catch (error) {
      lastError = error;
      if (error?.name !== 'OverconstrainedError') break;
    }
  }
  const err = new Error(cameraErrorMessage(lastError));
  err.name = lastError?.name || 'CameraError';
  err.code = lastError?.name === 'NotAllowedError' ? 'NOT_ALLOWED' : 'GET_USER_MEDIA_FAILED';
  throw err;
}

function bindLocalTrackHandlers(videoTrack) {
  if (!videoTrack) return;
  ownedTracks.add(videoTrack);
  videoTrack.onended = () => {
    ownedTracks.delete(videoTrack);
    if (!active || intentionalTrackStop || powerMode === 'suspended') return;
    teardown({ notifyBye: true });
    setState('stopped', '카메라 중지됨', '기기에서 카메라 입력이 종료되었어요.', { error: '다시 연결 시도를 눌러 카메라를 켜 주세요.' });
  };
  videoTrack.onmute = () => {
    if (active && !intentionalTrackStop && powerMode !== 'suspended') {
      queueSignal('status', { state: 'muted' });
    }
  };
  videoTrack.onunmute = () => {
    if (active && powerMode !== 'suspended') {
      updateMetrics();
      queueSignal('status', { state: powerMode === 'standbyLow' ? 'standbyLow' : 'streaming' });
    }
  };
}

function nextClientId() {
  return `s-${Date.now().toString(36)}-${++msgCounter}`;
}

function isControlChannelReady() {
  return !!controlChannel && controlChannel.readyState === 'open' && dcHandshaked;
}

function sendControl(type, payload = {}) {
  if (!isControlChannelReady()) return false;
  try {
    controlChannel.send(JSON.stringify({ type, payload }));
    return true;
  } catch {
    return false;
  }
}

function sendRawControl(obj) {
  if (!controlChannel || controlChannel.readyState !== 'open') return false;
  try {
    controlChannel.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function pausePollingOnly() {
  clearTimeout(pollTimer); pollTimer = null;
  pollController?.abort(); pollController = null;
}

function maybePausePolling() {
  if (active && isPeerConnected() && isControlChannelReady() && !pendingRenegotiationResolve) {
    pausePollingOnly();
  }
}

function ensurePolling() {
  if (!active || !roomId || !senderSessionToken) return;
  if (isPeerConnected() && isControlChannelReady() && !pendingRenegotiationResolve) return;
  if (!pollTimer && !pollController) pollLoop();
}

function queueSignal(type, payload, gen = undefined) {
  if (!roomId || !senderSessionToken) return;
  if ((type === 'status' || type === 'bye') && sendControl(type, payload)) {
    return;
  }
  const entry = { type, payload, clientId: nextClientId(), ...(gen !== undefined ? { gen } : {}) };
  pendingOut.push(entry);
  if (type === 'offer' || type === 'bye') {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushSignals();
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushSignals();
    }, 140);
  }
}

function handleAuthFailure() {
  stoppedByRemote = true;
  diag.signalingStage = 'error';
  teardown({ notifyBye: false });
  setState('expired', '인증 오류', '카메라 세션 인증에 실패했어요.', {
    error: '아이패드 운영 설정에서 새 연결 QR을 만들어 다시 스캔해 주세요.'
  });
}

function handleSignalingError(detail) {
  diag.signalingStage = 'error';
  teardown({ notifyBye: false });
  setState('error', '신호 오류', '아이패드와 연결 신호를 주고받지 못했어요.', {
    error: detail || '네트워크 상태를 확인한 뒤 다시 연결 시도를 눌러 주세요.'
  });
}

async function flushSignals() {
  if (flushing || !pendingOut.length || !roomId || !senderSessionToken) return;
  flushing = true;
  let lastResponse = null;
  try {
    while (pendingOut.length && roomId && senderSessionToken) {
      const batch = pendingOut.slice(0, 20);
      const response = await fetch(`/api/camera/rooms/${roomId}/signals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Camera-Role': 'sender',
          'X-Camera-Token': senderSessionToken
        },
        body: JSON.stringify({ messages: batch })
      });
      lastResponse = response;
      if (response.status === 410) {
        const body = await response.json().catch(() => ({}));
        handleSessionGone(body);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        handleAuthFailure();
        return;
      }
      if (response.status === 503) {
        const body = await response.json().catch(() => ({}));
        if (TERMINAL_ERROR_CODES.has(body?.code)) {
          handleSignalingError(formatErrorWithCode(body, '신호 저장소 설정을 확인해 주세요.'));
          return;
        }
      }
      if (!response.ok) throw new Error(`Signal HTTP ${response.status}`);
      consecutiveSignalErrors = 0;
      pendingOut.splice(0, batch.length);
    }
  } catch {
    consecutiveSignalErrors += 1;
    if (active && consecutiveSignalErrors >= MAX_SIGNAL_ERRORS) {
      handleSignalingError('신호 서버 전송이 반복 실패했어요. Wi-Fi·인터넷 연결을 확인한 뒤 다시 시도해 주세요.');
      return;
    }
    if (active && pendingOut.length) {
      clearTimeout(flushTimer);
      flushTimer = setTimeout(() => { flushTimer = null; flushSignals(); }, retryDelayMs(lastResponse, consecutiveSignalErrors));
    }
  } finally {
    flushing = false;
  }
}

function handleSessionGone(body = {}) {
  const closed = body.code === 'CLOSED';
  stoppedByRemote = true;
  teardown({ notifyBye: false });
  setState(
    'expired',
    closed ? '연결 종료됨' : '세션 만료됨',
    closed ? '아이패드에서 카메라 연결을 종료했어요.' : '연결 QR의 유효 시간이 지났어요.',
    { error: '아이패드 운영 설정에서 새 연결 QR을 만들어 다시 스캔해 주세요.' }
  );
}

function resetPowerStateForNewPeer() {
  powerMode = getLiveVideoTrack() ? 'live' : 'suspended';
  appliedEncodingLayer = 'noop';
  lowEncodingApplied = false;
  previewPlayError = '';
  lastReceivedPowerSeq = 0;
  lastCompletedPowerSeq = 0;
  lastCompletedPowerAck = null;
  latestPowerCmd = null;
  powerApplying = false;
  lastHostDesiredMode = 'live';
  lastHostDesiredProfile = null;
  if (pendingRenegotiationResolve) {
    const reject = pendingRenegotiationResolve.reject;
    pendingRenegotiationResolve = null;
    reject?.(new Error('연결이 새로 시작되어 재협상이 취소되었어요.'));
  }
}

function closePeer({ deferCloseMs = 0 } = {}) {
  clearTimeout(connectTimeoutTimer); connectTimeoutTimer = null;
  clearTimeout(reconnectTimer); reconnectTimer = null;
  pendingRemoteIce = [];
  encodingApplied = false;
  dcHandshaked = false;
  videoRtpSender = null;
  if (pendingRenegotiationResolve) {
    const reject = pendingRenegotiationResolve.reject;
    pendingRenegotiationResolve = null;
    reject?.(new Error('연결이 닫혔어요.'));
  }
  if (controlChannel) {
    controlChannel.onopen = null;
    controlChannel.onmessage = null;
    controlChannel.onclose = null;
    controlChannel.onerror = null;
    if (!deferCloseMs) {
      try { controlChannel.close(); } catch { /* Already closed. */ }
    }
    controlChannel = null;
  }
  if (pc) {
    const closingPeer = pc;
    closingPeer.onicecandidate = null;
    closingPeer.oniceconnectionstatechange = null;
    closingPeer.onconnectionstatechange = null;
    closingPeer.onicegatheringstatechange = null;
    pc = null;
    if (deferCloseMs > 0) {
      setTimeout(() => { try { closingPeer.close(); } catch { /* Already closed. */ } }, deferCloseMs);
    } else {
      try { closingPeer.close(); } catch { /* Already closed. */ }
    }
  }
}

function stopLocalStream({ intentional = false } = {}) {
  const prevIntentional = intentionalTrackStop;
  if (intentional) intentionalTrackStop = true;
  try {
    if (stream) {
      stopStreamTracks(stream);
      stream = null;
    }
    stopAllOwnedTracks();
    preview.pause();
    preview.srcObject = null;
    previewPlayError = '';
  } finally {
    intentionalTrackStop = prevIntentional;
  }
  updateMetrics();
}

function stopPolling() {
  clearTimeout(pollTimer); pollTimer = null;
  clearTimeout(flushTimer); flushTimer = null;
  pollController?.abort(); pollController = null;
  pendingOut = [];
}

function teardown({ notifyBye = false, keepalive = false } = {}) {
  active = false;
  clearRoomExpiryTimer();
  latestPowerCmd = null;
  powerApplying = false;
  const byeRoom = roomId;
  const byeToken = senderSessionToken;
  let sentDcBye = false;
  if (notifyBye && !keepalive && controlChannel?.readyState === 'open') {
    try {
      controlChannel.send(JSON.stringify({ type: 'bye', payload: { reason: 'user-stop' } }));
      sentDcBye = true;
    } catch { /* Fall back to HTTP signaling. */ }
  }
  stopPolling();
  closePeer({ deferCloseMs: sentDcBye ? 80 : 0 });
  stopLocalStream({ intentional: true });
  powerMode = 'live';
  appliedEncodingLayer = 'noop';
  lowEncodingApplied = false;
  releaseWakeLock();
  if (notifyBye && !sentDcBye && byeRoom && byeToken) {
    fetch(`/api/camera/rooms/${byeRoom}/signals`, {
      method: 'POST',
      keepalive,
      headers: {
        'Content-Type': 'application/json',
        'X-Camera-Role': 'sender',
        'X-Camera-Token': byeToken
      },
      body: JSON.stringify({ messages: [{ type: 'bye', payload: { reason: keepalive ? 'pagehide' : 'user-stop' }, clientId: nextClientId() }] })
    }).catch(() => {});
  }
}

function scheduleConnectTimeout(timeoutMs = CONNECT_TIMEOUT_MS) {
  clearTimeout(connectTimeoutTimer);
  connectTimeoutTimer = setTimeout(() => {
    connectTimeoutTimer = null;
    if (!active || !pc) return;
    if (isPeerConnected()) return;
    const diagnosis = diagnoseConnectionFailure();
    teardown({ notifyBye: false });
    setState('error', '연결 시간 초과', '아이패드와 시간 내에 연결되지 않았어요.', diagnosis);
  }, timeoutMs);
}

function isPeerConnected() {
  if (!pc) return false;
  const ice = pc.iceConnectionState;
  const conn = pc.connectionState;
  const iceReady = ice === 'connected' || ice === 'completed';
  if (conn !== undefined) return conn === 'connected' || (iceReady && conn !== 'failed' && conn !== 'closed' && conn !== 'disconnected' && conn !== 'connecting');
  return iceReady;
}

function waitInitialGathering(peer, maxMs = GATHER_WAIT_MS) {
  if (!peer || peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onGather);
      resolve();
    };
    const onGather = () => {
      if (peer.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, maxMs);
    peer.addEventListener('icegatheringstatechange', onGather);
  });
}

function normalizePositive(value, fallback, min = 1) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

async function applySenderEncodingProfile(mode, profile = {}) {
  const sender = videoRtpSender || pc?.getSenders?.().find(s => s.track?.kind === 'video');
  if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
    encodingParamsSupported = false;
    return { ok: false, unsupported: true, errorCode: 'PARAMS_UNSUPPORTED', error: '브라우저가 송출 파라미터 제어를 지원하지 않아요.' };
  }
  const target = mode === 'standbyLow'
    ? {
        maxFramerate: normalizePositive(profile.maxFramerate, STANDBY_LOW_PROFILE.maxFramerate, 1),
        maxBitrate: normalizePositive(profile.maxBitrate, STANDBY_LOW_PROFILE.maxBitrate, 50000),
        scaleResolutionDownBy: normalizePositive(profile.scaleResolutionDownBy, STANDBY_LOW_PROFILE.scaleResolutionDownBy, 1)
      }
    : {
        maxFramerate: normalizePositive(profile.maxFramerate, LIVE_PROFILE.maxFramerate, 1),
        maxBitrate: normalizePositive(profile.maxBitrate, LIVE_PROFILE.maxBitrate, 500000),
        scaleResolutionDownBy: 1
      };

  const variants = mode === 'standbyLow'
    ? [
        { ...target, degradationPreference: 'balanced' },
        target,
        { maxFramerate: target.maxFramerate, maxBitrate: target.maxBitrate },
        { maxBitrate: target.maxBitrate }
      ]
    : [
        { ...target, degradationPreference: 'maintain-resolution' },
        target
      ];

  let lastError = null;
  for (const variant of variants) {
    try {
      const params = sender.getParameters();
      if (!params || !Array.isArray(params.encodings) || !params.encodings.length) {
        encodingParamsSupported = false;
        return { ok: false, unsupported: true, errorCode: 'PARAMS_UNSUPPORTED', error: '송출 인코딩 슬롯을 찾지 못했어요.' };
      }
      if (variant.degradationPreference !== undefined) {
        params.degradationPreference = variant.degradationPreference;
      }
      const enc = params.encodings[0];
      enc.active = true;
      if (variant.maxFramerate !== undefined) enc.maxFramerate = variant.maxFramerate;
      else delete enc.maxFramerate;
      if (variant.maxBitrate !== undefined) enc.maxBitrate = variant.maxBitrate;
      else delete enc.maxBitrate;
      if (variant.scaleResolutionDownBy !== undefined) enc.scaleResolutionDownBy = variant.scaleResolutionDownBy;
      else enc.scaleResolutionDownBy = 1;

      await sender.setParameters(params);
      const readback = sender.getParameters()?.encodings?.[0] || {};
      if (mode === 'live') {
        const scaleOk = readback.scaleResolutionDownBy === undefined || readback.scaleResolutionDownBy <= 1.05;
        const fpsOk = readback.maxFramerate === undefined || readback.maxFramerate >= Math.min(20, target.maxFramerate);
        const bitrateOk = readback.maxBitrate === undefined || readback.maxBitrate >= Math.min(2000000, target.maxBitrate);
        if (!scaleOk || !fpsOk || !bitrateOk || readback.active === false) {
          throw new Error('고화질 송출 파라미터 복구 검증에 실패했어요.');
        }
        lowEncodingApplied = false;
        encodingApplied = true;
        return { ok: true, readback };
      }
      const lowApplied =
        (readback.maxBitrate !== undefined && readback.maxBitrate <= target.maxBitrate + 50000) ||
        (readback.maxFramerate !== undefined && readback.maxFramerate <= target.maxFramerate + 2) ||
        (readback.scaleResolutionDownBy !== undefined && readback.scaleResolutionDownBy > 1.2);
      if (lowApplied) {
        lowEncodingApplied = true;
        return { ok: true, readback };
      }
      lastError = new Error('저전력 송출 파라미터가 반영되지 않았어요.');
    } catch (error) {
      lastError = error;
    }
  }
  return {
    ok: false,
    unsupported: false,
    errorCode: 'PARAMS_REJECTED',
    error: lastError?.message || '송출 파라미터 적용에 실패했어요.'
  };
}

async function applyVideoEncodingHint() {
  if (encodingApplied || !pc || !getLiveVideoTrack()) return;
  const result = await applySenderEncodingProfile('live', LIVE_PROFILE);
  if (result.ok) encodingApplied = true;
}

async function syncLocalPreviewForMode(mode) {
  previewPlayError = '';
  if (mode === 'suspended' || mode === 'resuming' || mode === 'resume-required') {
    preview.pause();
    if (mode === 'suspended') preview.srcObject = null;
    syncStandbyOverlay();
    return;
  }
  if (mode === 'standbyLow') {
    // Pause local DOM video decoding/compositing while keeping the MediaStreamTrack live on RTCRtpSender.
    preview.pause();
    syncStandbyOverlay();
    return;
  }
  const track = getLiveVideoTrack();
  if (!track || !stream) {
    preview.pause();
    syncStandbyOverlay();
    return;
  }
  if (preview.srcObject !== stream) preview.srcObject = stream;
  preview.muted = true;
  preview.playsInline = true;
  syncStandbyOverlay();
  try {
    await preview.play();
  } catch (error) {
    // Autoplay rejection on local preview must NOT fail actual WebRTC transmission.
    previewPlayError = error?.name || 'PlayRejected';
    syncStandbyOverlay();
  }
}

async function renegotiateOnce(expectedEpoch, timeoutMs = RECONNECT_TIMEOUT_MS) {
  if (!active || !pc || expectedEpoch !== connectionEpoch) {
    throw Object.assign(new Error('연결 세대가 변경되었어요.'), { code: 'STALE_EPOCH' });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingRenegotiationResolve?.timer === timer) pendingRenegotiationResolve = null;
      reject(Object.assign(new Error('카메라 재협상 응답 시간이 초과되었어요.'), { code: 'RENEGOTIATE_TIMEOUT' }));
    }, timeoutMs);
    pendingRenegotiationResolve = {
      timer,
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: err => { clearTimeout(timer); reject(err); }
    };
    sendRawControl({ type: 'renegotiate-start', epoch: expectedEpoch });
    ensurePolling();
    createAndSendOffer({ timeoutMs }).catch(err => {
      if (pendingRenegotiationResolve?.timer === timer) {
        pendingRenegotiationResolve = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function suspendCameraSensor(cmdEpoch) {
  if (!active || cmdEpoch !== connectionEpoch || !pc) {
    return { ok: false, appliedState: 'failed', appliedLayer: 'failed', errorCode: 'STALE_EPOCH', error: '연결이 종료되었어요.' };
  }
  if (powerMode === 'suspended' && !getLiveVideoTrack()) {
    await syncLocalPreviewForMode('suspended');
    setState('suspended', '카메라 꺼짐', '메인 화면 2분 무입력으로 카메라를 자동으로 껐어요. 다음 팀이 시작하면 자동으로 켜져요.');
    updateMetrics();
    return { ok: true, appliedState: 'suspended', appliedLayer: 'sensor-stopped' };
  }
  if (!videoRtpSender || typeof videoRtpSender.replaceTrack !== 'function') {
    return { ok: false, appliedState: 'failed', appliedLayer: 'failed', errorCode: 'REPLACE_TRACK_UNSUPPORTED', error: '브라우저가 트랙 분리를 지원하지 않아요.' };
  }
  intentionalTrackStop = true;
  try {
    await videoRtpSender.replaceTrack(null);
    stopLocalStream({ intentional: true });
    lowEncodingApplied = false;
    encodingApplied = false;
    powerMode = 'suspended';
    appliedEncodingLayer = 'sensor-stopped';
    await syncLocalPreviewForMode('suspended');
    setState('suspended', '카메라 꺼짐', '메인 화면 2분 무입력으로 카메라를 자동으로 껐어요. 다음 팀이 시작하면 자동으로 켜져요.');
    updateMetrics();
    return { ok: true, appliedState: 'suspended', appliedLayer: 'sensor-stopped' };
  } catch (error) {
    return {
      ok: false,
      appliedState: 'failed',
      appliedLayer: 'failed',
      errorCode: 'SUSPEND_FAILED',
      error: error?.message || '카메라 절전 종료에 실패했어요.'
    };
  } finally {
    intentionalTrackStop = false;
  }
}

async function resumeCameraSensor(targetMode, profile, cmdEpoch) {
  if (isRoomExpired()) {
    handleSessionGone({ code: 'EXPIRED' });
    return { ok: false, appliedState: 'failed', appliedLayer: 'failed', errorCode: 'EXPIRED', error: '연결 세션이 만료되었어요.' };
  }
  if (!active || cmdEpoch !== connectionEpoch || !pc) {
    return { ok: false, appliedState: 'failed', appliedLayer: 'failed', errorCode: 'STALE_EPOCH', error: '연결이 변경되었어요.' };
  }
  powerMode = 'resuming';
  setState('resuming', '카메라 준비 중', '후면 카메라를 다시 켜고 있어요.');
  updateMetrics();

  let acquired;
  try {
    acquired = await acquireRearCamera();
  } catch (error) {
    if (active && cmdEpoch === connectionEpoch) {
      powerMode = 'resume-required';
      appliedEncodingLayer = 'failed';
      setState('error', '재시작 필요', '후면 카메라 자동 재시작이 제한되었어요.', {
        error: error.message || '아래 ‘후면 카메라 다시 켜기’ 버튼을 눌러 카메라를 켜 주세요.'
      });
      updateMetrics();
    }
    return {
      ok: false,
      appliedState: 'failed',
      appliedLayer: 'failed',
      errorCode: error?.code || (error?.name === 'NotAllowedError' ? 'NOT_ALLOWED' : 'GET_USER_MEDIA_FAILED'),
      error: error?.message || '후면 카메라를 자동으로 다시 켜지 못했어요.'
    };
  }

  // Guard against race: session stopped, expired, peer replaced, or suspended requested again while getUserMedia was pending.
  if (!active || cmdEpoch !== connectionEpoch || !pc || isRoomExpired() || latestPowerCmd?.mode === 'suspended') {
    stopStreamTracks(acquired);
    if (isRoomExpired()) {
      handleSessionGone({ code: 'EXPIRED' });
      return { ok: false, appliedState: 'failed', appliedLayer: 'failed', errorCode: 'EXPIRED', error: '연결 세션이 만료되었어요.' };
    }
    return { ok: false, superseded: true, appliedState: 'suspended', appliedLayer: 'sensor-stopped', errorCode: 'SUPERSEDED', error: '새 대기 명령으로 카메라 획득을 취소했어요.' };
  }

  const videoTrack = acquired.getVideoTracks()[0];
  try {
    if (!videoRtpSender || typeof videoRtpSender.replaceTrack !== 'function') {
      throw Object.assign(new Error('송출 트랙 교체 기능을 사용할 수 없어요.'), { code: 'REPLACE_TRACK_FAILED' });
    }
    try {
      await videoRtpSender.replaceTrack(videoTrack);
    } catch (replaceErr) {
      // Bounded single renegotiation when Safari/WebRTC rejects replaceTrack across codec/resolution envelope.
      if (replaceErr?.name === 'InvalidModificationError' || /renegotiat|modification/i.test(String(replaceErr?.message || ''))) {
        try { pc.removeTrack(videoRtpSender); } catch { /* Ignore. */ }
        videoRtpSender = pc.addTrack(videoTrack, acquired);
        await renegotiateOnce(cmdEpoch, RECONNECT_TIMEOUT_MS);
      } else {
        throw Object.assign(replaceErr, { code: 'REPLACE_TRACK_FAILED' });
      }
    }
  } catch (error) {
    stopStreamTracks(acquired);
    if (active && cmdEpoch === connectionEpoch) {
      powerMode = 'resume-required';
      appliedEncodingLayer = 'failed';
      setState('error', '재시작 필요', '카메라 영상을 다시 연결하지 못했어요.', {
        error: '아래 ‘후면 카메라 다시 켜기’ 버튼을 눌러 주세요.'
      });
      updateMetrics();
    }
    return {
      ok: false,
      appliedState: 'failed',
      appliedLayer: 'failed',
      errorCode: error?.code || 'REPLACE_TRACK_FAILED',
      error: error?.message || '카메라 송출 트랙을 다시 연결하지 못했어요.'
    };
  }

  // Re-check race after replaceTrack / bounded renegotiation.
  if (!active || cmdEpoch !== connectionEpoch || !pc || isRoomExpired() || latestPowerCmd?.mode === 'suspended') {
    intentionalTrackStop = true;
    try { await videoRtpSender?.replaceTrack?.(null); } catch { /* Ignore. */ }
    stopStreamTracks(acquired);
    intentionalTrackStop = false;
    return { ok: false, superseded: true, appliedState: 'suspended', appliedLayer: 'sensor-stopped', errorCode: 'SUPERSEDED', error: '새 명령으로 취소되었어요.' };
  }

  stream = acquired;
  bindLocalTrackHandlers(videoTrack);
  const encRes = await applySenderEncodingProfile(targetMode, profile);
  if (targetMode === 'live' && !encRes.ok && encodingParamsSupported) {
    powerMode = 'resume-required';
    appliedEncodingLayer = 'failed';
    setState('error', '재시작 필요', '고화질 송출 설정을 복구하지 못했어요.', {
      error: '아래 ‘후면 카메라 다시 켜기’ 버튼을 눌러 주세요.'
    });
    updateMetrics();
    return {
      ok: false,
      appliedState: 'failed',
      appliedLayer: 'failed',
      errorCode: encRes.errorCode || 'PARAMS_REJECTED',
      error: encRes.error || '고화질 송출 설정 적용에 실패했어요.'
    };
  }

  powerMode = targetMode;
  appliedEncodingLayer = encRes.ok ? 'params+preview' : 'preview-only';
  await syncLocalPreviewForMode(targetMode);
  if (targetMode === 'standbyLow') {
    setState('standby-low', '저전력 대기', '촬영 대기 중이에요. 다음 팀 촬영 준비 시 원래 화질로 자동 복귀해요.');
  } else {
    setState('streaming', '송출 중', '아이패드로 후면 카메라 영상을 실시간 전송하고 있어요.');
  }
  updateMetrics();
  return {
    ok: true,
    appliedState: targetMode,
    appliedLayer: appliedEncodingLayer,
    ...(encRes.ok ? {} : { warning: encRes.errorCode || 'PARAMS_UNSUPPORTED' })
  };
}

async function applyPowerCommand(cmd) {
  const cmdEpoch = cmd.epoch !== undefined ? cmd.epoch : connectionEpoch;
  if (!active || !pc || cmdEpoch !== connectionEpoch) {
    return null;
  }
  if (isRoomExpired()) {
    handleSessionGone({ code: 'EXPIRED' });
    return {
      type: 'power-ack',
      epoch: connectionEpoch,
      gen: currentGen,
      seq: cmd.seq,
      teamRun: cmd.teamRun ?? 0,
      requestedMode: cmd.mode,
      appliedState: 'failed',
      appliedLayer: 'failed',
      ok: false,
      actualSettings: readActualSenderState(),
      errorCode: 'EXPIRED',
      error: '연결 세션 유효 시간(4시간)이 만료되었어요.'
    };
  }

  const mode = cmd.mode === 'suspended' ? 'suspended' : cmd.mode === 'standbyLow' ? 'standbyLow' : 'live';
  const profile = cmd.profile || (mode === 'standbyLow' ? STANDBY_LOW_PROFILE : LIVE_PROFILE);
  lastHostDesiredMode = mode;
  lastHostDesiredProfile = profile;

  let outcome;
  if (mode === 'suspended') {
    outcome = await suspendCameraSensor(cmdEpoch);
  } else if (!getLiveVideoTrack()) {
    outcome = await resumeCameraSensor(mode, profile, cmdEpoch);
  } else if (mode === 'standbyLow') {
    const encRes = await applySenderEncodingProfile('standbyLow', profile);
    powerMode = 'standbyLow';
    appliedEncodingLayer = encRes.ok ? 'params+preview' : 'preview-only';
    await syncLocalPreviewForMode('standbyLow');
    setState('standby-low', '저전력 대기', '촬영 대기 중이에요. 촬영 준비 시 원래 화질로 자동 복귀해요.');
    updateMetrics();
    outcome = {
      ok: true,
      appliedState: 'standbyLow',
      appliedLayer: appliedEncodingLayer,
      ...(encRes.ok ? {} : { warning: encRes.errorCode || 'PARAMS_UNSUPPORTED' })
    };
  } else {
    // mode === 'live' with live track already active
    if (lowEncodingApplied || !encodingApplied) {
      const encRes = await applySenderEncodingProfile('live', profile);
      if (!encRes.ok && lowEncodingApplied) {
        // Low profile was active and restoring live failed -> MUST NOT pretend success!
        appliedEncodingLayer = 'failed';
        setState('error', '화질 복구 실패', '고화질 송출로 복귀하지 못했어요.', {
          error: encRes.error || '아이패드에서 다시 연결하거나 송출을 재시작해 주세요.'
        });
        updateMetrics();
        outcome = {
          ok: false,
          appliedState: 'failed',
          appliedLayer: 'failed',
          errorCode: encRes.errorCode || 'PARAMS_REJECTED',
          error: encRes.error || '고화질 송출 복구에 실패했어요.'
        };
      } else {
        powerMode = 'live';
        appliedEncodingLayer = encRes.ok ? 'params+preview' : 'preview-only';
        await syncLocalPreviewForMode('live');
        setState('streaming', '송출 중', '아이패드로 후면 카메라 영상을 실시간 전송하고 있어요.');
        updateMetrics();
        outcome = {
          ok: true,
          appliedState: 'live',
          appliedLayer: appliedEncodingLayer,
          ...(encRes.ok ? {} : { warning: encRes.errorCode || 'PARAMS_UNSUPPORTED' })
        };
      }
    } else {
      powerMode = 'live';
      appliedEncodingLayer = encodingParamsSupported ? 'params+preview' : 'preview-only';
      await syncLocalPreviewForMode('live');
      setState('streaming', '송출 중', '아이패드로 후면 카메라 영상을 실시간 전송하고 있어요.');
      updateMetrics();
      outcome = {
        ok: true,
        appliedState: 'live',
        appliedLayer: appliedEncodingLayer
      };
    }
  }

  if (!active || cmdEpoch !== connectionEpoch) return null;
  const ack = {
    type: 'power-ack',
    epoch: connectionEpoch,
    gen: currentGen,
    seq: cmd.seq,
    teamRun: cmd.teamRun ?? 0,
    requestedMode: mode,
    appliedState: outcome.appliedState,
    appliedLayer: outcome.appliedLayer,
    ok: Boolean(outcome.ok),
    actualSettings: readActualSenderState(),
    ...(outcome.warning ? { warning: outcome.warning } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    ...(outcome.error ? { error: outcome.error } : {})
  };
  if (!outcome.superseded) {
    lastCompletedPowerSeq = cmd.seq;
    lastCompletedPowerAck = ack;
    sendRawControl(ack);
  }
  return ack;
}

async function drainPowerQueue() {
  if (powerApplying) return;
  powerApplying = true;
  try {
    while (latestPowerCmd && active && pc) {
      const next = latestPowerCmd;
      latestPowerCmd = null;
      await applyPowerCommand(next);
    }
  } finally {
    powerApplying = false;
    if (latestPowerCmd && active && pc) {
      drainPowerQueue();
    }
  }
}

function handlePowerSet(msg) {
  if (!active || !pc || !msg || typeof msg.seq !== 'number') return;
  if (msg.epoch !== undefined && msg.epoch !== connectionEpoch) return;
  if (msg.seq < lastReceivedPowerSeq) return;
  if (msg.seq === lastCompletedPowerSeq && lastCompletedPowerAck) {
    sendRawControl(lastCompletedPowerAck);
    return;
  }
  lastReceivedPowerSeq = msg.seq;
  latestPowerCmd = msg;
  drainPowerQueue();
}

async function manualResumeFromUserGesture() {
  if (manualResuming) return;
  if (isRoomExpired()) {
    handleSessionGone({ code: 'EXPIRED' });
    return;
  }
  if (!active || !pc || !isPeerConnected()) {
    await startStreaming();
    return;
  }
  manualResuming = true;
  try {
    await acquireWakeLock();
    const targetMode = lastHostDesiredMode === 'standbyLow' ? 'standbyLow' : 'live';
    const profile = lastHostDesiredProfile || (targetMode === 'standbyLow' ? STANDBY_LOW_PROFILE : LIVE_PROFILE);
    const outcome = await resumeCameraSensor(targetMode, profile, connectionEpoch);
    if (outcome.ok) {
      const ack = {
        type: 'power-ack',
        epoch: connectionEpoch,
        gen: currentGen,
        seq: lastReceivedPowerSeq,
        teamRun: 0,
        requestedMode: targetMode,
        appliedState: outcome.appliedState,
        appliedLayer: outcome.appliedLayer,
        ok: true,
        manualResume: true,
        actualSettings: readActualSenderState()
      };
      lastCompletedPowerSeq = lastReceivedPowerSeq;
      lastCompletedPowerAck = ack;
      sendRawControl(ack);
      queueSignal('status', { state: targetMode === 'standbyLow' ? 'standbyLow' : 'streaming', ...readActualSenderState() });
    }
  } finally {
    manualResuming = false;
  }
}

async function createAndSendOffer({ iceRestart = false, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  if (!pc || !active) return;
  const gen = ++currentGen;
  const peer = pc;
  let sdpSent = false;
  const sentCandidates = new Set();

  peer.onicecandidate = event => {
    if (!active || pc !== peer || currentGen !== gen) return;
    if (event.candidate) {
      const candidateText = event.candidate.candidate || '';
      if (!candidateText) return;
      const kind = classifyCandidate(candidateText);
      if (kind) { diag.localTypes.add(kind); renderDiagnostics(); }
      if (!sdpSent) return; // Initial candidates are bundled inside localDescription.sdp.
      if (sentCandidates.has(candidateText)) return;
      sentCandidates.add(candidateText);
      queueSignal('ice', {
        candidate: candidateText,
        sdpMid: event.candidate.sdpMid ?? null,
        sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
        usernameFragment: event.candidate.usernameFragment ?? null
      }, gen);
    } else if (sdpSent) {
      queueSignal('ice', null, gen);
    }
  };

  const offer = await peer.createOffer(iceRestart ? { iceRestart: true } : undefined);
  await peer.setLocalDescription(offer);
  // Wait briefly so initial host/STUN candidates are bundled inside the offer SDP itself.
  await waitInitialGathering(peer, GATHER_WAIT_MS);
  if (!active || pc !== peer || currentGen !== gen) return;
  const localDesc = peer.localDescription || offer;
  recordSdpCandidates(localDesc.sdp, diag.localTypes);
  for (const line of (localDesc.sdp || '').split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) sentCandidates.add(line.slice(2));
  }
  sdpSent = true;
  diag.signalingStage = 'offer-sent';
  renderDiagnostics();
  queueSignal('offer', { type: localDesc.type, sdp: localDesc.sdp }, gen);
  if (peer.iceGatheringState === 'complete') queueSignal('ice', null, gen);
  scheduleConnectTimeout(timeoutMs);
}

async function setupPeerConnection({ timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  closePeer();
  if (typeof window.RTCPeerConnection !== 'function') {
    throw new Error('이 브라우저에서는 WebRTC 실시간 카메라 연결을 지원하지 않아요. 최신 iOS Safari를 사용해 주세요.');
  }
  const videoTrack = getLiveVideoTrack();
  if (!videoTrack) throw new Error('활성 카메라 영상이 없어요.');

  connectionEpoch += 1;
  resetPowerStateForNewPeer();

  diag.iceState = 'new';
  diag.connectionState = 'new';
  diag.localTypes = new Set();
  diag.remoteTypes = new Set();

  pc = new RTCPeerConnection({ iceServers });
  videoRtpSender = pc.addTrack(videoTrack, stream);
  try {
    const dc = pc.createDataChannel('booth-control', { ordered: true });
    controlChannel = dc;
    dcHandshaked = false;
    dc.onopen = () => {
      if (controlChannel !== dc) return;
      try {
        dc.send(JSON.stringify({
          type: 'dc-ready',
          gen: currentGen,
          epoch: connectionEpoch,
          protocolVersion: POWER_PROTOCOL_VERSION,
          capabilities: detectSenderCapabilities(),
          powerState: powerMode,
          actualSettings: readActualSenderState(),
          expiresAt: roomExpiresAt || 0
        }));
      } catch { /* Ignore. */ }
    };
    dc.onmessage = event => {
      if (controlChannel !== dc || typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'dc-ack') {
        dcHandshaked = dc.readyState === 'open';
        if (Number(msg.expiresAt) > 0 && (!roomExpiresAt || Number(msg.expiresAt) < roomExpiresAt)) {
          roomExpiresAt = Number(msg.expiresAt);
          scheduleRoomExpiryTimer();
        }
        maybePausePolling();
        if (msg.desired && typeof msg.desired === 'object' && typeof msg.desired.seq === 'number') {
          handlePowerSet(msg.desired);
        }
        return;
      }
      if (msg.type === 'ping') {
        sendRawControl({
          type: 'pong',
          at: msg.at ?? Date.now(),
          epoch: connectionEpoch,
          powerState: powerMode,
          trackState: getTrackState(),
          hidden: document.hidden
        });
        return;
      }
      if (msg.type === 'power-set') {
        handlePowerSet(msg);
        return;
      }
      if (msg.type === 'bye' || msg.type === 'restart') {
        handleIncomingMessage(msg).catch(() => {});
      }
    };
    dc.onclose = () => {
      if (controlChannel !== dc) return;
      controlChannel = null;
      dcHandshaked = false;
      ensurePolling();
    };
    dc.onerror = () => {
      if (controlChannel !== dc) return;
      dcHandshaked = false;
      ensurePolling();
    };
  } catch { /* DataChannel optional; HTTP signaling fallback stays active. */ }

  const handleStateChange = () => {
    if (!pc || !active) return;
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState || 'new';
    diag.iceState = ice;
    diag.connectionState = conn;
    renderDiagnostics();

    if (isPeerConnected()) {
      clearTimeout(connectTimeoutTimer); connectTimeoutTimer = null;
      clearTimeout(reconnectTimer); reconnectTimer = null;
      autoRestarted = false;
      if (powerMode === 'live') {
        applyVideoEncodingHint();
        setState('streaming', '송출 중', '아이패드로 후면 카메라 영상을 실시간 전송하고 있어요.');
      } else if (powerMode === 'standbyLow') {
        setState('standby-low', '저전력 대기', '촬영 대기 중이에요. 촬영 준비 시 원래 화질로 자동 복귀해요.');
      } else if (powerMode === 'suspended') {
        setState('suspended', '카메라 꺼짐', '메인 화면 2분 무입력으로 카메라를 자동으로 껐어요. 다음 팀이 시작하면 자동으로 켜져요.');
      }
      maybePausePolling();
      return;
    }
    if ((ice === 'connected' || ice === 'completed') && conn === 'connecting') {
      setState('connecting', '보안 연결 중', '네트워크가 연결되어 보안(DTLS) 연결을 마무리하고 있어요.');
      return;
    }
    if (ice === 'disconnected' || conn === 'disconnected') {
      ensurePolling();
      setState('reconnecting', '재연결 중', '네트워크가 잠시 흔들렸어요. 자동으로 다시 연결하고 있어요.');
      scheduleConnectTimeout(RECONNECT_TIMEOUT_MS);
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!active || !pc) return;
          if (pc.iceConnectionState === 'disconnected' && !autoRestarted) {
            autoRestarted = true;
            createAndSendOffer({ iceRestart: true, timeoutMs: RECONNECT_TIMEOUT_MS }).catch(() => {});
          }
        }, 2500);
      }
      return;
    }
    if (ice === 'failed' || conn === 'failed') {
      clearTimeout(connectTimeoutTimer); connectTimeoutTimer = null;
      const diagnosis = diagnoseConnectionFailure();
      teardown({ notifyBye: false });
      setState('error', '연결 실패', '아이패드와의 영상 연결에 실패했어요.', diagnosis);
    }
  };

  pc.oniceconnectionstatechange = handleStateChange;
  pc.onconnectionstatechange = handleStateChange;

  const settings = videoTrack.getSettings?.() || {};
  queueSignal('status', {
    state: 'streaming',
    facingMode: settings.facingMode || 'environment',
    width: settings.width || preview.videoWidth || 0,
    height: settings.height || preview.videoHeight || 0,
    fps: settings.frameRate ? Math.round(settings.frameRate) : 30
  });
  await createAndSendOffer({ timeoutMs });
}

async function applyRemoteIce(payload) {
  if (!pc || !pc.remoteDescription) return;
  if (payload === null) {
    try { await pc.addIceCandidate(null); } catch { /* Safari may reject null end-of-candidates; safe to ignore. */ }
    return;
  }
  if (!payload?.candidate) return;
  const kind = classifyCandidate(payload.candidate);
  if (kind) { diag.remoteTypes.add(kind); renderDiagnostics(); }
  await pc.addIceCandidate(payload).catch(() => {});
}

async function handleIncomingMessage(msg) {
  if (!active || !msg) return;
  if (msg.type === 'bye') {
    handleSessionGone({ code: msg.payload?.reason === 'expired' ? 'EXPIRED' : 'CLOSED' });
    return;
  }
  if (msg.type === 'restart') {
    if (isRoomExpired()) {
      handleSessionGone({ code: 'EXPIRED' });
      return;
    }
    setState('reconnecting', '재연결 중', '아이패드 요청으로 연결을 다시 맞추고 있어요.');
    if (!getLiveVideoTrack()) {
      // If sensor was auto-suspended, try re-acquiring automatically before falling back to explicit button.
      try {
        stream = await acquireRearCamera();
        const videoTrack = stream.getVideoTracks()[0];
        bindLocalTrackHandlers(videoTrack);
        preview.srcObject = stream;
        preview.muted = true;
        preview.playsInline = true;
        await preview.play().catch(err => { previewPlayError = err?.name || 'PlayRejected'; });
        updateMetrics();
      } catch (error) {
        teardown({ notifyBye: false });
        setState('error', '카메라 재시작 필요', '카메라가 중지되어 있어요.', { error: error?.message || '아래 ‘다시 연결 시도’ 버튼을 눌러 카메라를 다시 시작해 주세요.' });
        return;
      }
    }
    try {
      await setupPeerConnection({ timeoutMs: RECONNECT_TIMEOUT_MS });
      ensurePolling();
    } catch (error) {
      teardown({ notifyBye: false });
      setState('error', '연결 오류', '재연결에 실패했어요.', { error: error.message });
    }
    return;
  }
  if (!pc) return;
  if (msg.type === 'answer') {
    if (msg.gen !== undefined && msg.gen !== currentGen) return;
    if (pc.signalingState === 'have-local-offer') {
      recordSdpCandidates(msg.payload?.sdp, diag.remoteTypes);
      await pc.setRemoteDescription(msg.payload);
      diag.signalingStage = 'answer-received';
      renderDiagnostics();
      const matching = pendingRemoteIce.filter(item => item.gen === undefined || item.gen === currentGen);
      pendingRemoteIce = [];
      for (const item of matching) {
        await applyRemoteIce(item.payload);
      }
      if (pendingRenegotiationResolve) {
        const resolve = pendingRenegotiationResolve.resolve;
        pendingRenegotiationResolve = null;
        resolve();
      }
      if (isPeerConnected()) {
        clearTimeout(connectTimeoutTimer); connectTimeoutTimer = null;
        if (powerMode === 'live') {
          applyVideoEncodingHint();
          setState('streaming', '송출 중', '아이패드로 후면 카메라 영상을 실시간 전송하고 있어요.');
        }
        maybePausePolling();
      }
    }
    return;
  }
  if (msg.type === 'ice') {
    if (msg.gen !== undefined && msg.gen !== currentGen) return;
    if (pc.remoteDescription) {
      await applyRemoteIce(msg.payload);
    } else {
      pendingRemoteIce.push({ gen: msg.gen, payload: msg.payload });
    }
  }
}

async function pollLoop() {
  if (!active || !roomId || !senderSessionToken) return;
  if (isPeerConnected() && isControlChannelReady() && !pendingRenegotiationResolve) return;
  pollController = new AbortController();
  let lastResponse = null;
  try {
    const response = await fetch(`/api/camera/rooms/${roomId}/signals?after=${after}`, {
      cache: 'no-store',
      signal: pollController.signal,
      headers: {
        'X-Camera-Role': 'sender',
        'X-Camera-Token': senderSessionToken
      }
    });
    lastResponse = response;
    if (response.status === 410) {
      const body = await response.json().catch(() => ({}));
      handleSessionGone(body);
      return;
    }
    if (response.status === 401 || response.status === 403) {
      handleAuthFailure();
      return;
    }
    if (response.status === 503) {
      const body = await response.json().catch(() => ({}));
      if (TERMINAL_ERROR_CODES.has(body?.code)) {
        handleSignalingError(formatErrorWithCode(body, '신호 저장소 설정을 확인해 주세요.'));
        return;
      }
    }
    if (!response.ok) throw new Error(`Poll HTTP ${response.status}`);
    consecutiveSignalErrors = 0;
    const data = await response.json();
    if (Number(data.expiresAt) > 0 && (!roomExpiresAt || Number(data.expiresAt) < roomExpiresAt)) {
      roomExpiresAt = Number(data.expiresAt);
      scheduleRoomExpiryTimer();
    }
    const messages = Array.isArray(data.messages) ? data.messages : [];
    for (const msg of messages) {
      try {
        await handleIncomingMessage(msg);
      } catch {
        if (msg.type === 'answer') {
          after = Math.max(after, Number(msg.seq) || 0);
          handleSignalingError('아이패드 연결 응답(SDP)을 처리하지 못했어요. 다시 연결 시도를 눌러 주세요.');
          return;
        }
      }
      after = Math.max(after, Number(msg.seq) || 0);
      if (!active) return;
    }
    if (!messages.length) {
      after = Math.max(after, Number(data.nextAfter) || 0);
    }
  } catch (error) {
    if (error?.name === 'AbortError' || !active) return;
    consecutiveSignalErrors += 1;
    if (consecutiveSignalErrors >= MAX_SIGNAL_ERRORS) {
      handleSignalingError('신호 서버 응답이 반복 실패했어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.');
      return;
    }
  } finally {
    pollController = null;
  }
  if (!active) return;
  if (isPeerConnected() && isControlChannelReady() && !pendingRenegotiationResolve) return;
  const nextDelay = consecutiveSignalErrors > 0
    ? retryDelayMs(lastResponse, consecutiveSignalErrors)
    : isPeerConnected()
      ? STEADY_POLL_MS
      : FAST_POLL_MS;
  pollTimer = setTimeout(pollLoop, nextDelay);
}

async function startStreaming() {
  if (!roomId || !senderToken || active) return;
  if (isRoomExpired()) {
    handleSessionGone({ code: 'EXPIRED' });
    return;
  }
  stoppedByRemote = false;
  active = true;
  autoRestarted = false;
  consecutiveSignalErrors = 0;
  powerMode = 'live';
  appliedEncodingLayer = 'noop';
  lowEncodingApplied = false;
  previewPlayError = '';
  resetDiagnostics('idle');
  setState('starting', '카메라 준비 중', '후면 카메라 권한을 확인하고 있어요.');
  try {
    await acquireWakeLock();
    stream = await acquireRearCamera();
    if (!active) { stopLocalStream({ intentional: true }); return; }
    preview.srcObject = stream;
    preview.muted = true;
    preview.playsInline = true;
    await preview.play().catch(err => { previewPlayError = err?.name || 'PlayRejected'; });
    const videoTrack = stream.getVideoTracks()[0];
    bindLocalTrackHandlers(videoTrack);
    updateMetrics();

    if (!senderSessionToken) {
      setState('connecting', '세션 확인 중', '아이패드 부스 세션에 연결하고 있어요.');
      const response = await fetch(`/api/camera/rooms/${roomId}/join`, {
        method: 'POST',
        headers: { 'X-Camera-Token': senderToken }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 410 || response.status === 409) stoppedByRemote = true;
        throw new Error(data.error || '아이패드 연결 세션에 접속하지 못했어요.');
      }
      senderSessionToken = data.senderSessionToken;
      roomExpiresAt = Number(data.expiresAt) || 0;
      iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
      hasStun = !!data.hasStun;
      hasTurn = !!data.hasTurn;
    }

    if (!active) return;
    scheduleRoomExpiryTimer();
    if (!active) return;
    diag.signalingStage = 'joined';
    setState('connecting', '아이패드 연결 중', '아이패드로 영상을 연결하고 있어요. 잠시만 기다려 주세요.');
    await setupPeerConnection({ timeoutMs: CONNECT_TIMEOUT_MS });
    pollLoop();
  } catch (error) {
    const expired = stoppedByRemote;
    teardown({ notifyBye: false });
    setState(
      expired ? 'expired' : 'error',
      expired ? '연결 불가' : '연결 오류',
      expired ? '이 QR 코드로는 연결할 수 없어요.' : '카메라 송출을 시작하지 못했어요.',
      { error: error.message }
    );
  }
}

startBtn.addEventListener('click', startStreaming);
retryBtn.addEventListener('click', startStreaming);
resumeBtn?.addEventListener('click', () => {
  manualResumeFromUserGesture().catch(() => {});
});
previewPlayBtn?.addEventListener('click', async () => {
  previewPlayError = '';
  try {
    await preview.play();
  } catch (err) {
    previewPlayError = err?.name || 'PlayRejected';
  }
  syncStandbyOverlay();
});
stopBtn.addEventListener('click', () => {
  teardown({ notifyBye: true });
  setState('stopped', '송출 중지됨', '카메라 송출을 멈췄어요. 같은 세션에서 다시 시작할 수 있어요.');
});

document.addEventListener('visibilitychange', () => {
  if (!active) return;
  if (document.hidden) {
    queueSignal('status', { state: 'backgrounded' });
    flushSignals();
  } else {
    if (isRoomExpired()) {
      handleSessionGone({ code: 'EXPIRED' });
      return;
    }
    scheduleRoomExpiryTimer();
    acquireWakeLock();
    if (powerMode === 'suspended' || powerMode === 'resume-required') {
      queueSignal('status', { state: powerMode === 'suspended' ? 'suspended' : 'resume-required' });
      return;
    }
    const live = Boolean(getLiveVideoTrack());
    if (live) {
      if (powerMode === 'live') {
        preview.play().catch(err => { previewPlayError = err?.name || 'PlayRejected'; syncStandbyOverlay(); });
      }
      queueSignal('status', { state: powerMode === 'standbyLow' ? 'standbyLow' : 'streaming' });
    } else {
      teardown({ notifyBye: true });
      setState('stopped', '카메라 중지됨', '화면 전환 또는 잠금으로 카메라가 멈췄어요.', { error: '아래 ‘다시 연결 시도’ 버튼을 눌러 주세요.' });
    }
  }
});

window.addEventListener('pagehide', () => {
  if (active) teardown({ notifyBye: true, keepalive: true });
});

if (!parseFragment()) {
  setState('invalid', 'QR 필요', '유효한 카메라 연결 정보가 없어요.', {
    error: '아이패드 운영 설정 → 아이폰 카메라 탭에서 연결 QR을 만들어 스캔해 주세요.'
  });
} else {
  setState('idle', '대기 중', '아이패드 연결 준비가 됐어요. 아래 버튼을 눌러 후면 카메라를 시작해 주세요.');
}
