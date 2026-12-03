const FAST_POLL_MS = 650;
const STEADY_POLL_MS = 3500;
const STANDBY_GRACE_MS = 4500;
const CAPTURE_STALL_MS = 2600;
const MUTE_GRACE_MS = 2200;

export function createRemoteCamera({ onStateChange = () => {}, onStreamInterrupt = () => {} } = {}) {
  let state = {
    status: 'idle',
    roomId: '',
    senderUrl: '',
    qr: '',
    joinExpiresAt: 0,
    expiresAt: 0,
    hasTurn: false,
    senderJoined: false,
    width: 0,
    height: 0,
    fps: 0,
    error: ''
  };

  let hostToken = '';
  let iceServers = [];
  let pc = null;
  let remoteStream = null;
  let remoteTrack = null;
  let pollTimer = null;
  let pollController = null;
  let flushTimer = null;
  let graceTimer = null;
  let statsTimer = null;
  let healthVideo = null;
  let videoFrameHandle = 0;
  let after = 0;
  let msgCounter = 0;
  let pendingOut = [];
  let flushing = false;
  let pendingRemoteIce = [];
  let captureActive = false;
  let lastFrameAt = 0;
  let hasSeenFrame = false;
  let lastStatsFrames = -1;
  let lastStatsBytes = -1;
  let mutedSince = 0;
  let reconnectWaiters = [];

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

  function queueSignal(type, payload) {
    if (!state.roomId || !hostToken) return;
    pendingOut.push({ type, payload, clientId: nextClientId() });
    if (type === 'answer' || type === 'restart' || type === 'bye') {
      clearTimeout(flushTimer); flushTimer = null;
      flushSignals();
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => { flushTimer = null; flushSignals(); }, 120);
    }
  }

  async function flushSignals() {
    if (flushing || !pendingOut.length || !state.roomId || !hostToken) return;
    flushing = true;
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
        if (response.status === 410) {
          const body = await response.json().catch(() => ({}));
          handleRoomExpired(body);
          return;
        }
        if (!response.ok) throw new Error(`Signal HTTP ${response.status}`);
        pendingOut.splice(0, batch.length);
      }
    } catch {
      if (state.roomId && hostToken && pendingOut.length) {
        clearTimeout(flushTimer);
        flushTimer = setTimeout(() => { flushTimer = null; flushSignals(); }, 800);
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
      if (healthVideo.videoWidth && (healthVideo.videoWidth !== state.width || healthVideo.videoHeight !== state.height)) {
        emit({ width: healthVideo.videoWidth, height: healthVideo.videoHeight });
      }
      videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
    };
    videoFrameHandle = healthVideo.requestVideoFrameCallback(tick);
  }

  function stopHealthTimers() {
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

  function disposePeer({ clearStream = true } = {}) {
    stopHealthTimers();
    pendingRemoteIce = [];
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
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch { /* Ignore. */ }
      pc = null;
    }
    lastFrameAt = 0;
    hasSeenFrame = false;
    lastStatsFrames = -1;
    lastStatsBytes = -1;
    mutedSince = 0;
  }

  function failStream(message, { status = 'disconnected' } = {}) {
    const wasActive = ['connected', 'connecting', 'reconnecting'].includes(state.status);
    disposePeer({ clearStream: true });
    if (status === 'expired') {
      stopPolling();
      hostToken = '';
      emit({ status: 'expired', roomId: '', senderUrl: '', qr: '', senderJoined: false, width: 0, height: 0, fps: 0, error: message });
    } else {
      emit({ status, width: 0, height: 0, fps: 0, error: message });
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

  function startStatsMonitor() {
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      if (!pc || !['connected', 'reconnecting'].includes(state.status)) return;
      const now = performance.now();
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

      try {
        const stats = await pc.getStats();
        let inbound = null;
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) inbound = report;
        });
        if (inbound) {
          const decoded = Number(inbound.framesDecoded ?? inbound.framesReceived ?? 0);
          const received = Number(inbound.framesReceived ?? 0);
          const bytes = Number(inbound.bytesReceived ?? 0);
          const frameCount = healthVideo ? decoded : Math.max(decoded, received);
          const progressed = (frameCount > lastStatsFrames && frameCount > 0) || (!healthVideo && bytes > lastStatsBytes && bytes > 0);
          if (progressed) {
            lastStatsFrames = Math.max(lastStatsFrames, frameCount);
            lastStatsBytes = Math.max(lastStatsBytes, bytes);
            lastFrameAt = now;
            hasSeenFrame = true;
          }
          if (inbound.frameWidth && inbound.frameHeight && (inbound.frameWidth !== state.width || inbound.frameHeight !== state.height)) {
            emit({ width: inbound.frameWidth, height: inbound.frameHeight, fps: Math.round(inbound.framesPerSecond || state.fps || 0) });
          }
        }
      } catch { /* Stats unavailable while closing. */ }

      if (captureActive && hasSeenFrame && now - lastFrameAt > CAPTURE_STALL_MS) {
        failStream('아이폰 카메라 화면이 멈춰 촬영을 중단했어요. 아이폰 연결을 확인한 뒤 다시 시도해 주세요.');
      }
    }, captureActive ? 500 : 1200);
  }

  function enterReconnecting(reason) {
    if (state.status !== 'connected') return;
    emit({ status: 'reconnecting', error: reason });
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (state.status === 'reconnecting') {
        failStream('아이폰 카메라 연결이 끊겼어요. 아이폰 화면과 Wi-Fi 상태를 확인한 뒤 다시 연결해 주세요.');
      }
    }, captureActive ? CAPTURE_STALL_MS : STANDBY_GRACE_MS);
  }

  function markConnected() {
    clearTimeout(graceTimer); graceTimer = null;
    if (!remoteStream?.active || !remoteTrack || remoteTrack.readyState !== 'live') return;
    if (!lastFrameAt) lastFrameAt = performance.now();
    emit({ status: 'connected', error: '' });
    if (healthVideo && healthVideo.srcObject === remoteStream) scheduleVideoFrameWatch();
    startStatsMonitor();
  }

  function createPeerConnection() {
    disposePeer({ clearStream: true });
    if (typeof window.RTCPeerConnection !== 'function') {
      throw new Error('이 브라우저에서는 WebRTC 원격 카메라를 지원하지 않아요.');
    }
    pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = event => {
      if (!state.roomId || !hostToken) return;
      if (event.candidate) {
        queueSignal('ice', {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid ?? null,
          sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
          usernameFragment: event.candidate.usernameFragment ?? null
        });
      } else {
        queueSignal('ice', null);
      }
    };
    pc.ontrack = event => {
      if (event.track.kind !== 'video') return;
      remoteTrack = event.track;
      remoteStream = event.streams?.[0] || new MediaStream([event.track]);
      lastFrameAt = performance.now();
      remoteTrack.onended = () => {
        if (remoteTrack === event.track) {
          failStream('아이폰 카메라 송출이 종료되었어요.');
        }
      };
      remoteTrack.onmute = () => {
        if (remoteTrack === event.track && state.status === 'connected') {
          mutedSince = performance.now();
          enterReconnecting('아이폰 카메라 영상이 잠시 멈췄어요. 복구를 기다리고 있어요.');
        }
      };
      remoteTrack.onunmute = () => {
        if (remoteTrack === event.track) {
          mutedSince = 0;
          lastFrameAt = performance.now();
          if (['connecting', 'reconnecting'].includes(state.status)) markConnected();
        }
      };
      if (['connected', 'completed'].includes(pc.iceConnectionState) || pc.connectionState === 'connected') {
        markConnected();
      }
    };
    const handleState = () => {
      if (!pc) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
        if (remoteStream && remoteTrack?.readyState === 'live') markConnected();
        return;
      }
      if (ice === 'disconnected' || conn === 'disconnected') {
        enterReconnecting('아이폰 네트워크가 잠시 흔들렸어요. 연결 복구를 기다리고 있어요.');
        return;
      }
      if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
        const hint = state.hasTurn
          ? '아이폰 카메라 연결이 끊겼어요. 다시 연결을 눌러 주세요.'
          : '아이폰 카메라 연결이 끊겼어요. 학교 Wi-Fi 기기 격리가 있으면 핫스팟 또는 TURN 서버가 필요해요.';
        failStream(hint);
      }
    };
    pc.oniceconnectionstatechange = handleState;
    pc.onconnectionstatechange = handleState;
    return pc;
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
        emit({ width: p.width || state.width, height: p.height || state.height, fps: p.fps || state.fps });
      }
      return;
    }
    if (msg.type === 'offer') {
      const needNewPeer = !pc || ['failed', 'closed'].includes(pc.iceConnectionState) || ['failed', 'closed'].includes(pc.connectionState);
      if (needNewPeer) createPeerConnection();
      emit({ status: state.status === 'connected' ? 'reconnecting' : 'connecting', senderJoined: true, error: '' });
      try {
        await pc.setRemoteDescription(msg.payload);
      } catch {
        // Fresh sender PeerConnection (e.g., after stop/retry) has new DTLS parameters; recreate receiver cleanly.
        createPeerConnection();
        await pc.setRemoteDescription(msg.payload);
      }
      for (const candidate of pendingRemoteIce.splice(0)) {
        await pc.addIceCandidate(candidate).catch(() => {});
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      queueSignal('answer', { type: answer.type, sdp: answer.sdp });
      return;
    }
    if (msg.type === 'ice') {
      if (pc?.remoteDescription) {
        await pc.addIceCandidate(msg.payload).catch(() => {});
      } else {
        pendingRemoteIce.push(msg.payload);
      }
    }
  }

  async function pollLoop() {
    if (!state.roomId || !hostToken) return;
    pollController = new AbortController();
    try {
      const response = await fetch(`/api/camera/rooms/${state.roomId}/signals?after=${after}`, {
        cache: 'no-store',
        signal: pollController.signal,
        headers: {
          'X-Camera-Role': 'host',
          'X-Camera-Token': hostToken
        }
      });
      if (response.status === 410) {
        const body = await response.json().catch(() => ({}));
        handleRoomExpired(body);
        return;
      }
      if (!response.ok) throw new Error(`Poll HTTP ${response.status}`);
      const data = await response.json();
      after = Math.max(after, Number(data.nextAfter) || 0);
      if (data.senderJoined && !state.senderJoined && state.status === 'waiting') {
        emit({ senderJoined: true, status: 'connecting', error: '' });
      }
      for (const msg of data.messages || []) {
        await handleIncomingMessage(msg);
        if (!state.roomId || !hostToken) return;
      }
    } catch (error) {
      if (error?.name === 'AbortError' || !state.roomId || !hostToken) return;
    } finally {
      pollController = null;
    }
    if (!state.roomId || !hostToken) return;
    const steady = state.status === 'connected';
    pollTimer = setTimeout(pollLoop, steady ? STEADY_POLL_MS : FAST_POLL_MS);
  }

  async function createPairingSession() {
    if (typeof window.RTCPeerConnection !== 'function') {
      throw new Error('이 브라우저에서는 WebRTC 원격 카메라 연결을 지원하지 않아요.');
    }
    await disconnect({ notifyServer: true });
    const response = await fetch('/api/camera/rooms', { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '아이폰 카메라 연결 QR을 만들지 못했어요.');
    hostToken = data.hostToken;
    iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
    after = 0;
    emit({
      status: 'waiting',
      roomId: data.roomId,
      senderUrl: data.senderUrl,
      qr: data.qr,
      joinExpiresAt: data.joinExpiresAt,
      expiresAt: data.expiresAt,
      hasTurn: !!data.hasTurn,
      senderJoined: false,
      width: 0,
      height: 0,
      fps: 0,
      error: ''
    });
    pollLoop();
    return { ...state };
  }

  async function reconnect({ timeoutMs = 8000 } = {}) {
    if (!state.roomId || !hostToken) throw new Error('활성화된 아이폰 연결 세션이 없어요. 운영 설정에서 새 QR을 만들어 주세요.');
    if (state.status === 'connected' && isStreamHealthy({ strict: false })) return remoteStream;
    if (!state.senderJoined) throw new Error('아직 아이폰이 연결되지 않았어요. 아이폰에서 연결 QR을 스캔하고 후면 카메라를 시작해 주세요.');
    emit({ status: 'reconnecting', error: '' });
    queueSignal('restart', { reason: 'host-reconnect' });
    // Trigger immediate faster polling while negotiating restart.
    clearTimeout(pollTimer); pollTimer = null;
    if (!pollController) pollLoop();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reconnectWaiters = reconnectWaiters.filter(item => item !== waiter);
        reject(new Error('아이폰 카메라에 다시 연결하지 못했어요. 아이폰 화면을 확인하거나 새 QR로 연결해 주세요.'));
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
    hostToken = '';
    iceServers = [];
    after = 0;
    stopPolling();
    disposePeer({ clearStream: true });
    emit({
      status: 'idle',
      roomId: '',
      senderUrl: '',
      qr: '',
      joinExpiresAt: 0,
      expiresAt: 0,
      hasTurn: false,
      senderJoined: false,
      width: 0,
      height: 0,
      fps: 0,
      error: ''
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
    } else if (pc && ['connected', 'reconnecting'].includes(state.status)) {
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
