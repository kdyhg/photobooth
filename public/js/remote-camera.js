const FAST_POLL_MS = 650;
const WAIT_POLL_MS = 1500;
const STEADY_POLL_MS = 5000;
const GATHER_WAIT_MS = 650;
const CONNECT_TIMEOUT_MS = 16000;
const RECONNECT_TIMEOUT_MS = 10000;
const STANDBY_GRACE_MS = 4500;
const CAPTURE_STALL_MS = 2600;
const MUTE_GRACE_MS = 2200;
const MAX_SIGNAL_ERRORS = 4;
const MAX_BACKOFF_MS = 8000;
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
    // Source-reported metadata from sender signaling (never labeled as received video).
    sourceWidth: 0,
    sourceHeight: 0,
    sourceFps: 0,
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
  let healthVideo = null;
  let videoFrameHandle = 0;
  let after = 0;
  let msgCounter = 0;
  let currentGen = 0;
  let pendingOut = [];
  let flushing = false;
  let pendingRemoteIce = [];
  let captureActive = false;
  let lastFrameAt = 0;
  let hasSeenFrame = false;
  let lastStatsFrames = -1;
  let lastStatsBytes = -1;
  let mutedSince = 0;
  let consecutiveSignalErrors = 0;
  let localTypes = new Set();
  let remoteTypes = new Set();
  let reconnectWaiters = [];

  function snapshotCandidateTypes() {
    return {
      localCandidateTypes: [...localTypes],
      remoteCandidateTypes: [...remoteTypes]
    };
  }

  function emit(patch) {
    state = { ...state, ...patch };
    onStateChange({ ...state });
    if (state.status === 'connected') {
      for (const waiter of reconnectWaiters.splice(0)) waiter.resolve();
    } else if (['idle', 'disconnected', 'expired'].includes(state.status)) {
      const reason = new Error(state.error || '아이폰 카메라 연결이 끊겼어요.');
      for (const waiter of reconnectWaiters.splice(0)) waiter.reject(reason);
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

  function pausePollingOnly() {
    clearTimeout(pollTimer); pollTimer = null;
    pollController?.abort(); pollController = null;
  }

  function maybePausePolling() {
    if (state.status === 'connected' && isControlChannelReady()) {
      pausePollingOnly();
    }
  }

  function ensurePolling() {
    if (!state.roomId || !hostToken) return;
    if (state.status === 'connected' && isControlChannelReady()) return;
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

  function scheduleVideoFrameWatch() {
    if (!healthVideo || typeof healthVideo.requestVideoFrameCallback !== 'function') return;
    stopVideoFrameWatch();
    const tick = () => {
      videoFrameHandle = 0;
      if (!healthVideo || healthVideo.srcObject !== remoteStream) return;
      lastFrameAt = performance.now();
      hasSeenFrame = true;
      const patch = {};
      if (state.mediaState !== 'frames-flowing') patch.mediaState = 'frames-flowing';
      if (healthVideo.videoWidth && (healthVideo.videoWidth !== state.receivedWidth || healthVideo.videoHeight !== state.receivedHeight)) {
        patch.receivedWidth = healthVideo.videoWidth;
        patch.receivedHeight = healthVideo.videoHeight;
      }
      if (Object.keys(patch).length) emit(patch);
      videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
    };
    videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
  }

  function stopHealthTimers() {
    clearTimeout(connectTimer); connectTimer = null;
    clearTimeout(graceTimer); graceTimer = null;
    clearInterval(statsTimer); statsTimer = null;
    stopVideoFrameWatch();
  }

  function stopPolling() {
    clearTimeout(pollTimer); pollTimer = null;
    clearTimeout(flushTimer); flushTimer = null;
    pollController?.abort(); pollController = null;
    pendingOut = [];
  }

  function disposePeer({ clearStream = true, deferCloseMs = 0 } = {}) {
    stopHealthTimers();
    pendingRemoteIce = [];
    dcHandshaked = false;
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

  function failStream(message, { status = 'disconnected', hint = '', stopPoll = false } = {}) {
    const wasActive = ['connected', 'connecting', 'reconnecting'].includes(state.status);
    disposePeer({ clearStream: true });
    if (status === 'expired') {
      stopPolling();
      hostToken = '';
      localTypes = new Set();
      remoteTypes = new Set();
      emit({
        status: 'expired',
        roomId: '',
        senderUrl: '',
        qr: '',
        senderJoined: false,
        signalingStage: 'idle',
        iceState: 'closed',
        connectionState: 'closed',
        mediaState: 'none',
        localCandidateTypes: [],
        remoteCandidateTypes: [],
        controlChannelOpen: false,
        sourceWidth: 0,
        sourceHeight: 0,
        sourceFps: 0,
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
        receivedWidth: 0,
        receivedHeight: 0,
        receivedFps: 0,
        framesReceived: 0,
        error: message,
        hint,
        ...snapshotCandidateTypes()
      });
      if (!stopPoll && state.roomId && hostToken && consecutiveSignalErrors < MAX_SIGNAL_ERRORS) {
        ensurePolling();
      }
    }
    if (wasActive || captureActive) onStreamInterrupt(new Error(message));
  }

  function handleRoomExpired(body = {}) {
    const closed = body.code === 'CLOSED';
    failStream(
      closed ? '아이폰 카메라 연결이 종료되었어요.' : '아이폰 연결 세션 유효 시간이 지났어요. 새 QR을 만들어 다시 연결해 주세요.',
      { status: 'expired' }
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

  function startStatsMonitor() {
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      if (!pc || !['connecting', 'connected', 'reconnecting'].includes(state.status)) return;
      const now = performance.now();

      if (state.status === 'connected') {
        if (!remoteTrack || remoteTrack.readyState !== 'live' || !remoteStream?.active) {
          failStream('아이폰 카메라 영상이 종료되었어요. 아이폰 화면을 확인한 뒤 다시 연결해 주세요.');
          return;
        }
        if (remoteTrack.muted) {
          if (!mutedSince) mutedSince = now;
          if (now - mutedSince >= (captureActive ? MUTE_GRACE_MS : STANDBY_GRACE_MS)) {
            failStream('아이폰 카메라 입력이 일시 정지되었어요. 아이폰 화면을 켜 두고 다시 연결해 주세요.');
            return;
          }
        } else {
          mutedSince = 0;
        }
      }

      try {
        const stats = await pc.getStats();
        let inbound = null;
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) inbound = report;
        });
        if (inbound) {
          const decoded = Number(inbound.framesDecoded ?? 0);
          const received = Number(inbound.framesReceived ?? decoded);
          const bytes = Number(inbound.bytesReceived ?? 0);
          const frameCount = healthVideo ? Math.max(decoded, received) : Math.max(decoded, received);
          const progressed = (frameCount > lastStatsFrames && frameCount > 0) || (!healthVideo && bytes > lastStatsBytes && bytes > 0);
          if (progressed) {
            lastStatsFrames = Math.max(lastStatsFrames, frameCount);
            lastStatsBytes = Math.max(lastStatsBytes, bytes);
            lastFrameAt = now;
            hasSeenFrame = true;
          }
          const patch = {};
          if (received > 0 || bytes > 0) {
            if (state.mediaState !== 'frames-flowing') patch.mediaState = 'frames-flowing';
            if (received !== state.framesReceived) patch.framesReceived = received;
            if (inbound.frameWidth && inbound.frameHeight && (inbound.frameWidth !== state.receivedWidth || inbound.frameHeight !== state.receivedHeight)) {
              patch.receivedWidth = inbound.frameWidth;
              patch.receivedHeight = inbound.frameHeight;
            }
            const fps = Math.round(Number(inbound.framesPerSecond) || 0);
            if (fps && fps !== state.receivedFps) patch.receivedFps = fps;
          }
          if (Object.keys(patch).length) emit(patch);
          if (['connecting', 'reconnecting'].includes(state.status) && isPeerReadyForMedia()) {
            markConnected();
          }
        }
      } catch { /* Stats unavailable while closing. */ }

      if (captureActive && state.status === 'connected' && hasSeenFrame && now - lastFrameAt > CAPTURE_STALL_MS) {
        failStream('아이폰 카메라 화면이 멈춰 촬영을 중단했어요. 아이폰 연결을 확인한 뒤 다시 시도해 주세요.');
      }
    }, captureActive ? 500 : 1000);
  }

  function enterReconnecting(reason) {
    if (state.status !== 'connected') return;
    emit({ status: 'reconnecting', error: reason, hint: '' });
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
    if (!lastFrameAt) lastFrameAt = performance.now();
    emit({
      status: 'connected',
      iceState: pc?.iceConnectionState || 'connected',
      connectionState: pc?.connectionState || 'connected',
      mediaState: hasSeenFrame ? 'frames-flowing' : 'track-received',
      controlChannelOpen: isControlChannelReady(),
      error: '',
      hint: '',
      ...snapshotCandidateTypes()
    });
    if (healthVideo && healthVideo.srcObject === remoteStream) scheduleVideoFrameWatch();
    startStatsMonitor();
    maybePausePolling();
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
        try { channel.send(JSON.stringify({ type: 'dc-ack', gen: msg.gen ?? currentGen })); } catch { /* Ignore. */ }
        emit({ controlChannelOpen: isControlChannelReady() });
        maybePausePolling();
        return;
      }
      if (msg.type === 'ping') {
        try { channel.send(JSON.stringify({ type: 'pong', at: Date.now() })); } catch { /* Ignore. */ }
        return;
      }
      if (msg.type === 'status' || msg.type === 'bye') {
        handleIncomingMessage(msg).catch(() => {});
      }
    };
    channel.onclose = () => {
      if (controlChannel !== channel) return;
      controlChannel = null;
      dcHandshaked = false;
      emit({ controlChannelOpen: false });
      ensurePolling();
    };
    channel.onerror = () => {
      if (controlChannel !== channel) return;
      dcHandshaked = false;
      emit({ controlChannelOpen: false });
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
      lastFrameAt = performance.now();
      emit({ mediaState: remoteTrack.muted ? 'muted' : 'track-received' });
      remoteTrack.onended = () => {
        if (remoteTrack === event.track) {
          failStream('아이폰 카메라 송출이 종료되었어요.');
        }
      };
      remoteTrack.onmute = () => {
        if (remoteTrack === event.track && state.status === 'connected') {
          mutedSince = performance.now();
          emit({ mediaState: 'muted' });
          enterReconnecting('아이폰 카메라 영상이 잠시 멈췄어요. 복구를 기다리고 있어요.');
        }
      };
      remoteTrack.onunmute = () => {
        if (remoteTrack === event.track) {
          mutedSince = 0;
          lastFrameAt = performance.now();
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
      failStream('아이폰에서 카메라 송출을 중지했어요. 아이폰에서 다시 시작하거나 새 QR로 연결해 주세요.');
      return;
    }
    if (msg.type === 'status') {
      const p = msg.payload || {};
      if (p.state === 'backgrounded') {
        enterReconnecting('아이폰이 다른 앱으로 이동하거나 잠겼어요. 아이폰 화면을 다시 열어 주세요.');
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
      emit({
        status: state.status === 'connected' ? 'reconnecting' : 'connecting',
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
      startStatsMonitor();
      scheduleConnectTimeout(state.status === 'reconnecting' ? RECONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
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
    if (state.status === 'connected' && isControlChannelReady()) return;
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
    if (state.status === 'connected' && isControlChannelReady()) return;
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
      sourceWidth: 0,
      sourceHeight: 0,
      sourceFps: 0,
      receivedWidth: 0,
      receivedHeight: 0,
      receivedFps: 0,
      framesReceived: 0,
      error: '',
      hint: ''
    });
    pollLoop();
    return { ...state };
  }

  async function reconnect({ timeoutMs = RECONNECT_TIMEOUT_MS } = {}) {
    if (!state.roomId || !hostToken) throw new Error('활성화된 아이폰 연결 세션이 없어요. 운영 설정에서 새 QR을 만들어 주세요.');
    if (state.status === 'connected' && isStreamHealthy({ strict: false })) return remoteStream;
    if (!state.senderJoined) throw new Error('아직 아이폰이 연결되지 않았어요. 아이폰에서 연결 QR을 스캔하고 후면 카메라를 시작해 주세요.');
    consecutiveSignalErrors = 0;
    emit({ status: 'reconnecting', error: '', hint: '' });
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
      sourceWidth: 0,
      sourceHeight: 0,
      sourceFps: 0,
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

  function isStreamHealthy({ strict = false } = {}) {
    if (!remoteStream?.active || !remoteTrack || remoteTrack.readyState !== 'live') return false;
    if (remoteTrack.muted) return false;
    if (strict) {
      if (state.status !== 'connected') return false;
      if (hasSeenFrame && performance.now() - lastFrameAt > CAPTURE_STALL_MS) return false;
      return true;
    }
    return state.status === 'connected';
  }

  function attachHealthVideo(video) {
    healthVideo = video;
    if (video && remoteStream && video.srcObject === remoteStream) {
      lastFrameAt = performance.now();
      scheduleVideoFrameWatch();
    }
  }

  function detachHealthVideo() {
    stopVideoFrameWatch();
    healthVideo = null;
  }

  function setCaptureActive(flag) {
    captureActive = !!flag;
    if (captureActive && remoteStream) {
      lastFrameAt = performance.now();
      startStatsMonitor();
    } else if (pc && ['connecting', 'connected', 'reconnecting'].includes(state.status)) {
      startStatsMonitor();
    }
  }

  return {
    getState: () => ({ ...state }),
    getStream: () => remoteStream,
    isStreamHealthy,
    createPairingSession,
    reconnect,
    disconnect,
    attachHealthVideo,
    detachHealthVideo,
    setCaptureActive
  };
}
