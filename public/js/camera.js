import { createCameraEffects } from './camera-effects.js';
let stream;
let effects, effectsVideo;
let pending;
let wakeLock;

function streamIsLive() {
  return !!stream?.active && stream.getVideoTracks().some(track => track.readyState === 'live');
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
// A live track is deliberately retained until the browser itself releases it.
export function warmCamera() {
  if (streamIsLive()) return Promise.resolve(stream);
  if (pending) return pending;
  if (!window.isSecureContext) return Promise.reject(new Error('카메라를 쓰려면 HTTPS 주소로 접속해 주세요.'));
  if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(new Error('이 브라우저에서는 카메라를 사용할 수 없어요. Safari에서 열어주세요.'));
  pending = navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
    .then(value => { stream = value; return value; })
    .catch(error => { throw cameraError(error); })
    .finally(() => { pending = null; });
  return pending;
}

export async function startCamera(video) {
  const activeStream = await warmCamera();
  if (video.srcObject !== activeStream) video.srcObject = activeStream;
  video.muted = true;
  video.playsInline = true;
  try {
    await video.play();
    if (!video.videoWidth || video.readyState < 2) await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error('카메라 화면을 준비하지 못했어요. 다시 시도해 주세요.')); }, 12000);
      function cleanup() { clearTimeout(timeout); video.removeEventListener('loadeddata', ready); video.removeEventListener('playing', ready); }
      function ready() { if (video.videoWidth && video.readyState >= 2) { cleanup(); resolve(); } }
      video.addEventListener('loadeddata', ready); video.addEventListener('playing', ready); ready();
    });
    await keepAwake();
  } catch (error) { throw cameraError(error); }
}

// Detaching a preview saves rendering work without stopping its reusable tracks.
export function detachCamera(video) {
  releaseCameraEffects();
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
export function releaseCameraEffects() {
  effects?.dispose(); effects = null; effectsVideo = null;
}
export function isCameraLive(video) { return streamIsLive() && video.videoWidth > 0 && video.readyState >= 2 && !video.paused; }
export async function keepAwake() {
  if (navigator.wakeLock && !wakeLock) {
    try {
      const lock = await navigator.wakeLock.request('screen'); wakeLock = lock;
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    } catch { /* Optional on older iPads. */ }
  }
}
export function capture(video, ratio, mirror, width = 1000, targetCanvas = null) {
  if (!isCameraLive(video)) throw new Error('카메라 연결이 끊겼어요. 다시 연결하고 촬영해 주세요.');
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
