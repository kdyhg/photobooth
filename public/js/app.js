import { readSettings, writeSettings } from './storage.js';
import { startCamera, stopCamera, isCameraLive, keepAwake, capture } from './camera.js';
import { THEMES, DEFAULT_MESSAGE, geometry, compose, toBlob, loadImage, characterCount, truncate } from './compositor.js';

const $ = selector => document.querySelector(selector);
const defaults = { school: '', logo: null, customFrames: [], countdown: 3, mirror: true };
let settings = { ...defaults };
let draft;
let session = { paired: false, ttlHours: 24, publicUrl: null };
let screen = 'welcome';
let state = { layout: 'strip', themeId: 'white', customId: null, message: '', shots: [] };
let capturing = false;
let cameraConnecting = false;
let run = 0;
let previewVersion = 0;
let resultBlob;
let resultObjectUrl;
let uploadId;
let uploaded = false;
let uploading = false;
let toastTimer;
const video = $('#camera-video');

function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4500);
}
function showScreen(next) {
  if (next !== 'camera') { run++; stopCamera(video); }
  screen = next;
  document.querySelectorAll('main > .screen').forEach(section => { section.hidden = section.id !== `${next}-screen`; });
  document.querySelectorAll('[data-step]').forEach(item => item.classList.toggle('active', item.dataset.step === next));
  $('#settings-open').disabled = capturing;
}
function config(shots = []) {
  return { layout: state.layout, themeId: state.themeId, message: state.message, school: settings.school, logo: settings.logo, customFrame: settings.customFrames.find(frame => frame.id === state.customId), shots };
}
function applyBranding() {
  $('#school-label').textContent = settings.school || '함께라서 더 좋은 오늘';
  $('#preview-ratio').textContent = state.layout === 'strip' ? '1:3' : '2:3';
}
async function updatePreview() {
  const version = ++previewVersion;
  try {
    const canvas = await compose(config(), document.createElement('canvas'));
    if (version !== previewVersion) return;
    const target = $('#design-preview');
    target.width = canvas.width; target.height = canvas.height;
    target.getContext('2d').drawImage(canvas, 0, 0);
  } catch (error) { toast(error.message); }
}
function renderFrames() {
  const container = $('#frame-options');
  container.replaceChildren();
  for (const theme of THEMES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'frame-option';
    const selected = !state.customId && theme.id === state.themeId;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
    const swatch = document.createElement('span'); swatch.className = 'frame-swatch'; swatch.style.setProperty('--swatch', theme.bg);
    const label = document.createElement('span'); label.textContent = theme.name;
    button.append(swatch, label);
    button.addEventListener('click', () => { state.themeId = theme.id; state.customId = null; renderFrames(); updatePreview(); });
    container.append(button);
  }
  for (const frame of settings.customFrames.filter(item => item.layout === state.layout)) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option custom';
    button.classList.toggle('selected', state.customId === frame.id);
    button.setAttribute('aria-pressed', String(state.customId === frame.id));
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
function enterDesign() { showScreen('design'); applyBranding(); renderFrames(); updateLayoutButtons(); updatePreview(); }
document.querySelectorAll('[data-layout]').forEach(button => button.addEventListener('click', () => {
  state.layout = button.dataset.layout; state.customId = null;
  applyBranding(); updateLayoutButtons(); renderFrames(); updatePreview();
}));
function updateMessage() {
  const field = $('#message');
  if (characterCount(field.value) > 20) field.value = truncate(field.value, 20);
  state.message = field.value;
  $('#message-count').textContent = `${characterCount(field.value)} / 20`;
  updatePreview();
}
$('#message').addEventListener('input', event => { if (!event.isComposing) updateMessage(); });
$('#message').addEventListener('compositionend', updateMessage);
$('#message').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); event.target.blur(); } });
$('#welcome-start').addEventListener('click', () => {
  if (!session.paired) { toast('처음에는 운영 설정에서 촬영 기기를 연결해 주세요.'); openSettings(); return; }
  enterDesign();
});
$('#design-back').addEventListener('click', () => resetSession());
$('#design-next').addEventListener('click', async () => {
  $('#message').blur();
  showScreen('camera'); resetCaptureUI();
  const g = geometry(state.layout);
  $('#camera-window').classList.toggle('grid-crop', state.layout === 'grid');
  $('#camera-window').classList.toggle('unmirrored', !settings.mirror);
  $('#camera-window').style.aspectRatio = String(g.ratio);
  await connectCamera();
});
function resetCaptureUI() {
  $('#capture-title').textContent = '준비됐나요?';
  $('#capture-description').textContent = '시작을 누르면 네 장을 연속으로 찍어요.';
  $('#capture-label').textContent = '포즈를 준비해 주세요';
  $('#countdown').textContent = '';
  $('#camera-error').hidden = true;
  $('#capture-start').hidden = false; $('#capture-start').disabled = true;
  $('#camera-retry').hidden = true; $('#camera-back').disabled = false;
  $('#camera-placeholder').hidden = false;
  $('#shot-thumbnails').replaceChildren(...Array.from({ length: 4 }, (_, i) => { const div = document.createElement('div'); div.textContent = String(i + 1); return div; }));
}
async function connectCamera() {
  if (cameraConnecting) return;
  cameraConnecting = true;
  $('#capture-start').disabled = true;
  $('#camera-retry').disabled = true;
  $('#camera-error').hidden = true;
  try {
    await startCamera(video);
    if (screen !== 'camera') { stopCamera(video); return; }
    $('#camera-placeholder').hidden = true;
    $('#capture-start').disabled = false;
    $('#camera-retry').hidden = true;
  } catch (error) {
    if (screen !== 'camera') return;
    $('#camera-error').textContent = error.message;
    $('#camera-error').hidden = false;
    $('#camera-retry').hidden = false;
  } finally { cameraConnecting = false; $('#camera-retry').disabled = false; }
}
$('#camera-retry').addEventListener('click', connectCamera);
$('#camera-back').addEventListener('click', () => { if (!capturing) enterDesign(); });
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function ensureRun(id) { if (id !== run || document.hidden || screen !== 'camera') throw new Error('촬영이 중단됐어요. 시작 버튼을 눌러 네 장을 다시 찍어주세요.'); }
$('#capture-start').addEventListener('click', async () => {
  if (capturing || !isCameraLive(video)) return;
  capturing = true; state.shots = [];
  const currentRun = ++run;
  resetCaptureUI(); $('#camera-placeholder').hidden = true;
  $('#capture-start').disabled = true; $('#camera-back').disabled = true; $('#settings-open').disabled = true;
  $('#capture-title').textContent = '지금, 우리답게!';
  $('#capture-description').textContent = '숫자가 끝나면 찰칵. 다음 포즈도 준비해요.';
  $('#camera-guide').textContent = '잠깐! 촬영 중에는 이 화면을 유지해 주세요';
  try {
    for (let i = 0; i < 4; i++) {
      $('#capture-label').textContent = `${i + 1} / 4 번째 사진`;
      for (let n = Number(settings.countdown); n > 0; n--) {
        ensureRun(currentRun);
        $('#countdown').textContent = String(n);
        await delay(1000);
      }
      ensureRun(currentRun);
      $('#countdown').textContent = '';
      const shot = capture(video, geometry(state.layout).ratio, settings.mirror);
      state.shots.push(shot);
      const thumb = document.createElement('img'); thumb.alt = `${i + 1}번째 촬영 사진`; thumb.src = shot.toDataURL('image/jpeg', .55);
      $('#shot-thumbnails').children[i].replaceChildren(thumb);
      $('#flash').classList.remove('active'); void $('#flash').offsetWidth; $('#flash').classList.add('active');
      await delay(350);
    }
    ensureRun(currentRun);
    $('#capture-title').textContent = '사진을 완성하고 있어요';
    const canvas = await compose(config(state.shots), document.createElement('canvas'));
    const blob = await toBlob(canvas);
    ensureRun(currentRun);
    resultBlob = blob; uploadId = crypto.randomUUID(); uploaded = false;
    if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl);
    resultObjectUrl = URL.createObjectURL(blob);
    $('#result-image').src = resultObjectUrl;
    $('#local-download').href = resultObjectUrl;
    $('#qr-area').hidden = true; $('#upload-status').hidden = false;
    capturing = false; showScreen('result');
    // Captured originals stay on the device only; release them once composed.
    state.shots = [];
    await uploadResult();
  } catch (error) {
    state.shots = [];
    $('#countdown').textContent = '';
    $('#camera-error').textContent = error.message; $('#camera-error').hidden = false;
    $('#capture-title').textContent = '다시 준비해 볼까요?';
    $('#capture-start').disabled = !isCameraLive(video);
    $('#camera-retry').hidden = isCameraLive(video);
  } finally {
    capturing = false; $('#camera-back').disabled = false; $('#settings-open').disabled = false;
    $('#camera-guide').textContent = '화면에 보이는 영역 그대로 찍혀요';
  }
});
async function uploadResult() {
  if (uploading || !resultBlob || screen !== 'result') return;
  uploading = true;
  $('#upload-status').hidden = false; $('#upload-status').classList.remove('error');
  $('#upload-status').textContent = '사진을 전송하고 있어요. 잠시만 기다려 주세요.';
  $('#upload-retry').hidden = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  const expectedUploadId = uploadId;
  try {
    let result;
    if (session.uploadMode === 'blob') {
      const { uploadPhoto } = await import('./blob-upload.js');
      result = await uploadPhoto(resultBlob, expectedUploadId, controller.signal);
    } else {
      const response = await fetch('/api/photos', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Upload-Id': expectedUploadId }, body: resultBlob, signal: controller.signal });
      result = await response.json();
      if (!response.ok) { if (response.status === 401) session.paired = false; throw new Error(result.error || '사진을 전송하지 못했어요.'); }
    }
    if (screen !== 'result' || expectedUploadId !== uploadId) return;
    $('#qr-image').src = result.qr;
    $('#expiry-label').textContent = `${new Date(result.expiresAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}까지 저장 가능`;
    $('#qr-area').hidden = false; $('#upload-status').hidden = true; uploaded = true;
    $('#connection-label').textContent = '사진을 휴대폰으로 받아가세요';
  } catch (error) {
    if (screen !== 'result' || expectedUploadId !== uploadId) return;
    $('#upload-status').classList.add('error');
    $('#upload-status').textContent = error.name === 'AbortError' ? '전송이 오래 걸리고 있어요. 사진은 유지되어 있으니 다시 시도해 주세요.' : `${error.message} 사진은 이 화면에 유지돼요.`;
    $('#upload-retry').hidden = false;
  } finally { clearTimeout(timeout); uploading = false; }
}
$('#upload-retry').addEventListener('click', uploadResult);
$('#next-team').addEventListener('click', () => {
  if (!uploaded && !window.confirm('아직 QR코드로 전달하지 못했어요. 이 아이패드에 사진을 저장했나요? 다음 팀으로 넘어가면 현재 사진이 지워져요.')) return;
  resetSession();
});
function resetSession() {
  run++;
  state = { layout: 'strip', themeId: 'white', customId: null, message: '', shots: [] };
  resultBlob = null; uploadId = null; uploaded = false;
  if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl);
  resultObjectUrl = null;
  $('#result-image').removeAttribute('src'); $('#local-download').removeAttribute('href'); $('#qr-image').removeAttribute('src');
  $('#message').value = ''; $('#message-count').textContent = '0 / 20';
  $('#connection-label').textContent = '우리 반 작은 사진관';
  showScreen('welcome');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capturing) run++;
  if (!document.hidden && screen === 'camera') {
    keepAwake();
    if (!capturing && !isCameraLive(video)) { $('#capture-start').disabled = true; $('#camera-retry').hidden = false; }
  }
});
window.addEventListener('offline', () => { $('#connection-label').textContent = '인터넷 연결이 끊겼어요 · 촬영 결과는 유지돼요'; });
window.addEventListener('online', () => { $('#connection-label').textContent = '인터넷에 다시 연결됐어요'; });
window.addEventListener('beforeunload', event => { if (capturing || (resultBlob && !uploaded)) { event.preventDefault(); event.returnValue = ''; } });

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
    const button = document.createElement('button'); button.type = 'button'; button.textContent = '×'; button.setAttribute('aria-label', `${frame.name} 프레임 삭제`);
    button.addEventListener('click', () => { draft.customFrames = draft.customFrames.filter(item => item.id !== frame.id); renderDraftAssets(); });
    chip.append(label, button); list.append(chip);
  }
}
function openSettings() {
  if (capturing) return;
  draft = structuredClone(settings);
  $('#setting-school').value = draft.school;
  $('#setting-countdown').value = String(draft.countdown);
  $('#setting-mirror').value = String(draft.mirror);
  $('#booth-pin').value = '';
  $('#settings-error').hidden = true; $('#pair-error').hidden = true;
  $('#setting-logo').value = ''; $('#setting-frame').value = '';
  renderDraftAssets(); refreshPairUI();
  $('#settings-dialog').showModal();
  refreshSession().catch(error => { $('#pair-status').textContent = error.message; });
}
$('#settings-open').addEventListener('click', openSettings);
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
  const next = { ...draft, school: $('#setting-school').value.trim(), countdown: Number($('#setting-countdown').value), mirror: $('#setting-mirror').value === 'true' };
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
catch { $('#connection-label').textContent = '사진 서버에 연결하지 못했어요'; }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
