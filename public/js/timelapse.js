import { capture } from './camera.js';
import { compose, geometry, loadImage } from './compositor.js';

const FPS = 12, DURATION = 5;

// Each countdown supplies a separate five-second clip. All four clips play
// together inside the original print layout, with its branding and overlay.
export function startTimelapse(video, ratio, mirror) {
  let mimeType;
  try {
    if (typeof window.MediaRecorder?.isTypeSupported !== 'function' || !HTMLCanvasElement.prototype.captureStream) return null;
    mimeType = ['video/mp4', 'video/webm;codecs=vp8', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
  } catch { return null; }
  if (!mimeType) return null;
  const clips = Array.from({ length: 4 }, () => []);
  const width = Math.floor(Math.min(480, 480 * ratio) / 2) * 2;
  let cancelled = false, timer, activeShot = -1, shotStarted = 0, sampling = false;
  let recorder, encoderStream;

  async function sample() {
    if (cancelled || sampling || activeShot < 0) return;
    const shot = activeShot, time = Math.min(DURATION, (performance.now() - shotStarted) / 1000);
    sampling = true;
    let canvas;
    try {
      canvas = capture(video, ratio, mirror, width);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .82));
      if (blob && !cancelled) clips[shot].push({ time, blob });
    } catch { /* A missed sample is covered by the preceding frame. */ }
    finally { if (canvas) canvas.width = 0; sampling = false; }
  }
  function beginShot(index) {
    clearInterval(timer); activeShot = index; shotStarted = performance.now();
    sample(); timer = setInterval(sample, 1000 / FPS);
  }
  function endShot() { clearInterval(timer); sample(); activeShot = -1; }
  function cancel() {
    cancelled = true; clearInterval(timer); activeShot = -1;
    clips.forEach(clip => { clip.length = 0; });
    if (recorder?.state === 'recording') recorder.stop();
    // These tracks belong only to the encoder, never to the reusable camera.
    encoderStream?.getTracks().forEach(track => track.stop());
  }
  async function finish(config, onProgress = () => {}) {
    endShot();
    while (sampling) await new Promise(resolve => setTimeout(resolve, 10));
    if (cancelled || clips.some(clip => !clip.length)) throw new Error('네 칸의 영상을 모으지 못했어요.');
    const g = geometry(config.layout);
    const base = await compose({ ...config, customFrame: null }, document.createElement('canvas'));
    const overlay = config.customFrame ? await loadImage(config.customFrame.data) : null;
    const canvas = document.createElement('canvas');
    canvas.width = config.layout === 'strip' ? 480 : 720;
    canvas.height = canvas.width * g.height / g.width;
    const context = canvas.getContext('2d'), scale = canvas.width / g.width;
    const positions = [0, 0, 0, 0], chunks = [];
    async function draw(time) {
      const urls = [];
      try {
        const images = await Promise.all(clips.map(async (clip, index) => {
          while (positions[index] + 1 < clip.length && clip[positions[index] + 1].time <= time) positions[index]++;
          const url = URL.createObjectURL(clip[positions[index]].blob); urls.push(url);
          const image = new Image(); image.src = url; await image.decode(); return image;
        }));
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.drawImage(base, 0, 0);
        images.forEach((image, index) => {
          const x = g.margin + index % g.columns * (g.photoWidth + g.gap);
          const y = g.margin + Math.floor(index / g.columns) * (g.photoHeight + g.gap);
          context.drawImage(image, x, y, g.photoWidth, g.photoHeight);
        });
        if (overlay) context.drawImage(overlay, 0, 0, g.width, g.height);
      } finally { urls.forEach(url => URL.revokeObjectURL(url)); }
    }
    try {
      await draw(0);
      encoderStream = canvas.captureStream(FPS);
      recorder = new MediaRecorder(encoderStream, { mimeType, videoBitsPerSecond: 2500000 });
      const done = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onstop = resolve;
        recorder.onerror = event => reject(event.error || new Error('영상 저장에 실패했어요.'));
      });
      done.catch(() => {}); recorder.start();
      const started = performance.now(), count = FPS * DURATION;
      for (let index = 0; index < count; index++) {
        if (cancelled || document.hidden) throw new Error('영상 만들기가 중단됐어요.');
        await draw(index === count - 1 ? DURATION : index / FPS);
        onProgress((index + 1) / count);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, started + (index + 1) * 1000 / FPS - performance.now())));
      }
      // Keep the last frame long enough for the encoder's initial-frame offset;
      // otherwise a five-second stream can be reported as 4.9s by phone players.
      await new Promise(resolve => setTimeout(resolve, 150));
      await draw(DURATION);
      encoderStream.getVideoTracks()[0].requestFrame?.();
      await new Promise(resolve => setTimeout(resolve, 100));
      if (recorder.state === 'recording') recorder.stop();
      await done;
      if (cancelled) throw new Error('영상 만들기가 중단됐어요.');
      const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
      if (blob.size < 32) throw new Error('영상을 만들지 못했어요.');
      return blob;
    } finally {
      if (recorder?.state === 'recording') recorder.stop();
      encoderStream?.getTracks().forEach(track => track.stop());
      canvas.width = base.width = 0; clips.forEach(clip => { clip.length = 0; });
    }
  }
  return { beginShot, endShot, finish, cancel };
}
