import { capture } from './camera.js';
import { compose, geometry, loadImage } from './compositor.js';

export const VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 });

// Full five-second clips play together at 1.5x, four times in the actual file.
// JPEG buffers bound memory; one decoded image per pane is retained at a time.
export function startTimelapse(video, ratio, mirror) {
  let mimeType;
  try {
    if (typeof window.MediaRecorder?.isTypeSupported !== 'function' || !HTMLCanvasElement.prototype.captureStream) return null;
    mimeType = ['video/mp4', 'video/webm;codecs=vp8', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
  } catch { return null; }
  if (!mimeType) return null;
  const { fps, shotSeconds, speed, repeats } = VIDEO_TIMING;
  const clips = Array.from({ length: 4 }, () => []), cache = [null,null,null,null], urls = new Set();
  const width = Math.floor(Math.min(480, 480 * ratio) / 2) * 2;
  let cancelled = false, timer, activeShot = -1, shotStarted = 0, sampling = false;
  let recorder, encoderStream;
  function clearImages() {
    cache.forEach((entry,index) => { entry?.image.removeAttribute('src'); cache[index] = null; });
    urls.forEach(url => URL.revokeObjectURL(url)); urls.clear();
  }
  async function sample() {
    if (cancelled || sampling || activeShot < 0) return;
    const shot = activeShot, time = Math.min(shotSeconds, (performance.now() - shotStarted) / 1000);
    if (clips[shot].length >= fps * shotSeconds + 2) return;
    sampling = true;
    let canvas;
    try {
      canvas = capture(video, ratio, mirror, width);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .8));
      if (blob && !cancelled) clips[shot].push({ time, blob });
    } catch { /* Keep a preceding frame if a single sample is unavailable. */ }
    finally { if (canvas) canvas.width = 0; sampling = false; }
  }
  function beginShot(index) {
    clearInterval(timer); activeShot = index; shotStarted = performance.now();
    sample(); timer = setInterval(sample, 1000 / fps);
  }
  function endShot() { clearInterval(timer); sample(); activeShot = -1; }
  function cancel() {
    cancelled = true; clearInterval(timer); activeShot = -1;
    clips.forEach(clip => { clip.length = 0; }); clearImages();
    if (recorder?.state === 'recording') recorder.stop();
    encoderStream?.getTracks().forEach(track => track.stop());
  }
  async function finish(config, onProgress = () => {}) {
    endShot();
    let base, finalPaper, canvas;
    const chunks = [];
    try {
      while (sampling) await new Promise(resolve => setTimeout(resolve, 10));
      if (cancelled || clips.some(clip => !clip.length)) throw new Error('네 칸의 영상을 모으지 못했어요.');
      const g = geometry(config.layout);
      base = await compose({ ...config, customFrame: null, includeDate: false }, document.createElement('canvas'));
      finalPaper = await compose(config, document.createElement('canvas'));
      const overlay = config.customFrame ? await loadImage(config.customFrame.data) : null;
      canvas = document.createElement('canvas');
      canvas.width = config.layout === 'strip' ? 480 : 720; canvas.height = canvas.width * g.height / g.width;
      const context = canvas.getContext('2d'), scale = canvas.width / g.width, positions = [0,0,0,0];
      let previousTime = -1;
      async function draw(sourceTime) {
        if (sourceTime < previousTime) positions.fill(0);
        previousTime = sourceTime;
        const images = await Promise.all(clips.map(async (clip,index) => {
          while (positions[index] + 1 < clip.length && clip[positions[index] + 1].time <= sourceTime) positions[index]++;
          if (cache[index]?.position === positions[index]) return cache[index].image;
          if (cache[index]) {
            cache[index].image.removeAttribute('src'); URL.revokeObjectURL(cache[index].url); urls.delete(cache[index].url);
          }
          const url = URL.createObjectURL(clip[positions[index]].blob), image = new Image(); urls.add(url);
          cache[index] = { position: positions[index], image, url }; image.src = url; await image.decode();
          return image;
        }));
        if (cancelled) throw new Error('영상 만들기가 중단됐어요.');
        context.setTransform(scale,0,0,scale,0,0); context.drawImage(base,0,0);
        images.forEach((image,index) => {
          const x = g.margin + index % g.columns * (g.photoWidth + g.gap);
          const y = g.margin + Math.floor(index / g.columns) * (g.photoHeight + g.gap);
          context.drawImage(image,x,y,g.photoWidth,g.photoHeight);
        });
        if (overlay) context.drawImage(overlay,0,0,g.width,g.height);
        // The static footer contains the date drawn above the custom overlay.
        context.drawImage(finalPaper,0,g.footerTop,g.width,g.height-g.footerTop,0,g.footerTop,g.width,g.height-g.footerTop);
      }
      await draw(0);
      encoderStream = canvas.captureStream(fps);
      recorder = new MediaRecorder(encoderStream,{mimeType,videoBitsPerSecond:2500000});
      const done = new Promise((resolve,reject) => {
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onstop = resolve; recorder.onerror = event => reject(event.error || new Error('영상 저장에 실패했어요.'));
      });
      done.catch(() => {}); recorder.start();
      const duration = shotSeconds / speed * repeats, count = Math.ceil(duration * fps), started = performance.now();
      for (let index = 0; index < count; index++) {
        if (cancelled || document.hidden) throw new Error('영상 만들기가 중단됐어요.');
        // Skip overdue frames rather than slowing the encoded playback down.
        index = Math.max(index,Math.min(count-1,Math.floor((performance.now()-started)*fps/1000)));
        await draw((index / fps * speed) % shotSeconds);
        onProgress((index+1)/count);
        await new Promise(resolve => setTimeout(resolve,Math.max(0,started+(index+1)*1000/fps-performance.now())));
      }
      if (recorder.state === 'recording') recorder.stop();
      await done;
      if (cancelled) throw new Error('영상 만들기가 중단됐어요.');
      const blob = new Blob(chunks,{type:mimeType.split(';')[0]});
      if (blob.size < 32) throw new Error('영상을 만들지 못했어요.');
      return blob;
    } finally {
      if (recorder?.state === 'recording') recorder.stop();
      encoderStream?.getTracks().forEach(track => track.stop());
      clearImages(); chunks.length = 0; clips.forEach(clip => { clip.length = 0; });
      if (canvas) canvas.width = 0;
      if (base) base.width = 0;
      if (finalPaper) finalPaper.width = 0;
    }
  }
  return { beginShot, endShot, finish, cancel };
}
