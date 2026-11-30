import { capture } from './camera.js';

// Sample five frames per second, then encode them at twenty fps: a real 4x
// video file, with no microphone or audio track at any point.
export function startTimelapse(video, ratio, mirror) {
  if (typeof window.MediaRecorder?.isTypeSupported !== 'function') return null;
  const mimeType = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm']
    .find(type => window.MediaRecorder?.isTypeSupported(type));
  if (!mimeType || !HTMLCanvasElement.prototype.captureStream) return null;
  let cancelled = false, sampling = false, recorder, encoderStream, failure;
  const frames = [];
  // H.264 hardware encoders need even output dimensions on some iPads.
  const width = Math.floor(Math.min(640, 720 * ratio) / 2) * 2;
  async function sample() {
    if (cancelled || sampling || frames.length >= 150) return;
    sampling = true;
    let canvas;
    try {
      canvas = capture(video, ratio, mirror, width);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .78));
      if (blob && !cancelled) frames.push(blob);
    } catch (error) { failure = error; }
    finally { if (canvas) canvas.width = 0; sampling = false; }
  }
  sample();
  const timer = setInterval(sample, 200);
  function cancel() {
    cancelled = true; clearInterval(timer); frames.length = 0;
    if (recorder?.state === 'recording') recorder.stop();
    encoderStream?.getTracks().forEach(track => track.stop());
  }
  async function finish() {
    clearInterval(timer);
    while (sampling) await new Promise(resolve => setTimeout(resolve, 10));
    if (cancelled || !frames.length) throw failure || new Error('영상을 만들지 못했어요.');
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = Math.round(width / ratio / 2) * 2;
    const context = canvas.getContext('2d');
    const chunks = [];
    let objectUrl;
    try {
      // Prime the canvas before starting so the encoded movie has no black lead-in.
      async function draw(blob) {
        objectUrl = URL.createObjectURL(blob);
        const image = new Image(); image.src = objectUrl; await image.decode();
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(objectUrl); objectUrl = null;
      }
      await draw(frames[0]);
      encoderStream = canvas.captureStream(20);
      recorder = new MediaRecorder(encoderStream, { mimeType, videoBitsPerSecond: 1500000 });
      const done = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onstop = resolve;
        recorder.onerror = event => reject(event.error || new Error('영상 저장에 실패했어요.'));
      });
      // Attach rejection handling immediately, including while frames are rendered.
      done.catch(() => {});
      recorder.start();
      const started = performance.now();
      for (let i = 0; i < frames.length; i++) {
        if (cancelled || document.hidden) throw new Error('영상 만들기가 중단됐어요.');
        await draw(frames[i]);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, started + (i + 1) * 50 - performance.now())));
      }
      if (recorder.state === 'recording') recorder.stop();
      await done;
      if (cancelled) throw new Error('영상 만들기가 중단됐어요.');
      const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
      if (blob.size < 32) throw new Error('영상을 만들지 못했어요.');
      return blob;
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (recorder?.state === 'recording') recorder.stop();
      encoderStream?.getTracks().forEach(track => track.stop());
      canvas.width = 0; frames.length = 0;
    }
  }
  return { finish, cancel };
}
