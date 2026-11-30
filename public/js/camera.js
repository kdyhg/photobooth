let stream;
let wakeLock;
export async function startCamera(video) {
  stopCamera(video);
  if (!window.isSecureContext) throw new Error('카메라를 쓰려면 HTTPS 주소로 접속해 주세요. PC에서는 localhost로 개발할 수 있어요.');
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('이 브라우저에서는 카메라를 사용할 수 없어요. Safari에서 열어주세요.');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } } });
    video.srcObject = stream;
    await video.play();
    if (!video.videoWidth) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { video.removeEventListener('loadeddata', ready); reject(new Error('카메라 화면을 불러오지 못했어요. 다시 연결해 주세요.')); }, 12000);
      function ready() { clearTimeout(timer); resolve(); }
      video.addEventListener('loadeddata', ready, { once: true });
    });
    await keepAwake();
  } catch (error) {
    stopCamera(video);
    const messages = { NotAllowedError: '카메라 접근을 허용해 주세요. 거절했다면 기기의 Safari 또는 웹앱 카메라 권한을 확인한 뒤 다시 연결해 주세요.', NotFoundError: '카메라를 찾지 못했어요. 카메라가 있는 아이패드에서 실행해 주세요.', NotReadableError: '카메라를 사용할 수 없어요. 카메라를 쓰는 다른 앱을 닫고 다시 연결해 주세요.' };
    throw new Error(messages[error.name] || error.message || '카메라 연결에 실패했어요.');
  }
}
export function stopCamera(video) {
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  if (video) video.srcObject = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}
export function isCameraLive(video) { return !!stream?.getVideoTracks().some(track => track.readyState === 'live') && video.videoWidth > 0 && !video.paused; }
export async function keepAwake() {
  if (navigator.wakeLock && !wakeLock) {
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch { /* Optional on older iPads. */ }
  }
}
export function capture(video, ratio, mirror) {
  if (!isCameraLive(video)) throw new Error('카메라 연결이 끊겼어요. 다시 연결하고 촬영해 주세요.');
  const canvas = document.createElement('canvas');
  const targetWidth = 1000;
  canvas.width = targetWidth;
  canvas.height = Math.round(targetWidth / ratio);
  const ctx = canvas.getContext('2d');
  const sourceRatio = video.videoWidth / video.videoHeight;
  let sw = video.videoWidth, sh = video.videoHeight;
  if (sourceRatio > ratio) sw = sh * ratio; else sh = sw / ratio;
  if (mirror) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, (video.videoWidth - sw) / 2, (video.videoHeight - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}
