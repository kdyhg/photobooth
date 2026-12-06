const FAST_POLL_MS = 650;
const WAIT_POLL_MS = 1500;
const STEADY_POLL_MS = 5000;
const GATHER_WAIT_MS = 650;
const CONNECT_TIMEOUT_MS = 16000;
const RECONNECT_TIMEOUT_MS = 10000;
const STANDBY_GRACE_MS = 4500;
const CAPTURE_STALL_MS = 2600;
const MUTE_GRACE_MS = 2200;
const RESUME_GRACE_MS = 10000;
const DC_PING_INTERVAL_MS = 4000;
const DC_HEARTBEAT_TIMEOUT_MS = 13000;
const MAX_SIGNAL_ERRORS = 4;
const MAX_BACKOFF_MS = 8000;
const MAX_TIMEOUT_MS = 2147483647;

export const REMOTE_POWER_PROFILES = Object.freeze({
  live: Object.freeze({
    maxFramerate: 30,
    maxBitrate: 4500000,
    scaleResolutionDownBy: 1,
    previewMode: 'live'
  }),
  standbyLow: Object.freeze({
    maxFramerate: 4,
    maxBitrate: 450000,
    scaleResolutionDownBy: 2,
    previewMode: 'paused-dim'
  }),
  suspended: Object.freeze({
    previewMode: 'sensor-off'
  })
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

function powerFailureMessage(code, fallback) {
  const map = {
    NOT_ALLOWED: '아이폰 카메라 권한이 필요하거나 자동 재시작이 제한되었어요. 아이폰 화면에서 ‘후면 카메라 다시 켜기’를 눌러 주세요.',
    GET_USER_MEDIA_FAILED: '아이폰 후면 카메라를 자동으로 다시 켜지 못했어요. 아이폰 화면에서 ‘후면 카메라 다시 켜기’를 눌러 주세요.',
    REPLACE_TRACK_FAILED: '아이폰 카메라 영상을 다시 연결하지 못했어요. 아이폰에서 ‘후면 카메라 다시 켜기’를 누르거나 다시 연결해 주세요.',
    PARAMS_REJECTED: '아이폰 고화질 송출 복구에 실패했어요. 낮은 화질로 촬영하지 않고 중단했어요. 다시 연결해 주세요.',
    EXPIRED: '아이폰 연결 세션 유효 시간(4시간)이 지났어요. 운영 설정에서 새 QR을 만들어 주세요.',
    LIVE_GATE_TIMEOUT: '아이폰 고화질 영상이 시간 내에 준비되지 않았어요. 아이폰 화면을 확인한 뒤 다시 시도해 주세요.'
  };
  return map[code] || fallback || '아이폰 카메라 고화질 준비에 실패했어요. 아이폰 화면을 확인해 주세요.';
}

export function createRemoteCamera({ onStateChange = () => {}, onStreamInterrupt = () => {} } = {}) {
  let state = {
    status: 'idle',
    roomId: '',
    senderUrl: '',
    qr: '',
    joinExpiresAt: 0,
    expiresAt: 0,
    hasStun: false,
    hasTurn: false,
    senderJoined: false,
    signalingStage: 'idle',
    iceState: 'new',
    connectionState: 'new',
    mediaState: 'none',
    localCandidateTypes: [],
    remoteCandidateTypes: [],
    controlChannelOpen: false,
    // Power control telemetry (explicitly separated from captureActive watchdog).
    powerSupported: false,
    powerProtocolVersion: 0,
    senderCapabilities: null,
    desiredPowerMode: 'live',
    appliedPowerMode: 'live',
    powerTransition: 'idle', // 'idle' | 'applying' | 'resuming' | 'error'
    powerAppliedLayer: 'noop',
    powerError: '',
    powerErrorCode: '',
    liveGateDebug: null,
    liveVerified: false,
    // Source-reported metadata from sender signaling/ACK (never labeled as received video).
    sourceWidth: 0,
    sourceHeight: 0,
    sourceFps: 0,
    // Baseline live dimensions observed on actual inbound video before any low-power scaling.
    initialLiveWidth: 0,
    initialLiveHeight: 0,
    initialLiveFps: 0,
    // Actual received video dimensions/telemetry from WebRTC inbound-rtp or decoded <video>.
    receivedWidth: 0,
    receivedHeight: 0,
    receivedFps: 0,
    framesReceived: 0,
    error: '',
    hint: ''
  };

  let hostToken = '';
  let iceServers = [];
  let pc = null;
  let controlChannel = null;
  let dcHandshaked = false;
  let remoteStream = null;
  let remoteTrack = null;
  let pollTimer = null;
  let pollController = null;
  let flushTimer = null;
  let connectTimer = null;
  let graceTimer = null;
  let statsTimer = null;
  let dcPingTimer = null;
  let roomExpiryTimer = null;
  let healthVideo = null;
  let videoFrameHandle = 0;
  let after = 0;
  let msgCounter = 0;
  let currentGen = 0;
  let peerEpoch = 0;
  let pendingOut = [];
  let flushing = false;
  let pendingRemoteIce = [];
  let captureActive = false;
  let captureStartedAt = 0;
  let lastFrameAt = 0;
  let hasSeenFrame = false;
  let lastStatsFrames = -1;
  let lastStatsBytes = -1;
  let latestInboundWidth = 0;
  let latestInboundHeight = 0;
  let latestInboundFps = 0;
  let latestInboundFrames = 0;
  let rvfcCount = 0;
  let rvfcTimestamps = [];
  let mutedSince = 0;
  let consecutiveSignalErrors = 0;
  let localTypes = new Set();
  let remoteTypes = new Set();
  let reconnectWaiters = [];

  // Power protocol sequence & gate bookkeeping.
  let powerSeq = 0;
  let lastSentPowerSeq = 0;
  let lastSentPowerMode = 'live';
  let lastDesiredTeamRun = 0;
  let lastDesiredReason = 'init';
  let lastAckedSeq = 0;
  let lastAckedEpoch = 0;
  let liveAckedSeq = 0;
  let liveAckedEpoch = 0;
  let liveAckedAt = 0;
  let liveAckedRvfc = 0;
  let liveAckedFrames = 0;
  let liveVerifiedEpoch = 0;
  let liveVerifiedSeq = 0;
  let lastDcPongAt = 0;
  let resumeStartedAt = 0;
  let renegotiating = false;
  let powerAckWaiters = [];
  let liveGateAbortControllers = new Set();

  function isRoomExpired(nowMs = Date.now()) {
    return Number(state.expiresAt) > 0 && nowMs >= Number(state.expiresAt);
  }

  function clearRoomExpiryTimer() {
    clearTimeout(roomExpiryTimer);
    roomExpiryTimer = null;
  }

  function expireRoomLocally() {
    clearRoomExpiryTimer();
    if (!state.roomId && state.status === 'expired') return;
    let sentDcBye = false;
    if (controlChannel?.readyState === 'open') {
      try {
        controlChannel.send(JSON.stringify({ type: 'bye', payload: { reason: 'expired' } }));
        sentDcBye = true;
      } catch { /* Ignore. */ }
    }
    handleRoomExpired({ code: 'EXPIRED', deferCloseMs: sentDcBye ? 80 : 0 });
  }

  function scheduleRoomExpiryTimer() {
    clearRoomExpiryTimer();
    const exp = Number(state.expiresAt) || 0;
    if (!exp || !state.roomId || ['idle', 'expired'].includes(state.status)) return;
    const remaining = exp - Date.now();
    if (remaining <= 0) {
      expireRoomLocally();
      return;
    }
    const wait = Math.min(remaining + 100, MAX_TIMEOUT_MS);
    roomExpiryTimer = setTimeout(() => {
      roomExpiryTimer = null;
      if (!state.roomId || ['idle', 'expired'].includes(state.status)) return;
      if (isRoomExpired()) expireRoomLocally();
      else scheduleRoomExpiryTimer();
    }, wait);
  }

  function snapshotCandidateTypes() {
    return {
      localCandidateTypes: [...localTypes],
      remoteCandidateTypes: [...remoteTypes]
    };
  }

  function cancelAllLiveGates(reason = 'cancelled') {
    for (const ctrl of [...liveGateAbortControllers]) {
      ctrl.cancel(reason);
    }
    liveGateAbortControllers.clear();
  }

  function rejectPowerWaiters(error) {
    for (const waiter of powerAckWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function emit(patch) {
    state = { ...state, ...patch };
    onStateChange({ ...state });
    if (state.status === 'connected') {
      for (const waiter of reconnectWaiters.splice(0)) waiter.resolve();
    } else if (['idle', 'disconnected', 'expired'].includes(state.status)) {
      const reason = new Error(state.error || '아이폰 카메라 연결이 끊겼어요.');
      for (const waiter of reconnectWaiters.splice(0)) waiter.reject(reason);
      rejectPowerWaiters(reason);
      cancelAllLiveGates(state.status);
    }
  }

  function nextClientId() {
    return `h-${Date.now().toString(36)}-${++msgCounter}`;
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
    if (!isControlChannelReady()) return false;
    try {
      controlChannel.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function stopDcHeartbeat() {
    clearInterval(dcPingTimer);
    dcPingTimer = null;
  }

  function startDcHeartbeat() {
    stopDcHeartbeat();
    if (!isControlChannelReady()) return;
    lastDcPongAt = performance.now();
    dcPingTimer = setInterval(() => {
      if (!isControlChannelReady()) {
        stopDcHeartbeat();
        return;
      }
      sendRawControl({ type: 'ping', at: Date.now(), epoch: peerEpoch });
    }, DC_PING_INTERVAL_MS);
  }

  function pausePollingOnly() {
    clearTimeout(pollTimer); pollTimer = null;
    pollController?.abort(); pollController = null;
  }

  function maybePausePolling() {
    if (state.status === 'connected' && isControlChannelReady() && !renegotiating) {
      pausePollingOnly();
    }
  }

  function ensurePolling() {
    if (!state.roomId || !hostToken) return;
    if (state.status === 'connected' && isControlChannelReady() && !renegotiating) return;
    if (!pollTimer && !pollController) pollLoop();
  }

  function queueSignal(type, payload, gen = undefined) {
    if (!state.roomId || !hostToken) return;
    if ((type === 'restart' || type === 'bye') && sendControl(type, payload)) {
      return;
    }
    pendingOut.push({ type, payload, clientId: nextClientId(), ...(gen !== undefined ? { gen } : {}) });
    if (type === 'answer' || type === 'restart' || type === 'bye') {
      clearTimeout(flushTimer); flushTimer = null;
      flushSignals();
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => { flushTimer = null; flushSignals(); }, 140);
    }
  }

  function isIntentionalSuspended(now = performance.now()) {
    if (captureActive) return false;
    if (state.status !== 'connected' || !state.powerSupported) return false;
    if (state.desiredPowerMode !== 'suspended') return false;
    if (state.appliedPowerMode !== 'suspended' && state.powerTransition !== 'applying') return false;
    if (!isControlChannelReady() || isRoomExpired()) return false;
    if (lastDcPongAt > 0 && now - lastDcPongAt > DC_HEARTBEAT_TIMEOUT_MS) return false;
    return true;
  }

  function isIntentionalResuming(now = performance.now()) {
    if (captureActive) return false;
    if (state.status !== 'connected' || !state.powerSupported) return false;
    if (state.powerTransition !== 'resuming') return false;
    if (!resumeStartedAt || now - resumeStartedAt > RESUME_GRACE_MS) return false;
    if (!isControlChannelReady() || isRoomExpired()) return false;
    return true;
  }

  function diagnoseFailure() {
    if (state.signalingStage === 'error') {
      return {
        error: '신호 서버와 통신하지 못했어요. 인터넷 연결이나 운영 PIN 로그인 상태를 확인해 주세요.',
        hint: ''
      };
    }
    if (state.signalingStage === 'sender-joined' || state.signalingStage === 'room-created') {
      return {
        error: '아이폰은 접속했지만 연결 제안(Offer)을 받지 못했어요.',
        hint: '아이폰에서 ‘다시 연결 시도’를 누르거나 새 QR로 다시 연결해 주세요.'
      };
    }
    if (['connected', 'completed'].includes(state.iceState) && state.connectionState !== 'connected') {
      return {
        error: '네트워크 경로는 연결되었지만 보안(DTLS) 또는 첫 영상 프레임을 받지 못했어요.',
        hint: '‘다시 연결’을 누르거나 아이폰 화면이 켜져 있는지 확인해 주세요.'
      };
    }
    if (state.hasTurn) {
      return {
        error: '신호는 교환되었지만 아이폰과의 영상(ICE/TURN) 연결에 실패했어요.',
        hint: '네트워크 방화벽 또는 서버의 TURN 설정을 확인한 뒤 다시 연결해 주세요.'
      };
    }
    const hasReflexiveOrRelay = [...localTypes, ...remoteTypes].some(t => t === 'srflx' || t === 'relay');
    return {
      error: '신호는 교환되었지만 기기 간 직접 영상(ICE) 연결이 시간 내에 완료되지 않았어요.',
      hint: !hasReflexiveOrRelay && !state.hasStun
        ? 'STUN/TURN이 비어 있어 로컬 후보로만 시도했어요. 핫스팟/Wi-Fi 환경에 따라 STUN 또는 TURN 설정이 필요해요.'
        : '현재 TURN 중계가 미설정 상태예요. 핫스팟이나 학교 Wi-Fi에서 기기 간 직접 통신(AP 격리/NAT)이 차단된 경우 TURN 서버(WEBRTC_ICE_SERVERS)가 필요해요.'
    };
  }

  async function flushSignals() {
    if (flushing || !pendingOut.length || !state.roomId || !hostToken) return;
    flushing = true;
    let lastResponse = null;
    try {
      while (pendingOut.length && state.roomId && hostToken) {
        const batch = pendingOut.slice(0, 20);
        const response = await fetch(`/api/camera/rooms/${state.roomId}/signals`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Camera-Role': 'host',
            'X-Camera-Token': hostToken
          },
          body: JSON.stringify({ messages: batch })
        });
        lastResponse = response;
        if (response.status === 410) {
          const body = await response.json().catch(() => ({}));
          handleRoomExpired(body);
          return;
        }
        if (response.status === 401 || response.status === 403) {
          failStream('부스 연결 인증이 만료되었어요. ‘기기 연결’ 탭에서 운영 PIN을 다시 확인한 뒤 새 QR을 만들어 주세요.', { status: 'expired' });
          return;
        }
        if (response.status === 503) {
          const body = await response.json().catch(() => ({}));
          if (TERMINAL_ERROR_CODES.has(body?.code)) {
            emit({ signalingStage: 'error' });
            failStream(formatErrorWithCode(body, '신호 저장소 설정을 확인해 주세요.'), { status: 'expired' });
            return;
          }
        }
        if (!response.ok) throw new Error(`Signal HTTP ${response.status}`);
        consecutiveSignalErrors = 0;
        pendingOut.splice(0, batch.length);
      }
    } catch {
      consecutiveSignalErrors += 1;
      if (consecutiveSignalErrors >= MAX_SIGNAL_ERRORS) {
        emit({ signalingStage: 'error' });
        failStream('신호 서버 전송이 반복 실패했어요. 인터넷 연결을 확인한 뒤 다시 연결해 주세요.');
        return;
      }
      if (state.roomId && hostToken && pendingOut.length) {
        clearTimeout(flushTimer);
        flushTimer = setTimeout(() => { flushTimer = null; flushSignals(); }, retryDelayMs(lastResponse, consecutiveSignalErrors));
      }
    } finally {
      flushing = false;
    }
  }

  function stopVideoFrameWatch() {
    if (healthVideo && videoFrameHandle && typeof healthVideo.cancelVideoFrameCallback === 'function') {
      healthVideo.cancelVideoFrameCallback(videoFrameHandle);
    }
    videoFrameHandle = 0;
  }

  function recordVideoFrameArrival(width = 0, height = 0) {
    const now = performance.now();
    lastFrameAt = now;
    hasSeenFrame = true;
    rvfcCount += 1;
    rvfcTimestamps.push(now);
    if (rvfcTimestamps.length > 8) rvfcTimestamps.shift();
    const patch = {};
    if (state.mediaState !== 'frames-flowing' && !isIntentionalSuspended(now)) patch.mediaState = 'frames-flowing';
    if (width && height && (width !== state.receivedWidth || height !== state.receivedHeight)) {
      patch.receivedWidth = width;
      patch.receivedHeight = height;
    }
    if (width && height && state.appliedPowerMode === 'live' && state.desiredPowerMode === 'live' && (!state.initialLiveWidth || (width * height > state.initialLiveWidth * state.initialLiveHeight))) {
      patch.initialLiveWidth = width;
      patch.initialLiveHeight = height;
    }
    if (Object.keys(patch).length) emit(patch);
  }

  function scheduleVideoFrameWatch() {
    if (!healthVideo || typeof healthVideo.requestVideoFrameCallback !== 'function') return;
    stopVideoFrameWatch();
    const tick = () => {
      videoFrameHandle = 0;
      if (!healthVideo || healthVideo.srcObject !== remoteStream) return;
      recordVideoFrameArrival(healthVideo.videoWidth || 0, healthVideo.videoHeight || 0);
      videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
    };
    videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
  }

  function stopHealthTimers() {
    clearTimeout(connectTimer); connectTimer = null;
    clearTimeout(graceTimer); graceTimer = null;
    clearInterval(statsTimer); statsTimer = null;
    stopDcHeartbeat();
    stopVideoFrameWatch();
  }

  function stopPolling() {
    clearTimeout(pollTimer); pollTimer = null;
    clearTimeout(flushTimer); flushTimer = null;
    pollController?.abort(); pollController = null;
    pendingOut = [];
  }

  function resetPowerTrackingForPeer() {
    powerSeq = 0;
    lastSentPowerSeq = 0;
    lastSentPowerMode = state.desiredPowerMode || 'live';
    lastAckedSeq = 0;
    lastAckedEpoch = 0;
    liveAckedSeq = 0;
    liveAckedEpoch = 0;
    liveAckedAt = 0;
    liveAckedRvfc = 0;
    liveAckedFrames = 0;
    liveVerifiedEpoch = 0;
    liveVerifiedSeq = 0;
    lastDcPongAt = 0;
    resumeStartedAt = 0;
    renegotiating = false;
    rvfcCount = 0;
    rvfcTimestamps = [];
    latestInboundWidth = 0;
    latestInboundHeight = 0;
    latestInboundFps = 0;
    latestInboundFrames = 0;
  }

  function disposePeer({ clearStream = true, deferCloseMs = 0 } = {}) {
    stopHealthTimers();
    cancelAllLiveGates('peer-disposed');
    rejectPowerWaiters(new Error('아이폰 연결이 재설정되었어요.'));
    pendingRemoteIce = [];
    dcHandshaked = false;
    resetPowerTrackingForPeer();
    if (controlChannel) {
      controlChannel.onopen = null;
      controlChannel.onmessage = null;
      controlChannel.onclose = null;
      controlChannel.onerror = null;
      if (!deferCloseMs) {
        try { controlChannel.close(); } catch { /* Ignore. */ }
      }
      controlChannel = null;
    }
    if (remoteTrack) {
      remoteTrack.onended = null;
      remoteTrack.onmute = null;
      remoteTrack.onunmute = null;
      if (clearStream) {
        try { remoteTrack.stop(); } catch { /* Ignore. */ }
      }
      remoteTrack = null;
    }
    if (remoteStream && clearStream) {
      remoteStream.getTracks().forEach(track => { try { track.stop(); } catch { /* Ignore. */ } });
      remoteStream = null;
    }
    if (pc) {
      const closingPeer = pc;
      closingPeer.ondatachannel = null;
      closingPeer.ontrack = null;
      closingPeer.onicecandidate = null;
      closingPeer.oniceconnectionstatechange = null;
      closingPeer.onconnectionstatechange = null;
      closingPeer.onicegatheringstatechange = null;
      pc = null;
      if (deferCloseMs > 0) {
        setTimeout(() => { try { closingPeer.close(); } catch { /* Ignore. */ } }, deferCloseMs);
      } else {
        try { closingPeer.close(); } catch { /* Ignore. */ }
      }
    }
    lastFrameAt = 0;
    hasSeenFrame = false;
    lastStatsFrames = -1;
    lastStatsBytes = -1;
    mutedSince = 0;
  }

  function failStream(message, { status = 'disconnected', hint = '', stopPoll = false, deferCloseMs = 0 } = {}) {
    const wasActive = ['connected', 'connecting', 'reconnecting'].includes(state.status);
    disposePeer({ clearStream: true, deferCloseMs });
    if (status === 'expired') {
      clearRoomExpiryTimer();
      stopPolling();
      hostToken = '';
      localTypes = new Set();
      remoteTypes = new Set();
      emit({
        status: 'expired',
        roomId: '',
        senderUrl: '',
        qr: '',
        joinExpiresAt: 0,
        expiresAt: 0,
        senderJoined: false,
        signalingStage: 'idle',
        iceState: 'closed',
        connectionState: 'closed',
        mediaState: 'none',
        localCandidateTypes: [],
        remoteCandidateTypes: [],
        controlChannelOpen: false,
        powerSupported: false,
        powerProtocolVersion: 0,
        senderCapabilities: null,
        desiredPowerMode: 'live',
        appliedPowerMode: 'live',
        powerTransition: 'idle',
        powerAppliedLayer: 'noop',
        powerError: '',
        powerErrorCode: '',
        liveVerified: false,
        sourceWidth: 0,
        sourceHeight: 0,
        sourceFps: 0,
        initialLiveWidth: 0,
        initialLiveHeight: 0,
        initialLiveFps: 0,
        receivedWidth: 0,
        receivedHeight: 0,
        receivedFps: 0,
        framesReceived: 0,
        error: message,
        hint
      });
    } else {
      if (stopPoll) pausePollingOnly();
      emit({
        status,
        mediaState: 'none',
        controlChannelOpen: false,
        powerTransition: 'idle',
        liveVerified: false,
        receivedWidth: 0,
        receivedHeight: 0,
        receivedFps: 0,
        framesReceived: 0,
        error: message,
        hint,
        ...snapshotCandidateTypes()
      });
      if (!stopPoll && state.roomId && hostToken && consecutiveSignalErrors < MAX_SIGNAL_ERRORS && !isRoomExpired()) {
        ensurePolling();
      }
    }
    if (wasActive || captureActive) onStreamInterrupt(new Error(message));
  }

  function handleRoomExpired(body = {}) {
    const closed = body.code === 'CLOSED';
    failStream(
      closed ? '아이폰 카메라 연결이 종료되었어요.' : '아이폰 연결 세션 유효 시간이 지났어요. 새 QR을 만들어 다시 연결해 주세요.',
      { status: 'expired', deferCloseMs: body.deferCloseMs || 0 }
    );
  }

  function scheduleConnectTimeout(timeoutMs = CONNECT_TIMEOUT_MS) {
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (!['connecting', 'reconnecting'].includes(state.status)) return;
      const diagnosis = diagnoseFailure();
      failStream(diagnosis.error, { status: 'disconnected', hint: diagnosis.hint });
    }, timeoutMs);
  }

  function isPeerReadyForMedia() {
    if (!pc || !remoteStream?.active || !remoteTrack || remoteTrack.readyState !== 'live') return false;
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    const iceReady = ice === 'connected' || ice === 'completed';
    const dtlsReady = conn === 'connected' || (conn === undefined && iceReady);
    return dtlsReady || (iceReady && !remoteTrack.muted);
  }

  async function sampleInboundStats(now = performance.now()) {
    if (!pc) return null;
    try {
      const stats = await pc.getStats();
      let inbound = null;
      stats.forEach(report => {
        if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) inbound = report;
      });
      if (!inbound) return null;
      const decoded = Number(inbound.framesDecoded ?? 0);
      const received = Number(inbound.framesReceived ?? decoded);
      const bytes = Number(inbound.bytesReceived ?? 0);
      const frameCount = Math.max(decoded, received);
      const width = Number(inbound.frameWidth) || 0;
      const height = Number(inbound.frameHeight) || 0;
      const fps = Math.round(Number(inbound.framesPerSecond) || 0);
      const progressed = (frameCount > lastStatsFrames && frameCount > 0) || (!healthVideo && bytes > lastStatsBytes && bytes > 0);
      if (progressed) {
        lastStatsFrames = Math.max(lastStatsFrames, frameCount);
        lastStatsBytes = Math.max(lastStatsBytes, bytes);
        lastFrameAt = now;
        hasSeenFrame = true;
      }
      latestInboundFrames = frameCount;
      if (width && height) {
        latestInboundWidth = width;
        latestInboundHeight = height;
      }
      latestInboundFps = fps;

      const patch = {};
      if (!isIntentionalSuspended(now) && (received > 0 || bytes > 0)) {
        if (state.mediaState !== 'frames-flowing') patch.mediaState = 'frames-flowing';
        if (received !== state.framesReceived) patch.framesReceived = received;
        if (width && height && (width !== state.receivedWidth || height !== state.receivedHeight)) {
          patch.receivedWidth = width;
          patch.receivedHeight = height;
        }
        if (fps !== state.receivedFps) patch.receivedFps = fps;
        if (
          width && height &&
          state.appliedPowerMode === 'live' &&
          state.desiredPowerMode === 'live' &&
          (!state.initialLiveWidth || width * height > state.initialLiveWidth * state.initialLiveHeight)
        ) {
          patch.initialLiveWidth = width;
          patch.initialLiveHeight = height;
        }
        if (fps > 0 && state.appliedPowerMode === 'live' && state.desiredPowerMode === 'live' && fps > state.initialLiveFps) {
          patch.initialLiveFps = fps;
        }
      }
      if (Object.keys(patch).length) emit(patch);
      return { decoded, received, frameCount, bytes, width, height, fps, progressed };
    } catch {
      return null;
    }
  }

  function startStatsMonitor() {
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      if (!pc || !['connecting', 'connected', 'reconnecting'].includes(state.status)) return;
      if (isRoomExpired()) {
        expireRoomLocally();
        return;
      }
      const now = performance.now();

      if (state.status === 'connected') {
        if (!remoteTrack || remoteTrack.readyState !== 'live' || !remoteStream?.active) {
          failStream('아이폰 카메라 영상이 종료되었어요. 아이폰 화면을 확인한 뒤 다시 연결해 주세요.');
          return;
        }
        // In intentional suspended mode, verify DataChannel heartbeat stays alive so dead peers are still caught.
        if (state.powerSupported && state.desiredPowerMode === 'suspended' && !captureActive) {
          if (!isControlChannelReady() || (lastDcPongAt > 0 && now - lastDcPongAt > DC_HEARTBEAT_TIMEOUT_MS)) {
            enterReconnecting('아이폰 절전 대기 응답이 끊겼어요. 아이폰 화면을 확인해 주세요.');
            return;
          }
        }
        if (state.powerTransition === 'resuming' && resumeStartedAt > 0 && now - resumeStartedAt > RESUME_GRACE_MS) {
          emit({
            powerTransition: 'error',
            powerErrorCode: 'RESUME_TIMEOUT',
            powerError: '아이폰 카메라 자동 재시작 시간이 초과되었어요. 아이폰 화면을 확인해 주세요.',
            liveVerified: false
          });
        }
        if (remoteTrack.muted) {
          if (isIntentionalSuspended(now)) {
            mutedSince = 0;
            if (state.mediaState !== 'suspended') emit({ mediaState: 'suspended', receivedFps: 0 });
          } else if (isIntentionalResuming(now)) {
            mutedSince = 0;
            if (state.mediaState !== 'resuming') emit({ mediaState: 'resuming' });
          } else {
            if (!mutedSince) mutedSince = now;
            if (now - mutedSince >= (captureActive ? MUTE_GRACE_MS : STANDBY_GRACE_MS)) {
              failStream('아이폰 카메라 입력이 일시 정지되었어요. 아이폰 화면을 켜 두고 다시 연결해 주세요.');
              return;
            }
          }
        } else {
          mutedSince = 0;
        }
      }

      const inbound = await sampleInboundStats(now);
      if (inbound && ['connecting', 'reconnecting'].includes(state.status) && isPeerReadyForMedia()) {
        markConnected();
      }

      if (captureActive && state.status === 'connected' && hasSeenFrame) {
        const effectiveLast = Math.max(lastFrameAt, captureStartedAt);
        if (now - effectiveLast > CAPTURE_STALL_MS) {
          failStream('아이폰 카메라 화면이 멈춰 촬영을 중단했어요. 아이폰 연결을 확인한 뒤 다시 시도해 주세요.');
        }
      }
    }, captureActive ? 500 : 1000);
  }

  function enterReconnecting(reason) {
    if (state.status !== 'connected') return;
    emit({ status: 'reconnecting', liveVerified: false, error: reason, hint: '' });
    ensurePolling();
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (state.status === 'reconnecting') {
        failStream('아이폰 카메라 연결이 끊겼어요. 아이폰 화면과 Wi-Fi 상태를 확인한 뒤 다시 연결해 주세요.');
      }
    }, captureActive ? CAPTURE_STALL_MS : STANDBY_GRACE_MS);
  }

  function markConnected() {
    clearTimeout(connectTimer); connectTimer = null;
    clearTimeout(graceTimer); graceTimer = null;
    if (!remoteStream?.active || !remoteTrack || remoteTrack.readyState !== 'live') return;
    if (isRoomExpired()) {
      expireRoomLocally();
      return;
    }
    emit({
      status: 'connected',
      iceState: pc?.iceConnectionState || 'connected',
      connectionState: pc?.connectionState || 'connected',
      mediaState: isIntentionalSuspended() ? 'suspended' : (hasSeenFrame ? 'frames-flowing' : 'track-received'),
      controlChannelOpen: isControlChannelReady(),
      error: '',
      hint: '',
      ...snapshotCandidateTypes()
    });
    scheduleRoomExpiryTimer();
    if (healthVideo && healthVideo.srcObject === remoteStream) scheduleVideoFrameWatch();
    startStatsMonitor();
    maybePausePolling();
  }

  function buildPowerCommandPayload(mode, { reason = 'state-sync', teamRun = 0, forceSeq = false } = {}) {
    const normalized = mode === 'suspended' ? 'suspended' : mode === 'standbyLow' ? 'standbyLow' : 'live';
    const seq = forceSeq || normalized !== lastSentPowerMode || lastSentPowerSeq === 0 ? ++powerSeq : lastSentPowerSeq;
    lastSentPowerSeq = seq;
    lastSentPowerMode = normalized;
    lastDesiredReason = reason;
    lastDesiredTeamRun = teamRun;
    return {
      type: 'power-set',
      epoch: peerEpoch,
      gen: currentGen,
      seq,
      teamRun,
      mode: normalized,
      profile: { ...REMOTE_POWER_PROFILES[normalized] },
      reason
    };
  }

  function handlePowerAck(msg) {
    if (!msg || typeof msg !== 'object') return;
    const msgEpoch = msg.epoch !== undefined ? Number(msg.epoch) : peerEpoch;
    if (msgEpoch !== peerEpoch) return;
    const seq = Number(msg.seq) || 0;
    if (!msg.manualResume && seq < lastAckedSeq) return;
    const now = performance.now();
    lastDcPongAt = now;
    lastAckedSeq = Math.max(lastAckedSeq, seq);
    lastAckedEpoch = msgEpoch;

    const actual = msg.actualSettings || {};
    const patch = {
      powerAppliedLayer: typeof msg.appliedLayer === 'string' ? msg.appliedLayer : state.powerAppliedLayer
    };
    if (actual.width > 0 || actual.height > 0 || actual.fps > 0) {
      patch.sourceWidth = actual.width || state.sourceWidth;
      patch.sourceHeight = actual.height || state.sourceHeight;
      patch.sourceFps = actual.fps || state.sourceFps;
    }

    if (msg.ok) {
      const applied = msg.appliedState === 'suspended' ? 'suspended' : msg.appliedState === 'standbyLow' ? 'standbyLow' : 'live';
      patch.appliedPowerMode = applied;
      patch.powerTransition = 'idle';
      patch.powerError = '';
      patch.powerErrorCode = '';
      if (applied === 'suspended') {
        patch.liveVerified = false;
        patch.mediaState = 'suspended';
        patch.receivedFps = 0;
        resumeStartedAt = 0;
      } else if (applied === 'standbyLow') {
        patch.liveVerified = false;
        resumeStartedAt = 0;
      } else {
        resumeStartedAt = 0;
        liveAckedEpoch = msgEpoch;
        liveAckedSeq = seq;
        liveAckedAt = now;
        liveAckedRvfc = rvfcCount;
        liveAckedFrames = latestInboundFrames;
        if (state.desiredPowerMode !== 'live') {
          patch.liveVerified = false;
        }
      }
    } else {
      resumeStartedAt = 0;
      patch.appliedPowerMode = msg.appliedState === 'suspended' ? 'suspended' : 'failed';
      patch.powerTransition = 'error';
      patch.powerErrorCode = typeof msg.errorCode === 'string' ? msg.errorCode : 'POWER_FAILED';
      patch.powerError = powerFailureMessage(patch.powerErrorCode, msg.error);
      patch.liveVerified = false;
      if (patch.powerErrorCode === 'EXPIRED') {
        expireRoomLocally();
        return;
      }
    }

    emit(patch);

    for (let i = powerAckWaiters.length - 1; i >= 0; i--) {
      const waiter = powerAckWaiters[i];
      if (waiter.epoch !== msgEpoch) continue;
      if (msg.manualResume && msg.ok && waiter.requestedMode === msg.appliedState) {
        powerAckWaiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
        continue;
      }
      if (seq >= waiter.seq) {
        powerAckWaiters.splice(i, 1);
        clearTimeout(waiter.timer);
        if (msg.ok && msg.appliedState === waiter.requestedMode) {
          waiter.resolve(msg);
        } else if (seq === waiter.seq && !msg.ok) {
          const err = new Error(powerFailureMessage(msg.errorCode, msg.error));
          err.code = msg.errorCode || 'POWER_FAILED';
          waiter.reject(err);
        } else {
          const err = new Error('요청한 카메라 절전/화질 상태가 새 명령으로 변경되었어요.');
          err.code = 'SUPERSEDED';
          waiter.reject(err);
        }
      }
    }
  }

  function attachControlChannel(channel) {
    if (!channel) return;
    controlChannel = channel;
    dcHandshaked = false;
    channel.onmessage = event => {
      if (controlChannel !== channel || typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'dc-ready') {
        dcHandshaked = channel.readyState === 'open';
        lastDcPongAt = performance.now();
        const incomingEpoch = Number.isInteger(msg.epoch) && msg.epoch > 0 ? msg.epoch : ++peerEpoch;
        peerEpoch = incomingEpoch;
        const caps = msg.capabilities && typeof msg.capabilities === 'object' ? msg.capabilities : null;
        const proto = Number(msg.protocolVersion) || 0;
        const supported = Boolean(caps && Number(caps.powerControl) >= 1);
        const actual = msg.actualSettings || {};
        const desiredMode = state.desiredPowerMode || 'live';
        const syncPayload = supported ? buildPowerCommandPayload(desiredMode, { reason: 'reconnect-sync', teamRun: lastDesiredTeamRun, forceSeq: true }) : null;
        try {
          channel.send(JSON.stringify({
            type: 'dc-ack',
            gen: msg.gen ?? currentGen,
            epoch: peerEpoch,
            protocolVersion: supported ? 1 : 0,
            expiresAt: Number(state.expiresAt) || 0,
            ...(syncPayload ? { desired: syncPayload } : {})
          }));
        } catch { /* Ignore. */ }
        emit({
          controlChannelOpen: isControlChannelReady(),
          powerSupported: supported,
          powerProtocolVersion: supported ? proto : 0,
          senderCapabilities: caps,
          appliedPowerMode: supported ? (msg.powerState || 'live') : 'live',
          powerTransition: supported && syncPayload ? (msg.powerState === 'suspended' && desiredMode !== 'suspended' ? 'resuming' : 'applying') : 'idle',
          liveVerified: false,
          ...(actual.width > 0 ? { sourceWidth: actual.width } : {}),
          ...(actual.height > 0 ? { sourceHeight: actual.height } : {}),
          ...(actual.fps > 0 ? { sourceFps: actual.fps } : {})
        });
        startDcHeartbeat();
        maybePausePolling();
        return;
      }
      if (msg.type === 'ping') {
        lastDcPongAt = performance.now();
        try { channel.send(JSON.stringify({ type: 'pong', at: msg.at ?? Date.now(), epoch: peerEpoch })); } catch { /* Ignore. */ }
        return;
      }
      if (msg.type === 'pong') {
        lastDcPongAt = performance.now();
        if (msg.hidden === true && state.status === 'connected') {
          enterReconnecting('아이폰이 다른 앱으로 이동하거나 잠겼어요. 아이폰 화면을 다시 열어 주세요.');
        }
        return;
      }
      if (msg.type === 'power-ack') {
        handlePowerAck(msg);
        return;
      }
      if (msg.type === 'renegotiate-start') {
        renegotiating = true;
        ensurePolling();
        return;
      }
      if (msg.type === 'status' || msg.type === 'bye') {
        handleIncomingMessage(msg).catch(() => {});
      }
    };
    channel.onclose = () => {
      if (controlChannel !== channel) return;
      stopDcHeartbeat();
      controlChannel = null;
      dcHandshaked = false;
      emit({ controlChannelOpen: false, liveVerified: false });
      if (state.status === 'connected' && state.desiredPowerMode === 'suspended' && !isRoomExpired()) {
        enterReconnecting('아이폰 제어 연결이 끊겼어요. 복구를 기다리고 있어요.');
      }
      ensurePolling();
    };
    channel.onerror = () => {
      if (controlChannel !== channel) return;
      dcHandshaked = false;
      emit({ controlChannelOpen: false, liveVerified: false });
      ensurePolling();
    };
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

  function createPeerConnection() {
    disposePeer({ clearStream: true });
    if (typeof window.RTCPeerConnection !== 'function') {
      throw new Error('이 브라우저에서는 WebRTC 원격 카메라를 지원하지 않아요.');
    }
    peerEpoch += 1;
    localTypes = new Set();
    remoteTypes = new Set();
    pc = new RTCPeerConnection({ iceServers });
    pc.ondatachannel = event => {
      if (event.channel?.label === 'booth-control') attachControlChannel(event.channel);
    };

    pc.ontrack = event => {
      if (event.track.kind !== 'video') return;
      remoteTrack = event.track;
      remoteStream = event.streams?.[0] || new MediaStream([event.track]);
      if (healthVideo && healthVideo.srcObject !== remoteStream) {
        healthVideo.srcObject = remoteStream;
        healthVideo.play().catch(() => {});
        scheduleVideoFrameWatch();
      }
      emit({ mediaState: remoteTrack.muted ? (isIntentionalSuspended() ? 'suspended' : 'muted') : 'track-received' });
      remoteTrack.onended = () => {
        if (remoteTrack === event.track) {
          failStream('아이폰 카메라 송출이 종료되었어요.');
        }
      };
      remoteTrack.onmute = () => {
        if (remoteTrack === event.track && state.status === 'connected') {
          if (isIntentionalSuspended()) {
            mutedSince = 0;
            emit({ mediaState: 'suspended', receivedFps: 0, liveVerified: false });
            return;
          }
          if (isIntentionalResuming()) {
            mutedSince = 0;
            emit({ mediaState: 'resuming', liveVerified: false });
            return;
          }
          mutedSince = performance.now();
          emit({ mediaState: 'muted', liveVerified: false });
          enterReconnecting('아이폰 카메라 영상이 잠시 멈췄어요. 복구를 기다리고 있어요.');
        }
      };
      remoteTrack.onunmute = () => {
        if (remoteTrack === event.track) {
          mutedSince = 0;
          emit({ mediaState: hasSeenFrame ? 'frames-flowing' : 'track-received' });
          if (['connecting', 'reconnecting'].includes(state.status) && isPeerReadyForMedia()) markConnected();
        }
      };
      if (isPeerReadyForMedia()) markConnected();
    };

    const handleState = () => {
      if (!pc) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState || 'new';
      emit({ iceState: ice, connectionState: conn, ...snapshotCandidateTypes() });
      if (isPeerReadyForMedia()) {
        markConnected();
        return;
      }
      if (ice === 'disconnected' || conn === 'disconnected') {
        enterReconnecting('아이폰 네트워크가 잠시 흔들렸어요. 연결 복구를 기다리고 있어요.');
        return;
      }
      if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
        const diagnosis = diagnoseFailure();
        failStream(diagnosis.error, { status: 'disconnected', hint: diagnosis.hint });
      }
    };
    pc.oniceconnectionstatechange = handleState;
    pc.onconnectionstatechange = handleState;
    return pc;
  }

  async function applyRemoteIce(payload) {
    if (!pc || !pc.remoteDescription) return;
    if (payload === null) {
      try { await pc.addIceCandidate(null); } catch { /* Safari may reject null end-of-candidates; safe to ignore. */ }
      return;
    }
    if (!payload?.candidate) return;
    const kind = classifyCandidate(payload.candidate);
    if (kind) {
      remoteTypes.add(kind);
      emit(snapshotCandidateTypes());
    }
    await pc.addIceCandidate(payload).catch(() => {});
  }

  async function handleIncomingMessage(msg) {
    if (!msg) return;
    if (msg.type === 'bye') {
      if (msg.payload?.reason === 'expired') {
        handleRoomExpired({ code: 'EXPIRED' });
      } else {
        failStream('아이폰에서 카메라 송출을 중지했어요. 아이폰에서 다시 시작하거나 새 QR로 연결해 주세요.');
      }
      return;
    }
    if (msg.type === 'status') {
      const p = msg.payload || {};
      if (p.state === 'backgrounded') {
        enterReconnecting('아이폰이 다른 앱으로 이동하거나 잠겼어요. 아이폰 화면을 다시 열어 주세요.');
        return;
      }
      if (p.state === 'resume-required') {
        emit({
          appliedPowerMode: 'failed',
          powerTransition: 'error',
          powerErrorCode: 'GET_USER_MEDIA_FAILED',
          powerError: powerFailureMessage('GET_USER_MEDIA_FAILED'),
          liveVerified: false
        });
        return;
      }
      if (p.width || p.height || p.fps) {
        // Store sender-reported metadata separately; never claim as received video until RTP arrives.
        emit({
          sourceWidth: p.width || state.sourceWidth,
          sourceHeight: p.height || state.sourceHeight,
          sourceFps: p.fps || state.sourceFps
        });
      }
      return;
    }
    if (msg.type === 'offer') {
      if (isRoomExpired()) {
        expireRoomLocally();
        return;
      }
      if (msg.gen !== undefined && msg.gen < currentGen) return;
      const gen = msg.gen !== undefined ? msg.gen : currentGen + 1;
      currentGen = gen;
      const needNewPeer = !pc || ['failed', 'closed'].includes(pc.iceConnectionState) || ['failed', 'closed'].includes(pc.connectionState);
      if (needNewPeer) createPeerConnection();
      let sdpSent = false;
      const sentCandidates = new Set();

      function attachIceHandler(targetPeer) {
        targetPeer.onicecandidate = event => {
          if (!state.roomId || !hostToken || pc !== targetPeer || currentGen !== gen) return;
          if (event.candidate) {
            const candidateText = event.candidate.candidate || '';
            if (!candidateText) return;
            const kind = classifyCandidate(candidateText);
            if (kind) { localTypes.add(kind); emit(snapshotCandidateTypes()); }
            if (!sdpSent) return;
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
      }

      attachIceHandler(pc);
      recordSdpCandidates(msg.payload?.sdp, remoteTypes);
      const isInPlaceRenegotiation = !needNewPeer && state.status === 'connected' && pc.signalingState === 'stable';
      emit({
        status: isInPlaceRenegotiation ? 'connected' : (state.status === 'connected' ? 'reconnecting' : 'connecting'),
        senderJoined: true,
        signalingStage: 'offer-received',
        error: '',
        hint: '',
        ...snapshotCandidateTypes()
      });

      try {
        await pc.setRemoteDescription(msg.payload);
      } catch {
        // Fresh sender PeerConnection (e.g., after stop/retry) has new DTLS parameters; recreate receiver cleanly.
        const fresh = createPeerConnection();
        attachIceHandler(fresh);
        recordSdpCandidates(msg.payload?.sdp, remoteTypes);
        await fresh.setRemoteDescription(msg.payload);
      }
      const activePeer = pc;
      const matching = pendingRemoteIce.filter(item => item.gen === undefined || item.gen === gen);
      pendingRemoteIce = [];
      for (const item of matching) {
        await applyRemoteIce(item.payload);
      }
      const answer = await activePeer.createAnswer();
      await activePeer.setLocalDescription(answer);
      // Wait briefly so initial host/STUN candidates are bundled inside the answer SDP itself.
      await waitInitialGathering(activePeer, GATHER_WAIT_MS);
      if (!state.roomId || !hostToken || pc !== activePeer || currentGen !== gen) return;
      const localDesc = activePeer.localDescription || answer;
      recordSdpCandidates(localDesc.sdp, localTypes);
      for (const line of (localDesc.sdp || '').split(/\r?\n/)) {
        if (line.startsWith('a=candidate:')) sentCandidates.add(line.slice(2));
      }
      sdpSent = true;
      emit({
        signalingStage: 'answer-sent',
        iceState: activePeer.iceConnectionState,
        connectionState: activePeer.connectionState || 'new',
        ...snapshotCandidateTypes()
      });
      queueSignal('answer', { type: localDesc.type, sdp: localDesc.sdp }, gen);
      if (activePeer.iceGatheringState === 'complete') queueSignal('ice', null, gen);
      renegotiating = false;
      startStatsMonitor();
      if (isInPlaceRenegotiation) {
        maybePausePolling();
      } else {
        scheduleConnectTimeout(state.status === 'reconnecting' ? RECONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
      }
      return;
    }
    if (msg.type === 'ice') {
      if (msg.gen !== undefined && currentGen > 0 && msg.gen !== currentGen) return;
      if (pc?.remoteDescription) {
        await applyRemoteIce(msg.payload);
      } else {
        pendingRemoteIce.push({ gen: msg.gen, payload: msg.payload });
      }
    }
  }

  async function pollLoop() {
    if (!state.roomId || !hostToken) return;
    if (isRoomExpired()) {
      expireRoomLocally();
      return;
    }
    if (state.status === 'connected' && isControlChannelReady() && !renegotiating) return;
    pollController = new AbortController();
    let lastResponse = null;
    try {
      const response = await fetch(`/api/camera/rooms/${state.roomId}/signals?after=${after}`, {
        cache: 'no-store',
        signal: pollController.signal,
        headers: {
          'X-Camera-Role': 'host',
          'X-Camera-Token': hostToken
        }
      });
      lastResponse = response;
      if (response.status === 410) {
        const body = await response.json().catch(() => ({}));
        handleRoomExpired(body);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        failStream('부스 연결 인증이 만료되었어요. ‘기기 연결’ 탭에서 운영 PIN을 다시 확인한 뒤 새 QR을 만들어 주세요.', { status: 'expired' });
        return;
      }
      if (response.status === 503) {
        const body = await response.json().catch(() => ({}));
        if (TERMINAL_ERROR_CODES.has(body?.code)) {
          emit({ signalingStage: 'error' });
          failStream(formatErrorWithCode(body, '신호 저장소 설정을 확인해 주세요.'), { status: 'expired' });
          return;
        }
      }
      if (!response.ok) throw new Error(`Poll HTTP ${response.status}`);
      consecutiveSignalErrors = 0;
      const data = await response.json();
      if (Number(data.expiresAt) > 0 && (!state.expiresAt || Number(data.expiresAt) < state.expiresAt)) {
        emit({ expiresAt: Number(data.expiresAt) });
        scheduleRoomExpiryTimer();
      }
      if (data.senderJoined && !state.senderJoined && state.status === 'waiting') {
        emit({ senderJoined: true, status: 'connecting', signalingStage: 'sender-joined', error: '', hint: '' });
        scheduleConnectTimeout(CONNECT_TIMEOUT_MS);
      }
      const messages = Array.isArray(data.messages) ? data.messages : [];
      for (const msg of messages) {
        try {
          await handleIncomingMessage(msg);
        } catch {
          if (msg.type === 'offer') {
            after = Math.max(after, Number(msg.seq) || 0);
            emit({ signalingStage: 'error' });
            failStream('아이폰 연결 제안(SDP)을 처리하지 못했어요. ‘다시 연결’ 또는 새 QR 만들기를 눌러 주세요.');
            return;
          }
        }
        after = Math.max(after, Number(msg.seq) || 0);
        if (!state.roomId || !hostToken) return;
      }
      if (!messages.length) {
        after = Math.max(after, Number(data.nextAfter) || 0);
      }
    } catch (error) {
      if (error?.name === 'AbortError' || !state.roomId || !hostToken) return;
      consecutiveSignalErrors += 1;
      if (consecutiveSignalErrors >= MAX_SIGNAL_ERRORS) {
        emit({ signalingStage: 'error' });
        if (['connecting', 'reconnecting', 'waiting'].includes(state.status)) {
          failStream('신호 서버 응답이 반복 실패했어요. 인터넷 연결을 확인한 뒤 다시 연결해 주세요.', { stopPoll: true });
        }
        return;
      }
    } finally {
      pollController = null;
    }
    if (!state.roomId || !hostToken) return;
    if (state.status === 'connected' && isControlChannelReady() && !renegotiating) return;
    const nextDelay = consecutiveSignalErrors > 0
      ? retryDelayMs(lastResponse, consecutiveSignalErrors)
      : state.status === 'connected'
        ? STEADY_POLL_MS
        : state.status === 'waiting'
          ? WAIT_POLL_MS
          : FAST_POLL_MS;
    pollTimer = setTimeout(pollLoop, nextDelay);
  }

  async function createPairingSession() {
    if (typeof window.RTCPeerConnection !== 'function') {
      throw new Error('이 브라우저에서는 WebRTC 원격 카메라 연결을 지원하지 않아요.');
    }
    await disconnect({ notifyServer: true });
    const response = await fetch('/api/camera/rooms', { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const base = data.error || '아이폰 카메라 연결 QR을 만들지 못했어요.';
      const code = typeof data.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(data.code) ? data.code : '';
      throw new Error(code && !base.includes(code) ? `${base} [${code}]` : base);
    }
    hostToken = data.hostToken;
    iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
    after = 0;
    currentGen = 0;
    consecutiveSignalErrors = 0;
    localTypes = new Set();
    remoteTypes = new Set();
    emit({
      status: 'waiting',
      roomId: data.roomId,
      senderUrl: data.senderUrl,
      qr: data.qr,
      joinExpiresAt: data.joinExpiresAt,
      expiresAt: data.expiresAt,
      hasStun: !!data.hasStun,
      hasTurn: !!data.hasTurn,
      senderJoined: false,
      signalingStage: 'room-created',
      iceState: 'new',
      connectionState: 'new',
      mediaState: 'none',
      localCandidateTypes: [],
      remoteCandidateTypes: [],
      powerSupported: false,
      powerProtocolVersion: 0,
      senderCapabilities: null,
      desiredPowerMode: 'live',
      appliedPowerMode: 'live',
      powerTransition: 'idle',
      powerAppliedLayer: 'noop',
      powerError: '',
      powerErrorCode: '',
      liveVerified: false,
      sourceWidth: 0,
      sourceHeight: 0,
      sourceFps: 0,
      initialLiveWidth: 0,
      initialLiveHeight: 0,
      initialLiveFps: 0,
      receivedWidth: 0,
      receivedHeight: 0,
      receivedFps: 0,
      framesReceived: 0,
      error: '',
      hint: ''
    });
    scheduleRoomExpiryTimer();
    pollLoop();
    return { ...state };
  }

  async function reconnect({ timeoutMs = RECONNECT_TIMEOUT_MS } = {}) {
    if (isRoomExpired()) {
      expireRoomLocally();
      throw new Error('아이폰 연결 세션 유효 시간이 지났어요. 새 QR을 만들어 다시 연결해 주세요.');
    }
    if (!state.roomId || !hostToken) throw new Error('활성화된 아이폰 연결 세션이 없어요. 운영 설정에서 새 QR을 만들어 주세요.');
    if (state.status === 'connected' && isStreamHealthy({ strict: false })) return remoteStream;
    if (!state.senderJoined) throw new Error('아직 아이폰이 연결되지 않았어요. 아이폰에서 연결 QR을 스캔하고 후면 카메라를 시작해 주세요.');
    consecutiveSignalErrors = 0;
    emit({ status: 'reconnecting', liveVerified: false, error: '', hint: '' });
    queueSignal('restart', { reason: 'host-reconnect' });
    scheduleConnectTimeout(timeoutMs);
    clearTimeout(pollTimer); pollTimer = null;
    if (!pollController) pollLoop();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reconnectWaiters = reconnectWaiters.filter(item => item !== waiter);
        if (state.status === 'reconnecting') {
          const diagnosis = diagnoseFailure();
          failStream(diagnosis.error, { status: 'disconnected', hint: diagnosis.hint });
        }
        reject(new Error(state.error || '아이폰 카메라에 다시 연결하지 못했어요. 아이폰 화면을 확인하거나 새 QR로 연결해 주세요.'));
      }, timeoutMs);
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(remoteStream); },
        reject: error => { clearTimeout(timer); reject(error); }
      };
      reconnectWaiters.push(waiter);
    });
  }

  async function disconnect({ notifyServer = true, keepalive = false } = {}) {
    const prevRoom = state.roomId;
    const prevToken = hostToken;
    clearRoomExpiryTimer();
    let sentDcBye = false;
    if (notifyServer && controlChannel?.readyState === 'open') {
      try {
        controlChannel.send(JSON.stringify({ type: 'bye', payload: { reason: 'host-closed' } }));
        sentDcBye = true;
      } catch { /* Ignore. */ }
    }
    hostToken = '';
    iceServers = [];
    after = 0;
    currentGen = 0;
    consecutiveSignalErrors = 0;
    localTypes = new Set();
    remoteTypes = new Set();
    stopPolling();
    disposePeer({ clearStream: true, deferCloseMs: sentDcBye ? 80 : 0 });
    emit({
      status: 'idle',
      roomId: '',
      senderUrl: '',
      qr: '',
      joinExpiresAt: 0,
      expiresAt: 0,
      hasStun: false,
      hasTurn: false,
      senderJoined: false,
      signalingStage: 'idle',
      iceState: 'new',
      connectionState: 'new',
      mediaState: 'none',
      localCandidateTypes: [],
      remoteCandidateTypes: [],
      controlChannelOpen: false,
      powerSupported: false,
      powerProtocolVersion: 0,
      senderCapabilities: null,
      desiredPowerMode: 'live',
      appliedPowerMode: 'live',
      powerTransition: 'idle',
      powerAppliedLayer: 'noop',
      powerError: '',
      powerErrorCode: '',
      liveVerified: false,
      sourceWidth: 0,
      sourceHeight: 0,
      sourceFps: 0,
      initialLiveWidth: 0,
      initialLiveHeight: 0,
      initialLiveFps: 0,
      receivedWidth: 0,
      receivedHeight: 0,
      receivedFps: 0,
      framesReceived: 0,
      error: '',
      hint: ''
    });
    if (notifyServer && prevRoom && prevToken) {
      await fetch(`/api/camera/rooms/${prevRoom}/close`, {
        method: 'POST',
        keepalive,
        headers: {
          'X-Camera-Role': 'host',
          'X-Camera-Token': prevToken
        }
      }).catch(() => {});
    }
  }

  function setPowerProfile(mode, { reason = 'state-sync', teamRun = 0, force = false } = {}) {
    const normalized = mode === 'suspended' ? 'suspended' : mode === 'standbyLow' ? 'standbyLow' : 'live';
    if (isRoomExpired()) {
      expireRoomLocally();
      return { sent: false, seq: 0, epoch: peerEpoch, expired: true };
    }
    const prevDesired = state.desiredPowerMode;
    lastDesiredReason = reason;
    lastDesiredTeamRun = teamRun;

    if (normalized !== 'live') {
      cancelAllLiveGates(`mode-${normalized}`);
    }

    const alreadySameSent = normalized === lastSentPowerMode && lastSentPowerSeq > 0 && (
      state.powerTransition === 'applying' ||
      state.powerTransition === 'resuming' ||
      state.powerTransition === 'error' ||
      (state.appliedPowerMode === normalized && state.powerTransition === 'idle')
    );
    const needSend =
      state.status === 'connected' &&
      state.powerSupported &&
      isControlChannelReady() &&
      (force || !alreadySameSent);

    if (!needSend) {
      if (prevDesired !== normalized) {
        emit({
          desiredPowerMode: normalized,
          ...(normalized !== 'live' ? { liveVerified: false } : {})
        });
      }
      return { sent: false, seq: lastSentPowerSeq, epoch: peerEpoch };
    }

    const wakingFromSuspended = state.appliedPowerMode === 'suspended' || state.appliedPowerMode === 'failed';
    const cmd = buildPowerCommandPayload(normalized, { reason, teamRun, forceSeq: true });
    if (wakingFromSuspended && normalized !== 'suspended') {
      resumeStartedAt = performance.now();
    } else if (normalized === 'suspended') {
      resumeStartedAt = 0;
    }

    emit({
      desiredPowerMode: normalized,
      powerTransition: wakingFromSuspended && normalized !== 'suspended' ? 'resuming' : 'applying',
      powerError: '',
      powerErrorCode: '',
      ...(normalized !== 'live' ? { liveVerified: false } : {})
    });

    const sent = sendRawControl(cmd);
    return { sent, seq: cmd.seq, epoch: peerEpoch };
  }

  function waitForPowerAck({ epoch, seq, requestedMode, timeoutMs = 4500 }) {
    if (
      lastAckedEpoch === epoch &&
      lastAckedSeq >= seq &&
      state.appliedPowerMode === requestedMode &&
      state.powerTransition !== 'error'
    ) {
      return Promise.resolve({ ok: true, epoch, seq: lastAckedSeq, appliedState: state.appliedPowerMode });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        powerAckWaiters = powerAckWaiters.filter(w => w !== waiter);
        const err = new Error(powerFailureMessage('LIVE_GATE_TIMEOUT'));
        err.code = 'ACK_TIMEOUT';
        reject(err);
      }, timeoutMs);
      const waiter = { epoch, seq, requestedMode, timer, resolve, reject };
      powerAckWaiters.push(waiter);
    });
  }

  async function ensureLive({ timeoutMs = 8000, teamRun = 0, reason = 'camera-ready', video = null } = {}) {
    if (isRoomExpired()) {
      expireRoomLocally();
      throw Object.assign(new Error(powerFailureMessage('EXPIRED')), { code: 'EXPIRED' });
    }
    if (state.status !== 'connected' || !pc || !remoteStream?.active || !remoteTrack) {
      throw new Error('아이폰 카메라가 연결되어 있지 않아요. 아이폰 화면을 확인하거나 운영 설정에서 아이폰 카메라를 연결해 주세요.');
    }

    if (video && video.srcObject === remoteStream && healthVideo !== video) {
      attachHealthVideo(video);
    }

    const deadline = performance.now() + timeoutMs;

    // Legacy sender without powerControl v1: preserve existing high-quality stream reuse with basic freshness check.
    if (!state.powerSupported) {
      if (remoteTrack.muted || remoteTrack.readyState !== 'live') {
        throw new Error('아이폰 카메라 입력이 일시 정지되었어요. 아이폰 화면을 확인한 뒤 다시 연결해 주세요.');
      }
      await sampleInboundStats(performance.now());
      emit({ liveVerified: true });
      return { width: state.receivedWidth || healthVideo?.videoWidth || 0, height: state.receivedHeight || healthVideo?.videoHeight || 0, fps: state.receivedFps || 0, legacy: true };
    }

    const req = setPowerProfile('live', { reason, teamRun, force: state.appliedPowerMode !== 'live' || state.powerTransition === 'error' });
    const targetEpoch = req.epoch;
    const targetSeq = req.seq || lastSentPowerSeq;

    let cancelledReason = '';
    const gateCtrl = { cancel: why => { cancelledReason = why || 'cancelled'; } };
    liveGateAbortControllers.add(gateCtrl);

    try {
      const ackWaitMs = Math.max(1200, Math.min(timeoutMs - 600, 5500));
      if (!(liveAckedEpoch === targetEpoch && liveAckedSeq >= targetSeq && state.appliedPowerMode === 'live')) {
        await waitForPowerAck({ epoch: targetEpoch, seq: targetSeq, requestedMode: 'live', timeoutMs: ackWaitMs });
      }
      if (cancelledReason || state.desiredPowerMode !== 'live' || peerEpoch !== targetEpoch || state.status !== 'connected') {
        throw Object.assign(new Error('카메라 준비가 취소되었어요.'), { code: 'CANCELLED' });
      }

      // Strictly verify frames arriving AFTER the live ACK!
      const baseRvfc = liveAckedRvfc;
      const baseFrames = liveAckedFrames;
      const ackAt = liveAckedAt || performance.now();

      // Determine expected live minimum dimensions from initial live observation (never accept scaled standbyLow!).
      const observedLiveW = state.initialLiveWidth >= 640 ? state.initialLiveWidth : 0;
      const observedLiveH = state.initialLiveHeight >= 360 ? state.initialLiveHeight : 0;
      const sourceRefW = state.sourceWidth > 0 ? Math.min(state.sourceWidth, 1280) : 0;
      const sourceRefH = state.sourceHeight > 0 ? Math.min(state.sourceHeight, 720) : 0;
      const refW = observedLiveW || sourceRefW;
      const refH = observedLiveH || sourceRefH;
      const minW = refW > 0 ? Math.max(640, Math.floor(refW * 0.78)) : 640;
      const minH = refH > 0 ? Math.max(360, Math.floor(refH * 0.78)) : 360;
      const minFps = Math.min(10, Math.max(6, Math.round((state.initialLiveFps || 12) * 0.55)));
      let consecutiveHighChecks = 0;

      let lastCheck = null;
      while (performance.now() < deadline) {
        if (cancelledReason || state.desiredPowerMode !== 'live' || peerEpoch !== targetEpoch || state.status !== 'connected') {
          throw Object.assign(new Error('카메라 준비가 취소되었어요.'), { code: 'CANCELLED' });
        }
        if (isRoomExpired()) {
          expireRoomLocally();
          throw Object.assign(new Error(powerFailureMessage('EXPIRED')), { code: 'EXPIRED' });
        }

        const now = performance.now();
        await sampleInboundStats(now);

        const trackLive = Boolean(remoteTrack && remoteTrack.readyState === 'live' && !remoteTrack.muted);
        const videoW = healthVideo && healthVideo.srcObject === remoteStream ? (healthVideo.videoWidth || 0) : 0;
        const videoH = healthVideo && healthVideo.srcObject === remoteStream ? (healthVideo.videoHeight || 0) : 0;
        const curW = videoW || latestInboundWidth || 0;
        const curH = videoH || latestInboundHeight || 0;

        const rvfcDelta = rvfcCount - baseRvfc;
        const statsDelta = latestInboundFrames - baseFrames;
        const freshFramesAfterAck = Math.max(rvfcDelta, statsDelta);

        // Compute real rVFC inter-frame interval fallback if inbound-rtp framesPerSecond is N/A or lagging.
        const postAckRvfcTimes = rvfcTimestamps.filter(t => t >= ackAt);
        let rvfcCadenceOk = false;
        let rvfcAvgGap = null;
        if (postAckRvfcTimes.length >= 2) {
          const span = postAckRvfcTimes[postAckRvfcTimes.length - 1] - postAckRvfcTimes[0];
          rvfcAvgGap = span / (postAckRvfcTimes.length - 1);
          rvfcCadenceOk = rvfcAvgGap <= 185; // > ~5.4fps (clearly above 4fps standbyLow)
        }
        const statsFpsOk = latestInboundFps >= minFps;
        const dimsOk = curW >= minW && curH >= minH;
        const recentOk = lastFrameAt >= ackAt && (now - lastFrameAt) < 750;
        lastCheck = { trackLive, dimsOk, curW, curH, minW, minH, freshFramesAfterAck, rvfcDelta, statsDelta, recentOk, recentAge: Math.round(now - lastFrameAt), statsFpsOk, latestInboundFps, minFps, rvfcCadenceOk, rvfcAvgGap };

        if (trackLive && dimsOk && freshFramesAfterAck >= 2 && recentOk && (statsFpsOk || rvfcCadenceOk)) {
          consecutiveHighChecks += 1;
          if (consecutiveHighChecks >= 1) {
            liveVerifiedEpoch = targetEpoch;
            liveVerifiedSeq = Math.max(targetSeq, liveAckedSeq);
            emit({
              liveVerified: true,
              liveGateDebug: lastCheck,
              powerTransition: 'idle',
              powerError: '',
              powerErrorCode: '',
              mediaState: 'frames-flowing',
              receivedWidth: curW,
              receivedHeight: curH,
              ...(latestInboundFps ? { receivedFps: latestInboundFps } : {})
            });
            return { width: curW, height: curH, fps: latestInboundFps, epoch: targetEpoch, seq: liveVerifiedSeq };
          }
        } else {
          consecutiveHighChecks = 0;
        }

        await new Promise(resolve => setTimeout(resolve, 120));
      }

      const timeoutErr = new Error(powerFailureMessage('LIVE_GATE_TIMEOUT'));
      timeoutErr.code = 'LIVE_GATE_TIMEOUT';
      emit({
        liveVerified: false,
        liveGateDebug: lastCheck,
        powerTransition: 'error',
        powerErrorCode: 'LIVE_GATE_TIMEOUT',
        powerError: timeoutErr.message
      });
      throw timeoutErr;
    } finally {
      liveGateAbortControllers.delete(gateCtrl);
    }
  }

  function isLiveReadyForCapture() {
    if (isRoomExpired()) return false;
    if (!isStreamHealthy({ strict: true })) return false;
    if (!state.powerSupported) return true;
    return (
      state.desiredPowerMode === 'live' &&
      state.appliedPowerMode === 'live' &&
      state.liveVerified === true &&
      liveVerifiedEpoch === peerEpoch &&
      liveVerifiedSeq >= lastSentPowerSeq
    );
  }

  function isStreamHealthy({ strict = false } = {}) {
    if (isRoomExpired()) return false;
    if (!remoteStream?.active || !remoteTrack || remoteTrack.readyState !== 'live') return false;
    if (state.powerSupported && (state.appliedPowerMode === 'suspended' || state.appliedPowerMode === 'failed')) return false;
    if (remoteTrack.muted) return false;
    if (strict) {
      if (state.status !== 'connected') return false;
      if (hasSeenFrame && performance.now() - Math.max(lastFrameAt, captureStartedAt) > CAPTURE_STALL_MS) return false;
      return true;
    }
    return state.status === 'connected';
  }

  function attachHealthVideo(video) {
    healthVideo = video;
    if (video && remoteStream && video.srcObject === remoteStream) {
      scheduleVideoFrameWatch();
    }
  }

  function detachHealthVideo() {
    stopVideoFrameWatch();
    healthVideo = null;
  }

  function setCaptureActive(flag) {
    captureActive = !!flag;
    if (captureActive) {
      // Never spoof lastFrameAt = now; record captureStartedAt separately so stale streams are not masked.
      captureStartedAt = performance.now();
      if (remoteStream) startStatsMonitor();
    } else {
      captureStartedAt = 0;
      if (pc && ['connecting', 'connected', 'reconnecting'].includes(state.status)) {
        startStatsMonitor();
      }
    }
  }

  function cancelPendingLiveGate(reason = 'aborted') {
    cancelAllLiveGates(reason);
  }

  function checkExpiryNow() {
    if (isRoomExpired()) {
      expireRoomLocally();
      return true;
    }
    scheduleRoomExpiryTimer();
    return false;
  }

  return {
    getState: () => ({ ...state }),
    getStream: () => remoteStream,
    isStreamHealthy,
    isLiveReadyForCapture,
    createPairingSession,
    reconnect,
    disconnect,
    attachHealthVideo,
    detachHealthVideo,
    setCaptureActive,
    setPowerProfile,
    ensureLive,
    cancelPendingLiveGate,
    checkExpiryNow
  };
}
