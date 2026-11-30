import { readSettings, writeSettings } from './storage.js';
import { warmCamera, startCamera, detachCamera, isCameraLive, keepAwake, capture } from './camera.js';
import { THEMES, geometry, compose, toBlob, loadImage, characterCount, truncate } from './compositor.js';
import { createHero } from './hero3d.js';
import { startTimelapse } from './timelapse.js';
import './viewport.js';

const $ = selector => document.querySelector(selector);
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
const defaults = { school: '', logo: null, customFrames: [], countdown: 5, mirror: true };
let settings = { ...defaults }, draft;
let session = { paired: false, ttlHours: 24, publicUrl: null };
let screen = 'welcome', designStep = 1, capturing = false, run = 0, previewVersion = 0;
let resultBlob, resultObjectUrl, uploadId, uploaded = false, uploading = false, toastTimer, audioContext, hero;
let timelapse, videoBlob, videoExpected = false, videoProcessing = false, videoUploading = false, videoUploaded = false, videoFailed = false;
let greetingTimer, greetingFade;
const greetings = ['잘 나왔나요 ?', '행복한 하루 되세요 !', '웃는 게 좋아요.'];
function animateGreeting(active) {
  clearInterval(greetingTimer); clearTimeout(greetingFade);
  const title = $('#result-greeting'); title.classList.remove('is-leaving');
  if (!active) return;
  let index = 0; title.textContent = greetings[0];
  greetingTimer = setInterval(() => {
    title.classList.add('is-leaving');
    greetingFade = setTimeout(() => { title.textContent = greetings[++index % greetings.length]; title.classList.remove('is-leaving'); }, 550);
  }, 4500);
}
const video = $('#camera-video');

function toast(message) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4500);
}
function showScreen(next) {
  if (screen !== next) run++;
  if (next !== 'camera') detachCamera(video);
  screen = next; document.body.dataset.screen = next;
  animateGreeting(next === 'result');
  document.querySelectorAll('main > .screen').forEach(section => { section.hidden = section.id !== `${next}-screen`; });
  document.querySelectorAll('[data-step]').forEach(item => {
    const active = item.dataset.step === next; item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
  });
  hero?.setActive(next === 'welcome' && !$('#settings-dialog').open);
  $('#settings-open').disabled = capturing;
}
function config(shots = []) {
  return { layout: state.layout, themeId: state.themeId, message: state.message, school: settings.school, logo: settings.logo, customFrame: settings.customFrames.find(frame => frame.id === state.customId), shots };
}
function freshState() { return { layout: 'strip', themeId: 'white', customId: null, message: '', shots: [] }; }
let state = freshState();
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
  state.message = field.value; $('#message-count').textContent = `${characterCount(field.value)} / 20`; updatePreview();
}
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
  $('#camera-error').hidden = true; $('#camera-retry').hidden = true; $('#camera-back').hidden = true;
  $('#countdown').textContent = ''; $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
  $('#camera-placeholder').hidden = false;
  $('#capture-title').innerHTML = '우리의 순간을<br>담고 있어요.';
  $('#capture-description').textContent = '다섯을 세면, 찰칵.';
  $('#shot-thumbnails').replaceChildren(...Array.from({ length: 4 }, (_,i) => { const div = document.createElement('div'); div.textContent = String(i+1); return div; }));
  $('#shot-thumbnails').dataset.filled = '0';
}
async function beginCapture() {
  if (capturing) return;
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  capturing = true; $('#settings-open').disabled = true; $('#message').blur(); state.shots = [];
  try {
    if (screen === 'design') {
      const transitionRun = run;
      $('#scene-transition').classList.add('active');
      await delay(300);
      if (transitionRun !== run || document.hidden) throw new Error('촬영이 중단됐어요. 다시 시도해 주세요.');
      showScreen('camera');
    }
    const id = ++run;
    resetCaptureUI();
    const frame = $('#camera-window');
    frame.classList.toggle('grid-crop', state.layout === 'grid'); frame.classList.toggle('unmirrored', !settings.mirror);
    frame.style.aspectRatio = String(geometry(state.layout).ratio);
    // Reveal the next screen only after the 300ms fade has reached pure black.
    $('#scene-transition').style.transition = 'none'; $('#scene-transition').classList.remove('active');
    void $('#scene-transition').offsetWidth; $('#scene-transition').style.removeProperty('transition');
    await startCamera(video); ensureRun(id);
    $('#camera-placeholder').hidden = true; frame.classList.add('is-intro');
    $('#camera-intro').hidden = false; $('#camera-intro').dataset.startedAt = String(performance.now());
    await delay(2000); ensureRun(id);
    $('#camera-intro').hidden = true; frame.classList.remove('is-intro');
    timelapse = startTimelapse(video, geometry(state.layout).ratio, settings.mirror);
    videoExpected = !!timelapse;
    for (let i = 0; i < 4; i++) {
      $('#capture-label').textContent = `${i+1} / 4`;
      $('#countdown').dataset.shot = String(i+1);
      for (let n = 5; n > 0; n--) {
        ensureRun(id); $('#countdown').textContent = String(n); await delay(1000);
      }
      ensureRun(id); $('#countdown').textContent = '';
      const shot = capture(video, geometry(state.layout).ratio, settings.mirror); state.shots.push(shot);
      const image = document.createElement('img'); image.alt = `${i+1}번째 촬영 사진`; image.src = shot.toDataURL('image/jpeg',.55);
      $('#shot-thumbnails').children[i].replaceChildren(image); $('#shot-thumbnails').dataset.filled = String(i+1);
      $('#flash').classList.remove('active'); void $('#flash').offsetWidth; $('#flash').classList.add('active');
      await delay(150);
    }
    ensureRun(id); $('#capture-title').textContent = '사진을 완성하고 있어요.';
    uploadId = crypto.randomUUID(); const movieId = uploadId;
    if (timelapse) {
      videoProcessing = true;
      timelapse.finish().then(blob => {
        if (uploadId !== movieId) return;
        videoBlob = blob; videoProcessing = false; updateVideoStatus(); uploadMovie();
      }).catch(() => {
        if (uploadId !== movieId) return;
        videoProcessing = false; videoFailed = true; updateVideoStatus(); uploadMovie();
      });
    }
    const canvas = await compose(config(state.shots),document.createElement('canvas'));
    const blob = await toBlob(canvas); ensureRun(id);
    resultBlob = blob; uploaded = false;
    if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl);
    resultObjectUrl = URL.createObjectURL(blob); $('#result-image').src = resultObjectUrl;
    $('#qr-image').hidden = true; $('#qr-placeholder').hidden = false;
    $('#upload-retry').hidden = true; $('#upload-status').textContent = '사진을 전송하고 있어요.';
    capturing = false; state.shots = []; showScreen('result'); updateVideoStatus(); await uploadResult();
  } catch (error) {
    timelapse?.cancel(); timelapse = null; videoProcessing = false;
    state.shots = []; $('#countdown').textContent = ''; $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
    if (screen === 'camera') {
      $('#camera-placeholder').hidden = true; $('#camera-error').textContent = error.message; $('#camera-error').hidden = false;
      $('#capture-title').textContent = '다시 준비해 볼까요?'; $('#capture-description').textContent = '설정과 카메라 권한을 확인해 주세요.';
      $('#camera-retry').hidden = false; $('#camera-back').hidden = false;
    } else toast(error.message);
  } finally { capturing = false; $('#settings-open').disabled = false; $('#scene-transition').classList.remove('active'); }
}
$('#design-next').addEventListener('click',beginCapture);
$('#camera-retry').addEventListener('click',beginCapture);
$('#camera-back').addEventListener('click', () => { if (!capturing) enterDesign(3); });

async function uploadResult() {
  if (uploading || !resultBlob || screen !== 'result') return;
  uploading = true; $('#upload-status').classList.remove('error'); $('#upload-status').textContent = '사진을 전송하고 있어요. 잠시만 기다려 주세요.'; $('#upload-retry').hidden = true;
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(),30000), expectedUploadId = uploadId;
  try {
    let result;
    if (session.uploadMode === 'blob') {
      const { uploadPhoto } = await import('./blob-upload.js'); result = await uploadPhoto(resultBlob,expectedUploadId,controller.signal,videoExpected);
    } else {
      const response = await fetch('/api/photos',{method:'POST',headers:{'Content-Type':'image/png','X-Upload-Id':expectedUploadId,'X-Expect-Video':videoExpected ? '1' : '0'},body:resultBlob,signal:controller.signal});
      result = await response.json();
      if (!response.ok) { if (response.status === 401) session.paired = false; throw new Error(result.error || '사진을 전송하지 못했어요.'); }
    }
    if (screen !== 'result' || expectedUploadId !== uploadId) return;
    // Decode inside the fixed cell before replacing its loading placeholder.
    $('#qr-image').src = result.qr; await $('#qr-image').decode();
    if (screen !== 'result' || expectedUploadId !== uploadId) return;
    $('#qr-image').hidden = false; $('#qr-placeholder').hidden = true; uploaded = true;
    $('#expiry-label').textContent = `${new Date(result.expiresAt).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}까지 저장 가능`;
    $('#upload-status').textContent = '';
    uploadMovie();
  } catch (error) {
    if (screen !== 'result' || expectedUploadId !== uploadId) return;
    $('#upload-status').classList.add('error');
    $('#upload-status').textContent = error.name === 'AbortError' ? '전송이 오래 걸려요. 사진을 유지하고 있으니 다시 시도해 주세요.' : `${error.message} 사진은 이 화면에 유지돼요.`;
    $('#upload-retry').hidden = false;
  } finally { clearTimeout(timeout); uploading = false; }
}
$('#upload-retry').addEventListener('click',uploadResult);
function updateVideoStatus() {
  $('#next-team').disabled = videoProcessing || videoUploading;
  $('#video-retry').hidden = true;
  $('#video-status').textContent = !videoExpected ? '이 브라우저에서는 사진만 제공돼요.' : videoProcessing ? '무음 4배속 영상을 만들고 있어요.' : videoUploaded ? '사진과 무음 영상이 준비됐어요.' : videoFailed ? '영상은 만들지 못했어요. 사진은 받을 수 있어요.' : '무음 영상을 전송하고 있어요.';
}
async function uploadMovie() {
  if (!uploaded || !videoExpected || videoProcessing || videoUploading || videoUploaded || screen !== 'result') return;
  const expectedId = uploadId, controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),60000);
  videoUploading = true; updateVideoStatus();
  try {
    if (videoFailed) {
      const response = await fetch('/api/videos/unavailable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uploadId:expectedId}),signal:controller.signal});
      if (!response.ok) throw new Error('영상 상태를 전송하지 못했어요.');
    } else if (session.uploadMode === 'blob') {
      const { uploadVideo } = await import('./blob-upload.js'); await uploadVideo(videoBlob,expectedId,controller.signal);
    } else {
      const response = await fetch('/api/videos',{method:'POST',headers:{'Content-Type':videoBlob.type,'X-Upload-Id':expectedId},body:videoBlob,signal:controller.signal});
      if (!response.ok) throw new Error('영상을 전송하지 못했어요.');
    }
    if (uploadId !== expectedId) return;
    videoUploaded = !videoFailed;
  } catch {
    if (uploadId !== expectedId) return;
    $('#video-status').textContent = '영상 전송이 끊겼어요. 다시 시도해 주세요.';
    $('#video-retry').hidden = false;
  } finally {
    clearTimeout(timeout);
    if (uploadId === expectedId) {
      videoUploading = false; $('#next-team').disabled = videoProcessing;
      if ($('#video-retry').hidden) updateVideoStatus();
    }
  }
}
$('#video-retry').addEventListener('click',uploadMovie);
$('#next-team').addEventListener('click', () => {
  if ((!uploaded || (videoExpected && !videoFailed && !videoUploaded)) && !window.confirm('아직 전송되지 않은 사진이나 영상이 있어요. 다음 팀으로 넘어가면 다시 전송할 수 없어요. 계속할까요?')) return;
  resetSession();
});
function resetSession() {
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  run++; state = freshState(); designStep = 1; previewVersion++;
  resultBlob = null; uploadId = null; uploaded = false;
  if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl); resultObjectUrl = null;
  $('#result-image').removeAttribute('src'); $('#qr-image').removeAttribute('src'); $('#next-team').disabled = false;
  $('#message').value = ''; $('#message-count').textContent = '0 / 20';
  showScreen('welcome');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capturing) run++;
  if (!document.hidden && screen === 'camera') keepAwake();
});
window.addEventListener('offline', () => toast('인터넷 연결이 끊겼어요. 촬영 결과는 유지돼요.'));
window.addEventListener('beforeunload', event => { if (capturing || (resultBlob && (!uploaded || videoProcessing || videoUploading || (videoExpected && !videoFailed && !videoUploaded)))) { event.preventDefault(); event.returnValue = ''; } });

function settingsTab(tab) {
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.setAttribute('aria-selected',String(button.dataset.settingsTab === tab)));
  document.querySelectorAll('[data-settings-panel]').forEach(panel => { panel.hidden = panel.dataset.settingsPanel !== tab; });
}
document.querySelectorAll('[data-settings-tab]').forEach(button => button.addEventListener('click', () => settingsTab(button.dataset.settingsTab)));
$('#settings-dialog').addEventListener('close', () => hero?.setActive(screen === 'welcome'));

// Operator settings are device-local. Pairing grants upload access with an HttpOnly cookie.
function refreshPairUI() {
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
  if (capturing) return;
  draft = structuredClone(settings);
  $('#setting-school').value = draft.school;
  $('#setting-mirror').value = String(draft.mirror);
  $('#booth-pin').value = '';
  $('#settings-error').hidden = true; $('#pair-error').hidden = true;
  $('#setting-logo').value = ''; $('#setting-frame').value = '';
  renderDraftAssets(); refreshPairUI();
  settingsTab('connection');
  hero?.setActive(false);
  $('#settings-dialog').showModal();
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
  const next = { ...draft, school: $('#setting-school').value.trim(), countdown: 5, mirror: $('#setting-mirror').value === 'true' };
  try {
    await writeSettings(next); settings = next;
    if (!settings.customFrames.some(item => item.id === state.customId)) state.customId = null;
    applyBranding(); renderFrames();
    if (screen === 'design') updatePreview();
    $('#settings-dialog').close(); toast('부스 설정을 저장했어요.');
  } catch { $('#settings-error').textContent = '설정을 저장하지 못했어요. 저장 공간을 확인하거나 프레임 수를 줄여 주세요.'; $('#settings-error').hidden = false; }
});

try { settings = { ...defaults, ...await readSettings() }; }
catch { toast('기기 저장 공간을 사용할 수 없어 기본 설정으로 시작해요.'); }
applyBranding();
try { await refreshSession(); }
catch { toast('사진 서버에 연결하지 못했어요. 운영 설정을 확인해 주세요.'); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

hero = createHero(document.querySelector('#hero-stage'));
hero.setActive(screen === 'welcome');
