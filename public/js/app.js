import { readSettings, writeSettings } from './storage.js';
import { warmCamera, startCamera, detachCamera, keepAwake, capture, prepareCameraEffects, setCameraFilter } from './camera.js';
import { FILTERS } from './camera-effects.js';
import { THEMES, geometry, compose, toBlob, loadImage, characterCount, truncate } from './compositor.js';
import { createHero } from './hero3d.js';
import { startTimelapse } from './timelapse.js';
import { createProcessing } from './processing.js';
import { createResultSession } from './result-session.js';
import './viewport.js';

const $ = selector => document.querySelector(selector);
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
const defaults = { school: '', logo: null, customFrames: [], countdown: 5, mirror: true, fillLight: false };
let settings = { ...defaults }, draft;
let session = { paired: false, ttlHours: 24, publicUrl: null };
let screen = 'welcome', designStep = 1, capturing = false, run = 0, previewVersion = 0;
let preparing = false, readyForCapture = false;
let previewTimer, idleTimer, idleDeadline = 0, shutterBuffer;
let resultBlob, resultObjectUrl, uploadId, uploaded = false, uploading = false, toastTimer, audioContext, hero;
let timelapse, videoBlob, videoExpected = false, videoProcessing = false, videoUploading = false, videoUploaded = false, videoFailed = false;
let videoSkipped = false, revealing = false, photoError = '', videoError = '';
const processing = createProcessing();
const resultSession = createResultSession(resetSession);
const video = $('#camera-video');

function toast(message) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4500);
}
function showScreen(next) {
  if (screen !== next) run++;
  if (next !== 'camera') detachCamera(video);
  screen = next; document.body.dataset.screen = next;
  if (next !== 'camera') delete document.body.dataset.captureState;
  if (next === 'result') resultSession.start(); else resultSession.stop();
  if (next !== 'processing') processing.stop();
  document.querySelectorAll('main > .screen').forEach(section => { section.hidden = section.id !== `${next}-screen`; });
  document.querySelectorAll('[data-step]').forEach(item => {
    const active = item.dataset.step === (next === 'processing' ? 'result' : next); item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
  });
  hero?.setActive(next === 'welcome' && !$('#settings-dialog').open);
  $('#settings-open').disabled = preparing || capturing || next === 'processing';
  syncIdle();
}
function config(shots = []) {
  return { layout: state.layout, themeId: state.themeId, message: state.message, school: settings.school, logo: settings.logo, customFrame: settings.customFrames.find(frame => frame.id === state.customId), capturedAt: state.capturedAt || Date.now(), shots };
}
function freshState() { return { layout: 'strip', themeId: 'white', customId: null, message: '', filterId: 'natural', capturedAt: null, shots: [] }; }
let state = freshState();
function fitCameraPreview() {
  if (screen !== 'camera') return;
  const main = document.querySelector('.camera-main'), controls = $('#capture-controls'), error = $('#camera-error');
  const height = Math.max(60, main.clientHeight - (controls.hidden ? 0 : controls.offsetHeight + 16) - (error.hidden ? 0 : error.offsetHeight + 14));
  const ratio = geometry(state.layout).ratio, width = Math.min(main.clientWidth, height * ratio);
  $('#camera-window').style.width = `${width}px`; $('#camera-window').style.height = `${width/ratio}px`;
}
const cameraResize = new ResizeObserver(fitCameraPreview);
for (const element of [document.querySelector('.camera-main'),$('#capture-controls'),$('#camera-error')]) cameraResize.observe(element);
function applyBranding() {
  for (const id of ['preview-ratio','message-preview-ratio']) $(`#${id}`).textContent = state.layout === 'strip' ? '1:3' : '2:3';
  document.querySelectorAll('[data-paper]').forEach(paper => paper.style.setProperty('--paper-aspect', state.layout === 'strip' ? '1 / 3' : '2 / 3'));
}
async function updatePreview() {
  const version = ++previewVersion;
  try {
    const canvas = await compose(config(), document.createElement('canvas'));
    if (version !== previewVersion) return;
    for (const id of ['design-preview','message-preview']) {
      const target = $(`#${id}`); target.width = canvas.width; target.height = canvas.height;
      target.getContext('2d').drawImage(canvas, 0, 0);
    }
  } catch (error) { toast(error.message); }
}
function renderFrames() {
  const container = $('#frame-options'); container.replaceChildren();
  const custom = settings.customFrames.filter(item => item.layout === state.layout);
  container.classList.toggle('has-many', custom.length > 2);
  for (const theme of THEMES) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option';
    const selected = !state.customId && theme.id === state.themeId;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
    const swatch = document.createElement('span'); swatch.className = 'frame-swatch'; swatch.style.setProperty('--swatch', theme.bg);
    const label = document.createElement('span'); label.textContent = theme.name;
    button.append(swatch, label);
    button.addEventListener('click', () => { state.themeId = theme.id; state.customId = null; renderFrames(); updatePreview(); });
    container.append(button);
  }
  for (const frame of custom) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option custom';
    button.classList.toggle('selected', state.customId === frame.id); button.setAttribute('aria-pressed', String(state.customId === frame.id));
    const image = document.createElement('img'); image.src = frame.data; image.alt = ''; image.className = 'frame-swatch';
    const label = document.createElement('span'); label.textContent = frame.name;
    button.append(image, label);
    button.addEventListener('click', () => { state.customId = frame.id; state.themeId = 'white'; renderFrames(); updatePreview(); });
    container.append(button);
  }
}
function updateLayoutButtons() {
  document.querySelectorAll('[data-layout]').forEach(button => {
    const selected = button.dataset.layout === state.layout;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
  });
}
function setDesignStep(step) {
  designStep = step; document.body.dataset.wizardStep = String(step);
  document.querySelectorAll('[data-design-step]').forEach(panel => { panel.hidden = Number(panel.dataset.designStep) !== step; });
  applyBranding(); renderFrames(); updateLayoutButtons(); updatePreview();
}
function enterDesign(step = 1) { showScreen('design'); setDesignStep(step); }
function unlockAudio() {
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    audioContext ||= new Context();
    const resumed = audioContext.resume(); resumed?.catch(() => {});
    const source = audioContext.createBufferSource(); source.buffer = audioContext.createBuffer(1,1,22050); source.connect(audioContext.destination); source.start();
  } catch { /* Unsupported audio must never block the photo booth. */ }
}
function playTone(freq, duration, volume = .045) {
  try {
    if (!audioContext || audioContext.state !== 'running') return;
    const tone = audioContext.createOscillator(), gain = audioContext.createGain(), now = audioContext.currentTime;
    tone.type = 'sine'; tone.frequency.value = freq;
    gain.gain.setValueAtTime(.0001,now); gain.gain.exponentialRampToValueAtTime(volume,now+.008);
    gain.gain.exponentialRampToValueAtTime(.0001,now+duration);
    tone.connect(gain); gain.connect(audioContext.destination); tone.start(now); tone.stop(now+duration);
    tone.onended = () => { tone.disconnect(); gain.disconnect(); };
  } catch { /* Audio never gates a capture. */ }
}
function playShutterSound() {
  try {
    if (!audioContext || audioContext.state !== 'running') return;
    shutterBuffer ||= audioContext.createBuffer(1,Math.ceil(audioContext.sampleRate*.08),audioContext.sampleRate);
    const data = shutterBuffer.getChannelData(0);
    for (let i=0;i<data.length;i++) data[i] = (Math.random()*2-1)*(1-i/data.length);
    const source = audioContext.createBufferSource(), gain = audioContext.createGain(), now = audioContext.currentTime;
    source.buffer = shutterBuffer; gain.gain.setValueAtTime(.045,now); gain.gain.exponentialRampToValueAtTime(.0001,now+.08);
    source.connect(gain); gain.connect(audioContext.destination); source.start(now); source.stop(now+.08);
    source.onended = () => { source.disconnect(); gain.disconnect(); };
    playTone(1320,.08,.025);
  } catch { /* Optional local shutter sound. */ }
}
function idleEligible() {
  return !preparing && !capturing && !document.querySelector('dialog[open]') && (screen === 'design' || (screen === 'camera' && readyForCapture));
}
function syncIdle(reset = true) {
  clearTimeout(idleTimer);
  if (!idleEligible()) { idleDeadline = 0; delete document.body.dataset.idleExpiresAt; return; }
  if (reset || !idleDeadline) idleDeadline = Date.now()+120000;
  document.body.dataset.idleExpiresAt = String(idleDeadline);
  const remaining = idleDeadline-Date.now();
  if (remaining <= 0) { resetSession(); return; }
  idleTimer = setTimeout(() => { if (idleEligible()) resetSession(); },remaining);
}
for (const name of ['pointerdown','keydown','input']) document.addEventListener(name,()=>syncIdle(),{passive:true});
function beginWelcome() {
  unlockAudio();
  warmCamera().catch(() => {});
  enterDesign(1);
}
// The whole idle screen, including blank edges, is the start target.
document.addEventListener('click', event => {
  if (screen !== 'welcome' || $('#settings-dialog').open || event.target.closest('#settings-open, #settings-dialog')) return;
  const sourceScreen = event.target.closest('.screen');
  if (sourceScreen && sourceScreen.id !== 'welcome-screen') return;
  beginWelcome();
});
$('#welcome-screen').addEventListener('keydown', event => {
  if (screen === 'welcome' && ['Enter',' '].includes(event.key) && !event.isComposing) { event.preventDefault(); beginWelcome(); }
});
document.querySelectorAll('[data-layout]').forEach(button => button.addEventListener('click', () => {
  state.layout = button.dataset.layout; state.customId = null; applyBranding(); updateLayoutButtons(); updatePreview();
}));
function updateMessage() {
  const field = $('#message'); if (characterCount(field.value) > 20) field.value = truncate(field.value,20);
  state.message = field.value; $('#message-count').textContent = `${characterCount(field.value)} / 20`;
  clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview,60);
}
document.querySelectorAll('.message-presets button').forEach(button=>button.addEventListener('click',()=>{ $('#message').value=button.textContent; updateMessage(); }));
$('#message').addEventListener('input', event => { if (!event.isComposing) updateMessage(); });
$('#message').addEventListener('compositionend', updateMessage);
$('#message').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); event.target.blur(); }
});
$('#design-home').addEventListener('click', resetSession);
$('#shape-next').addEventListener('click', () => setDesignStep(2));
$('#frame-back').addEventListener('click', () => setDesignStep(1));
$('#frame-next').addEventListener('click', () => setDesignStep(3));
$('#message-back').addEventListener('click', () => setDesignStep(2));
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
function ensureRun(id) {
  if (id !== run || document.hidden || screen !== 'camera') throw new Error('촬영이 중단됐어요. 다시 촬영하기를 눌러 네 장을 다시 찍어주세요.');
}
function resetCaptureUI() {
  document.body.dataset.captureState = 'preparing';
  $('#camera-error').hidden = true; $('#camera-retry').hidden = true; $('#camera-back').hidden = true;
  $('#countdown').textContent = ''; $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
  $('#camera-placeholder').hidden = false;
  $('#filter-controls').hidden = true; $('#capture-start').hidden = true; $('#capture-controls').hidden = true;
  $('#capture-label').hidden = true;
  $('#capture-abort').hidden = true; $('#capture-freeze').hidden = true;
  $('#capture-freeze').width = 0;
  document.querySelectorAll('.shot-dots i').forEach(dot=>delete dot.dataset.active);
}
function renderFilters(enabled = true) {
  $('#filter-options').replaceChildren(...FILTERS.map(filter => {
    const button = document.createElement('button'); button.type = 'button';
    const dot = document.createElement('span'); dot.className = 'filter-dot'; dot.setAttribute('aria-hidden','true');
    button.append(dot,document.createTextNode(filter.name));
    button.dataset.filter = filter.id; button.setAttribute('aria-pressed',String(state.filterId === filter.id));
    button.disabled = !enabled;
    button.addEventListener('click', () => {
      if (capturing || preparing) return;
      state.filterId = filter.id;
      try { setCameraFilter(filter.id); renderFilters(); }
      catch (error) { cameraFailure(error); }
    });
    return button;
  }));
}
function cameraFailure(error) {
  $('#scene-transition').classList.remove('active'); $('#scene-transition').style.removeProperty('transition-duration');
  capturing = false; timelapse?.cancel(); timelapse = null;
  state.shots.forEach(shot=>shot.width=0); state.shots=[];
  $('#settings-open').disabled = false;
  document.body.dataset.captureState = 'error';
  readyForCapture = false; $('#capture-start').hidden = true; $('#filter-controls').hidden = true;
  $('#capture-controls').hidden = false; $('#capture-label').hidden = true; $('#countdown').textContent = '';
  $('#camera-placeholder').hidden = true; $('#camera-error').textContent = error.message; $('#camera-error').hidden = false;
  $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
  $('#camera-retry').hidden = false; $('#camera-back').hidden = false;
  $('#capture-abort').hidden = true; $('#capture-freeze').hidden = true; $('#capture-freeze').width = 0;
  syncIdle();
  fitCameraPreview();
}
async function prepareCapture() {
  if (capturing || preparing) return;
  preparing = true; readyForCapture = false; $('#message').blur();
  try {
    if (screen === 'design') {
      const expected = run; $('#scene-transition').classList.add('active'); await delay(300);
      if (expected !== run || document.hidden) throw new Error('카메라 준비가 중단됐어요. 다시 시도해 주세요.');
      showScreen('camera');
    }
    const id = ++run; resetCaptureUI();
    const frame = $('#camera-window');
    frame.classList.toggle('grid-crop',state.layout === 'grid'); frame.classList.toggle('unmirrored',!settings.mirror);
    frame.style.aspectRatio = String(geometry(state.layout).ratio);
    $('#scene-transition').style.transition = 'none'; $('#scene-transition').classList.remove('active');
    void $('#scene-transition').offsetWidth; $('#scene-transition').style.removeProperty('transition');
    await startCamera(video); ensureRun(id);
    const canvas = document.createElement('canvas'); canvas.id = 'camera-filtered';
    $('#camera-filtered').replaceWith(canvas);
    const available = prepareCameraEffects(video,canvas,{ratio:geometry(state.layout).ratio,mirror:settings.mirror,filterId:state.filterId,onError:error => {
      if (screen === 'camera') { run++; cameraFailure(error); }
    }});
    renderFilters(available); $('#filter-note').hidden = available;
    $('#camera-placeholder').hidden = true; $('#filter-controls').hidden = false;
    $('#capture-controls').hidden = false; document.body.dataset.captureState = 'ready';
    $('#capture-start').hidden = false; $('#camera-back').hidden = false;
    readyForCapture = true;
    fitCameraPreview();
  } catch (error) { if (screen === 'camera') cameraFailure(error); else toast(error.message); }
  finally { preparing = false; syncIdle(); $('#settings-open').disabled = capturing || screen === 'processing'; $('#scene-transition').classList.remove('active'); }
}
async function beginCapture() {
  if (capturing || preparing || !readyForCapture) return;
  readyForCapture = false;
  unlockAudio();
  const id = ++run;
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = '';
  $('#processing-error').hidden = true; $('#processing-back').hidden = true;
  capturing = true; $('#settings-open').disabled = true; state.shots = []; state.capturedAt = null;
  syncIdle();
  try {
    $('#scene-transition').style.transitionDuration = '180ms'; $('#scene-transition').classList.add('active');
    await delay(180); ensureRun(id);
    document.body.dataset.captureState = 'intro'; $('#capture-controls').hidden = true;
    $('#filter-controls').hidden = true; $('#capture-start').hidden = true; $('#camera-back').hidden = true;
    $('#capture-abort').hidden = false; fitCameraPreview();
    const frame = $('#camera-window');
    ensureRun(id); frame.classList.add('is-intro');
    $('#camera-intro').hidden = false; $('#camera-intro').dataset.startedAt = String(performance.now());
    $('#scene-transition').classList.remove('active');
    await delay(2000); ensureRun(id);
    $('#camera-intro').hidden = true; frame.classList.remove('is-intro');
    document.body.dataset.captureState = 'capturing'; $('#capture-label').hidden = false;
    timelapse = startTimelapse(video, geometry(state.layout).ratio, settings.mirror);
    videoExpected = !!timelapse;
    for (let i = 0; i < 4; i++) {
      timelapse?.beginShot(i);
      $('#capture-progress').textContent = `${i+1} / 4`;
      document.querySelectorAll('.shot-dots i').forEach((dot,index)=>dot.dataset.active=String(index<=i));
      $('#countdown').dataset.shot = String(i+1);
      for (let n = 5; n > 0; n--) {
        ensureRun(id); $('#countdown').textContent = String(n);
        playTone(n>=4?660:880,n>=4?.07:.09); await delay(1000);
      }
      ensureRun(id); $('#countdown').textContent = '';
      if (i === 0) state.capturedAt = Date.now();
      const shot = capture(video, geometry(state.layout).ratio, settings.mirror); state.shots.push(shot);
      playShutterSound(); await timelapse?.endShot(shot); ensureRun(id);
      $('#flash').classList.remove('active'); void $('#flash').offsetWidth; $('#flash').classList.add('active');
      await delay(150);
      ensureRun(id);
      const freeze = $('#capture-freeze'); freeze.width = shot.width; freeze.height = shot.height;
      freeze.getContext('2d').drawImage(shot,0,0); freeze.hidden = false;
      await delay(700); ensureRun(id); freeze.hidden = true; freeze.width = 0;
    }
    ensureRun(id);
    uploadId = crypto.randomUUID(); const movieId = uploadId;
    const finalConfig = config(state.shots);
    capturing = false; showScreen('processing'); processing.start(videoExpected);
    const processingRun = run;
    const photoJob = compose(finalConfig,document.createElement('canvas')).then(toBlob);
    let movieJob = Promise.resolve();
    if (timelapse) {
      videoProcessing = true;
      movieJob = timelapse.finish(finalConfig, fraction => { if (uploadId === movieId) processing.update('encoding',fraction); }).then(blob => {
        if (uploadId !== movieId) return;
        videoBlob = blob; videoProcessing = false; processing.update('encoding',1); uploadMovie();
      }).catch(() => {
        if (uploadId !== movieId) return;
        videoProcessing = false; videoFailed = true; videoError = '영상을 만들지 못했어요. 사진은 받아갈 수 있어요.'; renderProcessingError();
      });
    }
    Promise.allSettled([photoJob,movieJob]).then(() => finalConfig.shots.forEach(shot => { shot.width = 0; }));
    const blob = await photoJob;
    if (processingRun !== run || screen !== 'processing') return;
    processing.update('composition',1);
    resultBlob = blob; uploaded = false;
    if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl);
    resultObjectUrl = URL.createObjectURL(blob); $('#result-image').src = resultObjectUrl;
    $('#qr-image').hidden = true; $('#qr-placeholder').hidden = false;
    $('#upload-retry').hidden = true;
    state.shots = []; await uploadResult();
  } catch (error) {
    if (id !== run && !(screen === 'processing' && run === id+1)) return;
    timelapse?.cancel(); timelapse = null; videoProcessing = false;
    if (screen === 'camera') state.shots.forEach(shot => { shot.width = 0; });
    state.shots = []; $('#countdown').textContent = ''; $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
    if (screen === 'camera') cameraFailure(error);
    else if (screen === 'processing') {
      uploadId = null; photoError = error.message; renderProcessingError();
      $('#upload-retry').hidden = true; $('#photo-only').hidden = true; $('#processing-back').hidden = false;
    } else toast(error.message);
  } finally {
    if (id === run || (screen === 'processing' && run === id+1)) {
      capturing = false; syncIdle(); $('#settings-open').disabled = screen === 'processing';
      $('#scene-transition').classList.remove('active'); $('#scene-transition').style.removeProperty('transition-duration');
    }
  }
}
async function abortCapture() {
  if (screen !== 'camera' || !capturing) return;
  ++run; capturing = false; readyForCapture = false;
  timelapse?.cancel(); timelapse = null;
  state.shots.forEach(shot=>shot.width=0); state.shots=[];
  $('#capture-freeze').hidden=true; $('#capture-freeze').width=0;
  $('#scene-transition').classList.remove('active'); $('#scene-transition').style.removeProperty('transition-duration');
  await prepareCapture();
}
$('#capture-abort').addEventListener('click',abortCapture);
document.addEventListener('keydown',event=>{
  if (event.isComposing || event.keyCode===229 || event.repeat || event.target.closest?.('input,select,textarea,[contenteditable="true"]') || document.querySelector('dialog[open]')) return;
  if (screen !== 'camera') return;
  if (capturing && event.key==='Escape') { event.preventDefault(); abortCapture(); }
  else if (readyForCapture && [' ','Enter','ArrowLeft','ArrowRight'].includes(event.key)) {
    event.preventDefault();
    if (event.key===' ' || event.key==='Enter') beginCapture();
    else {
      const index=FILTERS.findIndex(filter=>filter.id===state.filterId), next=(index+(event.key==='ArrowRight'?1:-1)+FILTERS.length)%FILTERS.length;
      $('#filter-options').querySelector(`[data-filter="${FILTERS[next].id}"]`)?.click();
    }
  }
});
$('#design-next').addEventListener('click',prepareCapture);
$('#camera-retry').addEventListener('click',prepareCapture);
$('#capture-start').addEventListener('click',beginCapture);
$('#camera-back').addEventListener('click', () => { if (!capturing && !preparing) { readyForCapture = false; enterDesign(3); } });

async function uploadResult() {
  if (uploading || !resultBlob || screen !== 'processing') return;
  uploading = true; photoError = ''; renderProcessingError();
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(),30000), expectedUploadId = uploadId;
  try {
    let result;
    if (session.uploadMode === 'blob') {
      const { uploadPhoto } = await import('./blob-upload.js');
      result = await uploadPhoto(resultBlob,expectedUploadId,controller.signal,videoExpected, fraction => { if (uploadId === expectedUploadId) processing.update('photo',fraction); });
    } else {
      const response = await fetch('/api/photos',{method:'POST',headers:{'Content-Type':'image/png','X-Upload-Id':expectedUploadId,'X-Expect-Video':videoExpected ? '1' : '0'},body:resultBlob,signal:controller.signal});
      result = await response.json();
      if (!response.ok) { if (response.status === 401) session.paired = false; throw new Error(result.error || '사진을 전송하지 못했어요.'); }
    }
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    // Prepare the final QR offscreen; reveal it only after both files are ready.
    $('#qr-image').src = result.qr; await $('#qr-image').decode();
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    $('#qr-image').hidden = false; $('#qr-placeholder').hidden = true; uploaded = true;
    $('#expiry-label').textContent = `${new Date(result.expiresAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}까지 저장 가능`;
    processing.update('photo',1); uploadMovie(); revealResultWhenReady();
  } catch (error) {
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    photoError = error.name === 'AbortError' ? '전송이 오래 걸려요. 사진을 유지하고 있으니 다시 시도해 주세요.' : `${error.message} 사진은 유지돼요.`;
  } finally {
    clearTimeout(timeout);
    if (expectedUploadId === uploadId) { uploading = false; renderProcessingError(); }
  }
}
$('#upload-retry').addEventListener('click',uploadResult);
function renderProcessingError() {
  if (screen !== 'processing') return;
  $('#processing-error').hidden = !photoError && !videoError;
  $('#processing-error-message').textContent = photoError || videoError;
  $('#upload-retry').hidden = !photoError || uploading;
  $('#video-retry').hidden = !!photoError || !videoError || !videoBlob || videoUploading;
  $('#photo-only').hidden = !!photoError || !videoError || !uploaded || videoUploading;
}
async function revealResultWhenReady() {
  if (screen !== 'processing' || revealing || !uploaded || (videoExpected && !videoUploaded && !videoSkipped)) return;
  revealing = true; const expectedId = uploadId;
  $('#processing-error').hidden = true; processing.complete();
  await delay(400);
  if (uploadId === expectedId && screen === 'processing') {
    $('#result-ready-note').textContent = videoExpected && !videoSkipped ? '사진과 타임랩스 영상이 함께 준비됐어요.' : '사진이 준비됐어요.';
    showScreen('result');
  }
}
async function uploadMovie() {
  if (!uploaded || !videoExpected || !videoBlob || videoProcessing || videoUploading || videoUploaded || videoSkipped || screen !== 'processing') return;
  const expectedId = uploadId, controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),60000);
  videoUploading = true; videoError = ''; renderProcessingError();
  try {
    if (session.uploadMode === 'blob') {
      const { uploadVideo } = await import('./blob-upload.js');
      await uploadVideo(videoBlob,expectedId,controller.signal, fraction => { if (uploadId === expectedId) processing.update('video',fraction); });
    } else {
      const response = await fetch('/api/videos',{method:'POST',headers:{'Content-Type':videoBlob.type,'X-Upload-Id':expectedId},body:videoBlob,signal:controller.signal});
      if (!response.ok) throw new Error('영상을 전송하지 못했어요.');
    }
    if (uploadId !== expectedId) return;
    videoUploaded = true; processing.update('video',1); revealResultWhenReady();
  } catch {
    if (uploadId !== expectedId) return;
    videoError = '영상 전송이 끊겼어요. 다시 시도해 주세요.';
  } finally {
    clearTimeout(timeout);
    if (uploadId === expectedId) {
      videoUploading = false; renderProcessingError();
    }
  }
}
$('#video-retry').addEventListener('click',uploadMovie);
$('#photo-only').addEventListener('click', async () => {
  const expectedId = uploadId;
  $('#photo-only').disabled = true;
  try {
    const response = await fetch('/api/videos/unavailable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uploadId:expectedId}),signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error();
    if (expectedId !== uploadId) return;
    videoSkipped = true; videoError = ''; revealResultWhenReady();
  } catch { videoError = '전송 상태를 확인하지 못했어요. 다시 눌러 주세요.'; renderProcessingError(); }
  finally { $('#photo-only').disabled = false; }
});
$('#processing-back').addEventListener('click', () => {
  timelapse?.cancel(); timelapse = null; uploadId = null; resultBlob = null;
  videoProcessing = false; enterDesign(3);
});
$('#next-team').addEventListener('click', () => {
  resetSession();
});
function resetSession() {
  clearTimeout(previewTimer); clearTimeout(idleTimer); idleDeadline=0;
  readyForCapture = false;
  if ($('#frame-guide-dialog').open) $('#frame-guide-dialog').close();
  if ($('#settings-dialog').open) $('#settings-dialog').close();
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = ''; uploading = false;
  run++; state = freshState(); designStep = 1; previewVersion++;
  resultBlob = null; uploadId = null; uploaded = false;
  if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl); resultObjectUrl = null;
  $('#result-image').removeAttribute('src'); $('#qr-image').removeAttribute('src'); $('#next-team').disabled = false;
  $('#capture-freeze').hidden=true; $('#capture-freeze').width=0; $('#capture-abort').hidden=true;
  $('#message').value = ''; $('#message-count').textContent = '0 / 20';
  showScreen('welcome');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capturing) run++;
  if (!document.hidden && screen === 'camera') keepAwake();
  if (!document.hidden) syncIdle(false);
});
window.addEventListener('offline', () => toast('인터넷 연결이 끊겼어요. 촬영 결과는 유지돼요.'));
window.addEventListener('beforeunload', event => { if (capturing || screen === 'processing') { event.preventDefault(); event.returnValue = ''; } });

function settingsTab(tab) {
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.setAttribute('aria-selected',String(button.dataset.settingsTab === tab)));
  document.querySelectorAll('[data-settings-panel]').forEach(panel => { panel.hidden = panel.dataset.settingsPanel !== tab; });
}
document.querySelectorAll('[data-settings-tab]').forEach(button => button.addEventListener('click', () => settingsTab(button.dataset.settingsTab)));
$('#settings-dialog').addEventListener('close', () => { hero?.setActive(screen === 'welcome'); syncIdle(); });
$('#frame-guide-dialog').addEventListener('close',()=>syncIdle());
$('#result-extend').addEventListener('click',()=>resultSession.extend());

// Operator settings are device-local. Pairing grants upload access with an HttpOnly cookie.
function refreshPairUI() {
  $('.unpaired-dot').hidden = session.paired;
  $('#pair-status').textContent = session.paired ? '이 기기는 촬영 부스로 연결되어 있어요.' : '서버의 운영 PIN을 입력하면 사진 전송을 사용할 수 있어요.';
  $('#booth-pin').hidden = session.paired; $('#pair-button').hidden = session.paired; $('#unpair-button').hidden = !session.paired;
}
async function refreshSession() {
  const response = await fetch('/api/session', { cache: 'no-store' });
  if (!response.ok) throw new Error('사진 서버에 연결하지 못했어요.');
  session = await response.json(); refreshPairUI();
}
function renderDraftAssets() {
  if (draft.logo) { $('#logo-preview').src = draft.logo; $('#logo-preview').hidden = false; }
  else { $('#logo-preview').removeAttribute('src'); $('#logo-preview').hidden = true; }
  const list = $('#custom-frame-list'); list.replaceChildren();
  for (const frame of draft.customFrames) {
    const chip = document.createElement('span'); chip.className = 'custom-frame-chip';
    const label = document.createElement('span'); label.textContent = `${frame.name} · ${frame.layout === 'strip' ? '세로' : '모아'}`;
    const button = document.createElement('button'); button.type = 'button'; button.innerHTML = CLOSE_ICON; button.setAttribute('aria-label', `${frame.name} 프레임 삭제`);
    button.addEventListener('click', () => { draft.customFrames = draft.customFrames.filter(item => item.id !== frame.id); renderDraftAssets(); });
    chip.append(label, button); list.append(chip);
  }
}
function openSettings() {
  if (capturing || preparing || screen === 'processing') return;
  draft = structuredClone(settings);
  $('#setting-school').value = draft.school;
  $('#setting-mirror').value = String(draft.mirror);
  $('#setting-fill-light').value = String(!!draft.fillLight);
  $('#booth-pin').value = '';
  $('#settings-error').hidden = true; $('#pair-error').hidden = true;
  $('#setting-logo').value = ''; $('#setting-frame').value = '';
  renderDraftAssets(); refreshPairUI();
  settingsTab('connection');
  hero?.setActive(false);
  $('#settings-dialog').showModal();
  syncIdle();
  $('#settings-title').focus({preventScroll:true});
  refreshSession().catch(error => { $('#pair-status').textContent = error.message; });
}
let settingsTaps = 0, lastSettingsTap = 0;
$('#settings-open').addEventListener('click', () => {
  const now = performance.now();
  settingsTaps = now - lastSettingsTap <= 1800 ? settingsTaps + 1 : 1; lastSettingsTap = now;
  if (settingsTaps >= 5) { settingsTaps = 0; openSettings(); }
});
document.addEventListener('click', event => {
  if (!event.target.closest('#settings-open')) settingsTaps = 0;
});
$('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
document.querySelectorAll('[data-guide-layout]').forEach(button => button.addEventListener('click', () => {
  const layout = button.dataset.guideLayout;
  $('#frame-guide-title').textContent = layout === 'strip' ? '세로 프레임 · 600×1800' : '모아 프레임 · 1200×1800';
  $('#frame-guide-image').src = `/templates/${layout}-frame.svg`;
  $('#frame-guide-dialog').showModal();
  $('#frame-guide-title').focus({preventScroll:true});
}));
for (const id of ['frame-guide-close','frame-guide-back']) $(`#${id}`).addEventListener('click', () => $('#frame-guide-dialog').close());
$('#pair-button').addEventListener('click', async () => {
  $('#pair-button').disabled = true; $('#pair-error').hidden = true;
  try {
    const response = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: $('#booth-pin').value }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '기기 연결에 실패했어요.');
    await refreshSession();
    if (!session.paired) throw new Error('기기 연결을 유지하지 못했어요. HTTPS와 쿠키 설정을 확인해 주세요.');
    $('#booth-pin').value = ''; toast('촬영 기기가 연결됐어요.');
  } catch (error) { $('#pair-error').textContent = error.message; $('#pair-error').hidden = false; }
  finally { $('#pair-button').disabled = false; }
});
$('#unpair-button').addEventListener('click', async () => {
  try { const response = await fetch('/api/unpair', { method: 'POST' }); if (!response.ok) throw new Error(); session.paired = false; refreshPairUI(); toast('기기 연결을 해제했어요.'); }
  catch { toast('기기 연결을 해제하지 못했어요. 인터넷을 확인해 주세요.'); }
});
async function readFileData(file, limit) {
  if (file.size > limit) throw new Error(`파일이 너무 커요. 최대 ${limit / 1024 / 1024}MB까지 등록할 수 있어요.`);
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('파일을 읽지 못했어요.')); reader.readAsDataURL(file); });
}
$('#setting-logo').addEventListener('change', async event => {
  const file = event.target.files[0]; if (!file) return;
  try {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('PNG·JPG·WebP 이미지를 선택해 주세요.');
    const data = await readFileData(file, 2 * 1024 * 1024);
    const image = await loadImage(data);
    if (image.naturalWidth * image.naturalHeight > 16000000) throw new Error('로고 이미지가 너무 커요. 총 1600만 픽셀 이하로 줄여 주세요.');
    // Normalize the logo to a small raster to keep memory and settings size bounded.
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 600 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    draft.logo = canvas.toDataURL('image/png'); renderDraftAssets();
  } catch (error) { toast(error.message); }
  event.target.value = '';
});
$('#logo-remove').addEventListener('click', () => { draft.logo = null; renderDraftAssets(); });
$('#setting-frame').addEventListener('change', async event => {
  try {
    const layout = $('#setting-frame-layout').value;
    for (const file of event.target.files) {
      if (draft.customFrames.length >= 12) throw new Error('프레임은 최대 12개까지 등록할 수 있어요.');
      if (file.type !== 'image/png') throw new Error('프레임은 투명 배경 PNG로 등록해 주세요.');
      const data = await readFileData(file, 4 * 1024 * 1024);
      const image = await loadImage(data); const g = geometry(layout);
      if (image.naturalWidth !== g.width || image.naturalHeight !== g.height) throw new Error(`${file.name}: ${g.width}×${g.height}px 크기로 만들어 주세요.`);
      draft.customFrames.push({ id: crypto.randomUUID(), name: truncate(file.name.replace(/\.png$/i, ''), 16), layout, data });
    }
    renderDraftAssets();
  } catch (error) { renderDraftAssets(); toast(error.message); }
  event.target.value = '';
});
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  // Enter in the PIN field pairs, rather than silently closing the form.
  if (document.activeElement === $('#booth-pin')) { $('#pair-button').click(); return; }
  const next = { ...draft, school: $('#setting-school').value.trim().replace(/^haegang high school$/i,'Haegang High School'), countdown: 5, mirror: $('#setting-mirror').value === 'true', fillLight: $('#setting-fill-light').value === 'true' };
  try {
    await writeSettings(next); settings = next;
    document.body.dataset.fillLight = String(!!settings.fillLight);
    if (!settings.customFrames.some(item => item.id === state.customId)) state.customId = null;
    applyBranding(); renderFrames();
    if (screen === 'design') updatePreview();
    $('#settings-dialog').close(); toast('부스 설정을 저장했어요.');
    if (screen === 'camera' && !capturing) prepareCapture();
  } catch { $('#settings-error').textContent = '설정을 저장하지 못했어요. 저장 공간을 확인하거나 프레임 수를 줄여 주세요.'; $('#settings-error').hidden = false; }
});

try { settings = { ...defaults, ...await readSettings() }; }
catch { toast('기기 저장 공간을 사용할 수 없어 기본 설정으로 시작해요.'); }
settings.school = String(settings.school || '').replace(/^haegang high school$/i,'Haegang High School');
document.body.dataset.fillLight = String(!!settings.fillLight);
applyBranding();
try { await refreshSession(); }
catch { toast('사진 서버에 연결하지 못했어요. 운영 설정을 확인해 주세요.'); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

$('#app-update').addEventListener('click',async()=>{
  const button=$('#app-update'); button.disabled=true;
  try {
    if ('serviceWorker' in navigator) {
      const registration=await navigator.serviceWorker.getRegistration();
      if (registration) {
        await registration.update();
        const installing=registration.installing;
        if (installing && !['installed','redundant'].includes(installing.state)) await new Promise(resolve=>{
          const timer=setTimeout(done,15000);
          function done(){clearTimeout(timer);installing.removeEventListener('statechange',changed);resolve();}
          function changed(){if(['installed','redundant'].includes(installing.state))done();}
          installing.addEventListener('statechange',changed); changed();
        });
        if (installing && !['installed','activated','redundant'].includes(installing.state) && !registration.waiting) throw new Error('Update is still installing');
        if (registration.waiting) await new Promise(resolve=>{
          const timer=setTimeout(done,5000);
          function done(){clearTimeout(timer);navigator.serviceWorker.removeEventListener('controllerchange',done);resolve();}
          navigator.serviceWorker.addEventListener('controllerchange',done);
          registration.waiting.postMessage({type:'SKIP_WAITING'});
        });
      }
    }
    location.reload();
  } catch { toast('앱을 최신화하지 못했어요. 인터넷 연결을 확인해 주세요.'); button.disabled=false; }
});

hero = createHero(document.querySelector('#hero-stage'));
hero.setActive(screen === 'welcome');
