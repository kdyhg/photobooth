import { createCameraEffects } from './camera-effects.js';
let localStream;
let sourceMode = 'local';
let remoteProvider = null;
let effects, effectsVideo;
let pending;
let wakeLock;

export function configureRemoteCamera(provider) {
  remoteProvider = provider;
}
export function setCameraSource(mode) {
  sourceMode = mode === 'remote' ? 'remote' : 'local';
}
export function getCameraSource() {
  return sourceMode;
}
function localStreamIsLive() {
  return !!localStream?.active && localStream.getVideoTracks().some(track => track.readyState === 'live');
}
function streamIsLive({ strict = false } = {}) {
  if (sourceMode === 'remote') return !!remoteProvider?.isStreamHealthy({ strict });
  return localStreamIsLive();
}
function cameraError(error) {
  const messages = {
    NotAllowedError: '카메라 접근을 허용해 주세요. 기기의 카메라 권한을 확인한 뒤 다시 시도해 주세요.',
    NotFoundError: '카메라를 찾지 못했어요. 아이패드의 카메라를 확인해 주세요.',
    NotReadableError: '카메라를 사용할 수 없어요. 카메라를 쓰는 다른 앱을 닫고 다시 시도해 주세요.'
  };
  return new Error(messages[error.name] || error.message || '카메라 연결에 실패했어요.');
}

// First-touch warm-up and all later sessions share one in-flight permission request.
// A live local track is deliberately retained until the browser itself releases it.
export function warmCamera() {
  if (sourceMode === 'remote') return Promise.resolve(remoteProvider?.getStream() || null);
  if (localStreamIsLive()) return Promise.resolve(localStream);
  if (pending) return pending;
  if (!window.isSecureContext) return Promise.reject(new Error('카메라를 쓰려면 HTTPS 주소로 접속해 주세요.'));
  if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(new Error('이 브라우저에서는 카메라를 사용할 수 없어요. Safari에서 열어주세요.'));
  pending = navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
    .then(value => { localStream = value; return value; })
    .catch(error => { throw cameraError(error); })
    .finally(() => { pending = null; });
  return pending;
}

async function resolveActiveStream() {
  if (sourceMode === 'local') return warmCamera();
  const state = remoteProvider?.getState?.();
  if (state?.status === 'reconnecting') {
    await remoteProvider.reconnect({ timeoutMs: 6000 });
  }
  const latest = remoteProvider?.getState?.();
  const activeStream = remoteProvider?.getStream?.();
  if (!activeStream || latest?.status !== 'connected') {
    throw new Error('아이폰 카메라가 연결되어 있지 않아요. 아이폰 화면을 확인하거나 운영 설정에서 아이폰 카메라를 연결해 주세요.');
  }
  if (!latest.powerSupported && !remoteProvider?.isStreamHealthy({ strict: false })) {
    throw new Error('아이폰 카메라가 연결되어 있지 않아요. 아이폰 화면을 확인하거나 운영 설정에서 아이폰 카메라를 연결해 주세요.');
  }
  return activeStream;
}

export async function startCamera(video, { teamRun = 0 } = {}) {
  const activeStream = await resolveActiveStream();
  if (sourceMode === 'remote') {
    remoteProvider?.setPowerProfile?.('live', { reason: 'camera-ready', teamRun });
  }
  if (video.srcObject !== activeStream) video.srcObject = activeStream;
  video.muted = true;
  video.playsInline = true;
  try {
    if (sourceMode === 'remote') {
      remoteProvider?.attachHealthVideo?.(video);
      const playPromise = video.play().catch(() => {});
      await remoteProvider?.ensureLive?.({ timeoutMs: 8000, teamRun, reason: 'camera-ready', video });
      await playPromise;
      await video.play().catch(() => {});
    } else {
      await video.play();
    }
    if (!video.videoWidth || video.readyState < 2) await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error('카메라 화면을 준비하지 못했어요. 다시 시도해 주세요.')); }, 12000);
      function cleanup() { clearTimeout(timeout); video.removeEventListener('loadeddata', ready); video.removeEventListener('playing', ready); }
      function ready() { if (video.videoWidth && video.readyState >= 2) { cleanup(); resolve(); } }
      video.addEventListener('loadeddata', ready); video.addEventListener('playing', ready); ready();
    });
    if (sourceMode === 'remote') remoteProvider?.attachHealthVideo?.(video);
    await keepAwake();
  } catch (error) { throw cameraError(error); }
}

// Detaching a preview saves rendering work without stopping reusable local tracks
// or closing a live remote iPhone WebRTC connection across next-team resets.
export function detachCamera(video) {
  releaseCameraEffects();
  remoteProvider?.detachHealthVideo?.();
  video.pause(); video.srcObject = null;
  wakeLock?.release().catch(() => {}); wakeLock = null;
}
export function prepareCameraEffects(video, canvas, options) {
  releaseCameraEffects();
  effects = createCameraEffects(video, canvas, options); effectsVideo = video;
  canvas.hidden = !effects;
  video.closest('.camera-window')?.classList.toggle('has-effects', !!effects);
  return !!effects;
}
export function setCameraFilter(id) { effects?.setFilter(id); }
export function redrawCameraEffects() { effects?.redraw?.(); }
export function hasCameraRetouchShader() { return Boolean(effects?.hasRetouchShader?.()); }
export function releaseCameraEffects() {
  effects?.dispose(); effects = null; effectsVideo = null;
}
export function isCameraLive(video, { strict = false } = {}) {
  return streamIsLive({ strict }) && video.videoWidth > 0 && video.readyState >= 2 && !video.paused;
}
// Non-destructive read-only camera telemetry for operator preflight.
// Never tears down, reconnects, or interrupts an active local or remote stream.
export async function inspectCameraStatus(video) {
  if (sourceMode === 'remote') {
    const rs = remoteProvider?.getState?.() || {};
    const live = Boolean(remoteProvider?.isStreamHealthy?.({ strict: false }));
    const hasFrames = rs.receivedWidth > 0 && rs.receivedHeight > 0 && (rs.framesReceived > 0 || rs.mediaState === 'frames-flowing');
    return {
      source: 'remote',
      live,
      status: rs.status || 'idle',
      mediaState: rs.mediaState || 'none',
      hasFrames,
      powerSupported: Boolean(rs.powerSupported),
      desiredPowerMode: rs.desiredPowerMode || 'live',
      appliedPowerMode: rs.appliedPowerMode || 'live',
      powerTransition: rs.powerTransition || 'idle',
      powerError: rs.powerError || '',
      liveVerified: Boolean(rs.liveVerified),
      width: rs.receivedWidth || (video?.srcObject === remoteProvider?.getStream?.() ? video.videoWidth : 0) || 0,
      height: rs.receivedHeight || (video?.srcObject === remoteProvider?.getStream?.() ? video.videoHeight : 0) || 0,
      fps: rs.receivedFps || 0,
      framesReceived: rs.framesReceived || 0
    };
  }
  const track = localStreamIsLive() ? localStream.getVideoTracks().find(t => t.readyState === 'live') : null;
  const trackSettings = track?.getSettings?.() || {};
  const videoLive = Boolean(video && video.srcObject === localStream && video.videoWidth > 0 && video.readyState >= 2 && !video.paused);
  let deviceCount = null;
  if (!track && navigator.mediaDevices?.enumerateDevices) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      deviceCount = devices.filter(d => d.kind === 'videoinput').length;
    } catch { /* Ignore enumerateDevices denial. */ }
  }
  return {
    source: 'local',
    live: Boolean(track),
    videoLive,
    width: (videoLive ? video.videoWidth : 0) || Number(trackSettings.width) || 0,
    height: (videoLive ? video.videoHeight : 0) || Number(trackSettings.height) || 0,
    fps: Math.round(Number(trackSettings.frameRate) || 0),
    deviceCount,
    hasMediaDevices: Boolean(navigator.mediaDevices?.getUserMedia),
    secureContext: Boolean(window.isSecureContext)
  };
}
export async function keepAwake() {
  if (navigator.wakeLock && !wakeLock) {
    try {
      const lock = await navigator.wakeLock.request('screen'); wakeLock = lock;
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    } catch { /* Optional on older iPads. */ }
  }
}
export function capture(video, ratio, mirror, width = 1000, targetCanvas = null) {
  if (!isCameraLive(video, { strict: true })) {
    throw new Error(sourceMode === 'remote'
      ? '아이폰 카메라 연결이 끊겼거나 화면이 멈췄어요. 아이폰을 확인한 뒤 다시 촬영해 주세요.'
      : '카메라 연결이 끊겼어요. 다시 연결하고 촬영해 주세요.');
  }
  if (effects && effectsVideo === video) return effects.snapshot(width, targetCanvas);
  const canvas = targetCanvas || document.createElement('canvas'), height = Math.round(width / ratio);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1,0,0,1,0,0);
  const sourceRatio = video.videoWidth / video.videoHeight;
  let sw = video.videoWidth, sh = video.videoHeight;
  if (sourceRatio > ratio) sw = sh * ratio; else sh = sw / ratio;
  if (mirror) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, (video.videoWidth - sw) / 2, (video.videoHeight - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}
