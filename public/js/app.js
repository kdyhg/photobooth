import { readSettings, writeSettings, readFrames, writeFrames, frameSource } from './storage.js';
import { warmCamera, startCamera, detachCamera, keepAwake, capture, prepareCameraEffects, setCameraFilter, configureRemoteCamera, setCameraSource, getCameraSource } from './camera.js';
import { createRemoteCamera } from './remote-camera.js';
import { FILTERS } from './camera-effects.js';
import { THEMES, BUILTIN_OVERLAYS, LAYOUTS, geometry, compose, toBlob, loadImage, characterCount, truncate } from './compositor.js';
import { createHero } from './hero3d.js';
import { startTimelapse } from './timelapse.js';
import { createProcessing } from './processing.js';
import { createResultSession } from './result-session.js';
import './viewport.js';

const $ = selector => document.querySelector(selector);
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
const defaults = { school: '', logo: null, customFrames: [], countdown: 5, mirror: true, fillLight: false, captureMode:'pick6', showGuideGrid:false, totalTeams:0, testMode:false };
let selectedIndices=[], draftUrls=[];
let settings = { ...defaults }, draft;
let session = { paired: false, ttlHours: 24, publicUrl: null };
let sessionVersion=0;
let screen = 'welcome', designStep = 1, capturing = false, run = 0, previewVersion = 0;
let preparing = false, readyForCapture = false;
let previewTimer, idleTimer, idleDeadline = 0, shutterBuffer;
let resultBlob, resultObjectUrl, uploadId, uploaded = false, uploading = false, toastTimer, audioContext, hero;
let timelapse, videoBlob, videoExpected = false, videoProcessing = false, videoUploading = false, videoUploaded = false, videoFailed = false;
let videoSkipped = false, revealing = false, photoError = '', videoError = '';
const processing = createProcessing();
const resultSession = createResultSession(resetSession);
const video = $('#camera-video');
let autoSelectedRoomId = '', remoteExpiryTimer, cameraSourceChangedInDialog = false;
const remoteCamera = createRemoteCamera({
  onStateChange: handleRemoteState,
  onStreamInterrupt: handleRemoteInterrupt
});
configureRemoteCamera(remoteCamera);

function syncCameraSourceUI() {
  const source = getCameraSource();
  document.body.dataset.cameraSource = source;
  if ($('#setting-camera-source')) $('#setting-camera-source').value = source;
  if ($('#camera-source-badge')) $('#camera-source-badge').hidden = source !== 'remote' || !readyForCapture;
}

function updateRemoteExpiryText(rs = remoteCamera.getState()) {
  if (!rs.roomId || rs.status !== 'waiting' || !rs.joinExpiresAt) {
    $('#remote-expiry').textContent = rs.status === 'connected' ? '아이폰과 연결되어 있어요. 다음 팀 초기화 후에도 유지돼요.' : '';
    return;
  }
  const remainSec = Math.max(0, Math.ceil((rs.joinExpiresAt - Date.now()) / 1000));
  const min = Math.floor(remainSec / 60), sec = String(remainSec % 60).padStart(2, '0');
  $('#remote-expiry').textContent = `QR 유효 시간: ${min}:${sec} 남음`;
}

function formatCandidateKinds(types = []) {
  if (!types.length) return '없음';
  const labels = { host: '로컬', mdns: 'mDNS', srflx: 'STUN', prflx: 'P2P', relay: 'TURN' };
  return types.map(t => labels[t] || t).join('+');
}

function renderRemoteUI(rs = remoteCamera.getState()) {
  const labels = {
    idle: '연결 안 됨',
    waiting: 'QR 대기 중',
    connecting: '연결 중',
    connected: '연결됨',
    reconnecting: '재연결 중',
    disconnected: '연결 끊김',
    expired: '세션 만료'
  };
  const sigLabels = {
    idle: '대기',
    'room-created': 'QR 생성',
    'sender-joined': '아이폰 접속(제안 대기)',
    'offer-received': '제안 수신(응답 준비)',
    'answer-sent': '신호 교환 완료',
    error: '신호 오류'
  };
  const iceLabels = {
    new: '준비',
    checking: '연결 확인 중',
    connected: '연결됨',
    completed: '연결 완료',
    disconnected: '일시 끊김',
    failed: '연결 실패',
    closed: '종료'
  };
  const descriptions = {
    idle: session.paired ? '연결 QR을 만들고 아이폰으로 스캔해 후면 카메라를 연결하세요.' : '먼저 ‘기기 연결’ 탭에서 운영 PIN으로 부스를 연결해 주세요.',
    waiting: '아이폰 카메라로 오른쪽 QR을 스캔한 뒤 ‘후면 카메라 시작’을 눌러 주세요.',
    connecting: rs.signalingStage === 'answer-sent'
      ? (['connected', 'completed'].includes(rs.iceState) ? '네트워크 연결됨 · 보안(DTLS) 및 첫 영상 프레임을 기다리고 있어요.' : '신호 교환 완료 · 아이폰과 영상 경로(ICE)를 연결하고 있어요.')
      : '아이폰 접속을 확인하고 연결 신호를 주고받고 있어요.',
    connected: '아이폰 후면 카메라가 연결되었어요. 필터·합성·타임랩스는 아이패드에서 처리돼요.',
    reconnecting: rs.error || '아이폰 연결을 다시 맞추고 있어요.',
    disconnected: rs.error || '아이폰 카메라 연결이 끊겼어요. 다시 연결하거나 새 QR을 만들어 주세요.',
    expired: rs.error || '연결 세션이 만료되었어요. 새 QR을 만들어 다시 연결해 주세요.'
  };
  $('#remote-badge').dataset.state = rs.status;
  $('#remote-badge').textContent = labels[rs.status] || '연결 안 됨';
  $('#remote-status').textContent = descriptions[rs.status] || descriptions.idle;
  const details = [];
  const hasRealInbound = rs.receivedWidth > 0 && rs.receivedHeight > 0 && (rs.framesReceived > 0 || rs.mediaState === 'frames-flowing');
  if (hasRealInbound) {
    details.push(`실제 수신 ${rs.receivedWidth}×${rs.receivedHeight}${rs.receivedFps ? ` · ${rs.receivedFps}fps` : ''}`);
  } else if (rs.sourceWidth && rs.sourceHeight && rs.status !== 'idle' && rs.status !== 'expired') {
    details.push(`아이폰 카메라 ${rs.sourceWidth}×${rs.sourceHeight}${rs.sourceFps ? ` · ${rs.sourceFps}fps` : ''} (영상 수신 대기 중)`);
  }
  if (rs.status === 'connected' && rs.controlChannelOpen) {
    details.push('제어 채널 직접 연결(대기 폴링 중지)');
  }
  if (['connecting', 'reconnecting', 'disconnected'].includes(rs.status) && rs.roomId) {
    const diagParts = [`신호: ${sigLabels[rs.signalingStage] || rs.signalingStage}`, `ICE: ${iceLabels[rs.iceState] || rs.iceState}`];
    if (rs.localCandidateTypes?.length || rs.remoteCandidateTypes?.length) {
      diagParts.push(`후보(아이패드 ${formatCandidateKinds(rs.localCandidateTypes)} / 아이폰 ${formatCandidateKinds(rs.remoteCandidateTypes)})`);
    }
    details.push(diagParts.join(' · '));
  }
  if (rs.hint) {
    details.push(rs.hint);
  } else if (rs.roomId && !rs.hasTurn && rs.status === 'waiting') {
    details.push(rs.hasStun ? '기본 STUN 사용 · TURN 미설정(격리 네트워크 시 TURN 필요)' : '직접 연결 우선 · TURN 미설정');
  }
  if (getCameraSource() === 'remote' && rs.status !== 'connected') {
    details.push('현재 아이폰 카메라가 선택되어 있어요. 연결 전까지 아이패드 카메라로 자동 전환되지 않아요.');
  }
  $('#remote-detail').textContent = details.join(' · ');
  $('#remote-detail').hidden = !details.length;
  $('#remote-create').disabled = !session.paired;
  $('#remote-create').textContent = rs.roomId ? '새 QR 만들기' : '연결 QR 만들기';
  $('#remote-reconnect').hidden = !(rs.roomId && rs.senderJoined && ['disconnected', 'connecting', 'reconnecting'].includes(rs.status));
  $('#remote-reconnect').disabled = rs.status === 'reconnecting';
  $('#remote-disconnect').hidden = !rs.roomId && rs.status === 'idle';
  const showQr = !!(rs.roomId && rs.qr && ['waiting', 'connecting', 'connected', 'reconnecting', 'disconnected'].includes(rs.status));
  $('#remote-qr-card').hidden = !showQr;
  $('#remote-qr-empty').hidden = showQr;
  if (showQr) {
    if ($('#remote-qr').src !== rs.qr) $('#remote-qr').src = rs.qr;
    $('#remote-url').value = rs.senderUrl;
    $('#remote-open-url').href = rs.senderUrl;
    updateRemoteExpiryText(rs);
  }
  clearInterval(remoteExpiryTimer);
  if (showQr && rs.status === 'waiting') {
    remoteExpiryTimer = setInterval(() => updateRemoteExpiryText(), 1000);
  }
  syncCameraSourceUI();
}

function handleRemoteState(rs) {
  if (rs.status === 'connected' && rs.roomId && rs.roomId !== autoSelectedRoomId) {
    autoSelectedRoomId = rs.roomId;
    setCameraSource('remote');
    toast('아이폰 후면 카메라가 연결되었어요.');
    if (screen === 'camera' && !capturing && !preparing) prepareCapture();
  } else if (rs.status === 'connected' && getCameraSource() === 'remote' && screen === 'camera' && !capturing && !preparing && !readyForCapture) {
    prepareCapture();
  }
  renderRemoteUI(rs);
}

function handleRemoteInterrupt(error) {
  remoteCamera.setCaptureActive(false);
  renderRemoteUI(remoteCamera.getState());
  if (getCameraSource() !== 'remote') return;
  if (screen === 'camera') {
    run++;
    cameraFailure(error);
  } else {
    toast(error.message);
  }
}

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
    const active = item.dataset.step === (next === 'processing' ? 'result' : next === 'select' ? 'camera' : next); item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
  });
  hero?.setActive(next === 'welcome' && !$('#settings-dialog').open);
  $('#settings-open').disabled = preparing || capturing || next === 'processing';
  syncIdle();
}
function config(shots = []) {
  return { layout: state.layout, themeId: state.themeId, overlayId:state.overlayId, datePosition:state.datePosition, captionFont:state.captionFont, message: state.message, school: settings.school, logo: settings.logo, customFrame: settings.customFrames.find(frame => frame.id === state.customId), capturedAt: state.capturedAt || Date.now(), shots };
}
function freshState() { return { layout: 'strip', themeId: 'white', overlayId:'none', datePosition:'bottom-right', captionFont:'gothic', customId: null, message: '', filterId: 'natural', capturedAt: null, shots: [] }; }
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
  const g=geometry(state.layout),aspect=LAYOUTS.find(l=>l.id===state.layout).aspect;
  for (const id of ['preview-ratio','message-preview-ratio']) $(`#${id}`).textContent = aspect;
  document.querySelectorAll('[data-paper]').forEach(paper => {paper.style.setProperty('--paper-aspect',`${g.width} / ${g.height}`);paper.style.setProperty('--caption-top',`${g.footer.messageY/g.height*100-1.8}%`);});
  document.body.dataset.paperLayout=state.layout;
  const omitted=config().customFrame?.showCaption===false;
  $('#caption-note').textContent=omitted?'이 완성형 프레임에는 문구·학교명·로고가 추가되지 않아요.':'비워두면 문구 없이 완성돼요.';
  $('.caption-highlight').hidden=omitted;$('.caption-callout').hidden=omitted;
  document.querySelectorAll('[data-date-position]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.datePosition===state.datePosition)));
  document.querySelectorAll('[data-caption-font]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.captionFont===state.captionFont)));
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
  for (const theme of THEMES) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option';
    const selected = theme.id === state.themeId;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
    const swatch = document.createElement('canvas'); swatch.className = 'frame-swatch';
    compose({...config(),themeId:theme.id,overlayId:'none',customFrame:null,message:'',school:'',logo:null,includeDate:false},swatch,48).catch(()=>{});
    const label = document.createElement('span'); label.textContent = theme.name;
    button.append(swatch, label);
    button.addEventListener('click', () => { state.themeId = theme.id; renderFrames(); updatePreview(); });
    container.append(button);
  }
  const designs=$('#overlay-options');designs.replaceChildren();
  for(const overlay of BUILTIN_OVERLAYS){
    const button=document.createElement('button');button.type='button';button.className='frame-option overlay-option';button.dataset.overlay=overlay.id;button.setAttribute('aria-pressed',String(state.overlayId===overlay.id));
    const mini=document.createElement('canvas');mini.className='overlay-mini';
    compose({...config(),customFrame:null,overlayId:overlay.id,message:'',school:'',logo:null,includeDate:false},mini,96).catch(()=>{});
    const label=document.createElement('span');label.textContent=overlay.name;button.append(mini,label);
    button.addEventListener('click',()=>{state.overlayId=overlay.id;applyBranding();renderFrames();updatePreview();});designs.append(button);
  }
  if(custom.length){const clear=document.createElement('button');clear.type='button';clear.className='frame-option';clear.textContent='우리 반 프레임 없음';clear.setAttribute('aria-pressed',String(!state.customId));clear.addEventListener('click',()=>{state.customId=null;applyBranding();renderFrames();updatePreview();});designs.append(clear);}
  for (const frame of custom) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option custom';
    button.classList.toggle('selected', state.customId === frame.id); button.setAttribute('aria-pressed', String(state.customId === frame.id));
    const image = document.createElement('img');frameSource(frame.id).then(src=>image.src=src).catch(()=>{}); image.alt = ''; image.className = 'frame-swatch';
    const label = document.createElement('span'); label.textContent = frame.name;
    button.append(image, label);
    button.addEventListener('click', () => { state.customId = frame.id; applyBranding();renderFrames(); updatePreview(); });
    designs.append(button);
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
  return !preparing && !capturing && !document.querySelector('dialog[open]') && (screen === 'design' || screen==='select' || (screen === 'camera' && readyForCapture));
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
for(const layout of LAYOUTS){
  const g=geometry(layout.id),button=document.createElement('button');button.type='button';button.dataset.layout=layout.id;button.className='layout-option';button.setAttribute('aria-pressed',String(layout.id===state.layout));
  const art=document.createElement('span');art.className='format-art';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox',`0 0 ${g.width} ${g.height}`);svg.setAttribute('aria-hidden','true');
  svg.innerHTML=`<rect width="${g.width}" height="${g.height}" rx="12" fill="#fff"/>`+g.slots.map(({x,y})=>`<rect x="${x}" y="${y}" width="${g.photoWidth}" height="${g.photoHeight}" fill="#52525b"/>`).join('');art.append(svg);
  const name=document.createElement('span');name.className='format-name';name.textContent=layout.name;
  const ratio=document.createElement('span');ratio.className='format-ratio';ratio.textContent=layout.aspect;button.append(art,name,ratio);$('#layout-options').append(button);
}
document.querySelectorAll('[data-layout]').forEach(button => button.addEventListener('click', () => {
  state.layout = button.dataset.layout; state.customId = null;state.datePosition=state.layout==='poster'?'top-center':'bottom-right'; applyBranding(); updateLayoutButtons(); updatePreview();
}));
function updateMessage() {
  const field = $('#message'); if (characterCount(field.value) > 20) field.value = truncate(field.value,20);
  state.message = field.value; $('#message-count').textContent = `${characterCount(field.value)} / 20`;
  $('#message-clear').hidden=!field.value;
  clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview,60);
}
$('#message-clear').addEventListener('click',()=>{$('#message').value='';updateMessage();$('#message').focus();});
for(const [attr,key] of [['date-position','datePosition'],['caption-font','captionFont']])document.querySelectorAll(`[data-${attr}]`).forEach(button=>button.addEventListener('click',()=>{state[key]=button.dataset[key];applyBranding();updatePreview();}));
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
  capturing = false; remoteCamera.setCaptureActive(false); timelapse?.cancel(); timelapse = null;
  state.shots.forEach(shot=>shot.width=0); state.shots=[];
  $('#settings-open').disabled = false;
  document.body.dataset.captureState = 'error';
  readyForCapture = false; $('#capture-start').hidden = true; $('#filter-controls').hidden = true;
  $('#camera-source-badge').hidden = true;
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
    if (screen === 'design' || screen==='select') {
      const expected = run; $('#scene-transition').classList.add('active'); await delay(300);
      if (expected !== run || document.hidden) throw new Error('카메라 준비가 중단됐어요. 다시 시도해 주세요.');
      showScreen('camera');
    }
    const id = ++run; resetCaptureUI();
    $('#camera-source-badge').hidden = true;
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
    syncCameraSourceUI();
    fitCameraPreview();
  } catch (error) { if (screen === 'camera') cameraFailure(error); else toast(error.message); }
  finally { preparing = false; syncIdle(); $('#settings-open').disabled = capturing || screen === 'processing'; $('#scene-transition').classList.remove('active'); }
}
async function beginCapture() {
  if (capturing || preparing || !readyForCapture) return;
  readyForCapture = false;
  syncCameraSourceUI();
  unlockAudio();
  const id = ++run;
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = '';
  $('#processing-error').hidden = true; $('#processing-back').hidden = true;
  capturing = true; remoteCamera.setCaptureActive(getCameraSource() === 'remote'); $('#settings-open').disabled = true; state.shots = []; state.capturedAt = null;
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
    if (getCameraSource() === 'remote' && !remoteCamera.isStreamHealthy({ strict: true })) {
      throw new Error('아이폰 카메라 연결이 끊겼거나 화면이 멈췄어요. 아이폰을 확인한 뒤 다시 촬영해 주세요.');
    }
    $('#camera-intro').hidden = true; frame.classList.remove('is-intro');
    document.body.dataset.captureState = 'capturing'; $('#capture-label').hidden = false;
    const shotCount=settings.captureMode==='quick4'?4:6;
    $('.shot-dots').replaceChildren(...Array.from({length:shotCount},()=>document.createElement('i')));
    timelapse = startTimelapse(video, geometry(state.layout).ratio, settings.mirror, shotCount);
    videoExpected = !!timelapse;
    for (let i = 0; i < shotCount; i++) {
      timelapse?.beginShot(i);
      $('#capture-progress').textContent = `${i+1} / ${shotCount}`;
      document.querySelectorAll('.shot-dots i').forEach((dot,index)=>dot.dataset.active=String(index<=i));
      $('#countdown').dataset.shot = String(i+1);
      for (let n = 5; n > 0; n--) {
        ensureRun(id);
        if (getCameraSource() === 'remote' && !remoteCamera.isStreamHealthy({ strict: true })) {
          throw new Error('아이폰 카메라 연결이 끊겼거나 화면이 멈췄어요. 아이폰을 확인한 뒤 다시 촬영해 주세요.');
        }
        $('#countdown').textContent = String(n);
        playTone(n>=4?660:880,n>=4?.07:.09); await delay(1000);
      }
      ensureRun(id); $('#countdown').textContent = '';
      if (i === 0) state.capturedAt = Date.now();
      const shot = capture(video, geometry(state.layout).ratio, settings.mirror); state.shots.push(shot);
      playShutterSound();
      $('#flash').classList.remove('active'); void $('#flash').offsetWidth; $('#flash').classList.add('active');
      const endShotPromise=timelapse?.endShot(shot);
      await delay(150);
      ensureRun(id);
      const freeze = $('#capture-freeze'); freeze.width = shot.width; freeze.height = shot.height;
      freeze.getContext('2d').drawImage(shot,0,0); freeze.hidden = false;
      await delay(700); await endShotPromise; ensureRun(id); freeze.hidden = true; freeze.width = 0;
    }
    ensureRun(id);
    capturing=false; remoteCamera.setCaptureActive(false);
    if(shotCount===6){showSelection();return;}
    await completeSelection([0,1,2,3]);
  } catch (error) {
    if (id !== run && !(screen === 'processing' && run === id+1)) return;
    remoteCamera.setCaptureActive(false);
    timelapse?.cancel(); timelapse = null; videoProcessing = false;
    state.shots.forEach(shot => { shot.width = 0; });state.shots = [];
    if(screen==='camera')cameraFailure(error);else processingFailure(error);
  } finally {
    if (id === run || (['processing','select'].includes(screen) && run === id+1)) {
      capturing = false; remoteCamera.setCaptureActive(false); syncIdle(); $('#settings-open').disabled = screen === 'processing';
      $('#scene-transition').classList.remove('active'); $('#scene-transition').style.removeProperty('transition-duration');
    }
  }
}
function clearSelection(){$('#shot-selection').querySelectorAll('canvas').forEach(c=>c.width=0);$('#shot-selection').replaceChildren();selectedIndices=[];}
function renderSelection(){
  $('#selection-count').textContent=`${selectedIndices.length} / 4 선택됨`;$('#selection-confirm').disabled=selectedIndices.length!==4;
  $('#shot-selection').querySelectorAll('button').forEach((button,i)=>{const order=selectedIndices.indexOf(i);button.setAttribute('aria-pressed',String(order>=0));button.querySelector('.selection-order').textContent=order>=0?String(order+1):'';});
}
function showSelection(){
  clearSelection();showScreen('select');
  state.shots.forEach((shot,i)=>{const button=document.createElement('button');button.type='button';button.className='shot-choice';button.setAttribute('aria-label',`${i+1}번째 사진`);
    const preview=document.createElement('canvas');preview.width=Math.min(640,shot.width);preview.height=Math.round(preview.width*shot.height/shot.width);preview.getContext('2d').drawImage(shot,0,0,preview.width,preview.height);
    const badge=document.createElement('span');badge.className='selection-order';button.append(preview,badge);
    button.addEventListener('click',()=>{const at=selectedIndices.indexOf(i);if(at>=0)selectedIndices.splice(at,1);else if(selectedIndices.length<4)selectedIndices.push(i);renderSelection();});$('#shot-selection').append(button);
  });renderSelection();
}
$('#selection-reset').addEventListener('click',()=>{selectedIndices=[];renderSelection();});
$('#selection-confirm').addEventListener('click',()=>{if(selectedIndices.length===4)completeSelection([...selectedIndices]);});
$('#selection-retake').addEventListener('click',()=>{timelapse?.cancel();timelapse=null;state.shots.forEach(s=>s.width=0);state.shots=[];clearSelection();prepareCapture();});
function processingFailure(error){
  photoError=error.message;renderProcessingError();$('#upload-retry').hidden=true;$('#photo-only').hidden=true;$('#processing-back').hidden=false;
}
async function completeSelection(indices){
  // Release rejected stills now; finish() synchronously prunes the matching clip buffers.
  const chosen=indices.map(i=>state.shots[i]);state.shots.forEach((s,i)=>{if(!indices.includes(i))s.width=0;});state.shots=chosen;clearSelection();
  try{
    uploadId = crypto.randomUUID(); const movieId = uploadId;
    const finalConfig = config(state.shots);
    capturing = false; showScreen('processing'); processing.start(videoExpected);
    const processingRun = run;
    const photoJob = compose(finalConfig,document.createElement('canvas')).then(toBlob);
    let movieJob = Promise.resolve();
    if (timelapse) {
      videoProcessing = true;
      movieJob = timelapse.finish(finalConfig, fraction => { if (uploadId === movieId) processing.update('encoding',fraction); },indices).then(blob => {
        if (uploadId !== movieId) return;
        videoBlob = blob; videoProcessing = false; processing.update('encoding',1);
        if(settings.testMode){videoUploaded=true;processing.update('video',1);revealResultWhenReady();}else uploadMovie();
      }).catch(() => {
        if (uploadId !== movieId) return;
        videoProcessing = false; videoFailed = true; videoError = '영상을 만들지 못했어요. 사진은 받아갈 수 있어요.';
        if(settings.testMode){videoSkipped=true;toast(videoError);revealResultWhenReady();}else renderProcessingError();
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
    state.shots = [];
    $('#qr-area').hidden=settings.testMode;
    if(settings.testMode){uploaded=true;processing.update('photo',1);$('#expiry-label').textContent='';await revealResultWhenReady();}else await uploadResult();
  } catch (error) {
    timelapse?.cancel(); timelapse = null; videoProcessing = false;
    state.shots.forEach(s=>s.width=0);state.shots=[];processingFailure(error);
  }
}
async function abortCapture() {
  if (screen !== 'camera' || !capturing) return;
  ++run; capturing = false; readyForCapture = false;
  remoteCamera.setCaptureActive(false);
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
$('#camera-retry').addEventListener('click', async () => {
  if (getCameraSource() === 'remote') {
    const rs = remoteCamera.getState();
    if (rs.roomId && rs.senderJoined && rs.status !== 'connected') {
      await remoteCamera.reconnect({ timeoutMs: 6000 }).catch(() => {});
    }
  }
  await prepareCapture();
});
$('#capture-start').addEventListener('click',beginCapture);
$('#camera-back').addEventListener('click', () => { if (!capturing && !preparing) { readyForCapture = false; enterDesign(3); } });

async function uploadResult() {
  if (uploading || !resultBlob || screen !== 'processing') return;
  uploading = true; photoError = ''; renderProcessingError();
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(),30000), expectedUploadId = uploadId;
  try {
    let result;
    if (session.uploadMode === 'supabase') {
      const { uploadPhoto } = await import('./direct-upload.js');
      result = await uploadPhoto(resultBlob,expectedUploadId,controller.signal,videoExpected, fraction => { if (uploadId === expectedUploadId) processing.update('photo',fraction); });
    } else if (session.uploadMode === 'blob') {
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
    $('#result-ready-note').textContent = settings.testMode ? '테스트 모드 (QR 미발급)' : videoExpected && !videoSkipped ? '사진과 타임랩스 영상이 함께 준비됐어요.' : '사진이 준비됐어요.';
    if(!settings.testMode){settings.totalTeams=(Number(settings.totalTeams)||0)+1;writeSettings(settings).catch(()=>toast('이용 팀 수를 저장하지 못했어요.'));}
    showScreen('result');
  }
}
async function uploadMovie() {
  if (!uploaded || !videoExpected || !videoBlob || videoProcessing || videoUploading || videoUploaded || videoSkipped || screen !== 'processing') return;
  const expectedId = uploadId, controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),60000);
  videoUploading = true; videoError = ''; renderProcessingError();
  try {
    if (session.uploadMode === 'supabase') {
      const { uploadVideo } = await import('./direct-upload.js');
      await uploadVideo(videoBlob,expectedId,controller.signal, fraction => { if (uploadId === expectedId) processing.update('video',fraction); });
    } else if (session.uploadMode === 'blob') {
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
  remoteCamera.setCaptureActive(false);
  if ($('#frame-guide-dialog').open) $('#frame-guide-dialog').close();
  if ($('#settings-dialog').open) $('#settings-dialog').close();
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = ''; uploading = false;
  state.shots.forEach(s=>s.width=0);clearSelection();
  run++; state = freshState(); designStep = 1; previewVersion++;
  resultBlob = null; uploadId = null; uploaded = false;
  if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl); resultObjectUrl = null;
  $('#result-image').removeAttribute('src'); $('#qr-image').removeAttribute('src'); $('#next-team').disabled = false;
  $('#capture-freeze').hidden=true; $('#capture-freeze').width=0; $('#capture-abort').hidden=true;
  $('#message').value = ''; $('#message-count').textContent = '0 / 20';$('#message-clear').hidden=true;
  showScreen('welcome');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capturing) run++;
  if (!document.hidden && screen === 'camera') keepAwake();
  if (!document.hidden) syncIdle(false);
});
window.addEventListener('offline', () => toast('인터넷 연결이 끊겼어요. 촬영 결과는 유지돼요.'));
window.addEventListener('pageshow',async event=>{if(event.persisted){try{settings.customFrames=await readFrames();if(screen==='design'){renderFrames();updatePreview();}}catch{toast('기기 프레임을 불러오지 못했어요. 운영 설정을 확인해 주세요.');}}});
window.addEventListener('pagehide', () => {
  clearInterval(remoteExpiryTimer);
  if (remoteCamera.getState().roomId) remoteCamera.disconnect({ notifyServer: true, keepalive: true });
});
window.addEventListener('beforeunload', event => { if (capturing || screen === 'processing') { event.preventDefault(); event.returnValue = ''; } });

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / (1024 ** 3)).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function renderOpsDashboard(data = null, errorMessage = '') {
  const localTeams = Number(settings.totalTeams) || 0;
  $('#ops-local-teams').textContent = `${localTeams}팀`;
  const badgesEl = $('#ops-badges');
  badgesEl.replaceChildren();
  const warningsEl = $('#ops-warnings');
  warningsEl.replaceChildren();
  warningsEl.hidden = true;
  $('#ops-retry-archives').hidden = true;

  if (!session.paired) {
    $('#ops-today-teams').textContent = '-';
    $('#ops-active-links').textContent = '운영 PIN 연결 필요';
    $('#ops-generated-bytes').textContent = '-';
    $('#ops-avg-bytes').textContent = '연결 후 표시돼요';
    $('#ops-archive-status').textContent = '-';
    $('#ops-archive-sub').textContent = '연결 후 표시돼요';
    $('#ops-drive-quota').textContent = '-';
    $('#ops-drive-projected').textContent = '연결 후 표시돼요';
    $('#ops-transfer-bytes').textContent = '-';
    $('#ops-status').textContent = '먼저 ‘기기 연결’ 탭에서 운영 PIN을 연결해 주세요.';
    return;
  }

  if (errorMessage) {
    $('#ops-status').textContent = errorMessage;
    return;
  }
  if (!data) {
    $('#ops-status').textContent = '서버 운영 현황을 불러오고 있어요...';
    return;
  }

  const badgeSpecs = [
    { text: `저장소: ${data.storageMode}`, active: true },
    { text: data.primaryMediaStorage === 'drive' ? (data.drivePrimaryActive ? 'Drive 원본 보관: 활성' : 'Drive 원본 보관: OAuth 필요') : (data.driveConfigured ? 'Drive 선택 백업: 활성' : 'Drive: 미설정'), active: data.driveConfigured },
    { text: data.gatewayEnabled ? '전송 게이트웨이: 활성' : '전송 게이트웨이: 미설정', active: data.gatewayEnabled }
  ];
  for (const spec of badgeSpecs) {
    const chip = document.createElement('span');
    chip.className = 'ops-badge';
    chip.dataset.active = String(!!spec.active);
    chip.textContent = spec.text;
    badgesEl.append(chip);
  }

  if (Array.isArray(data.warnings) && data.warnings.length) {
    for (const w of data.warnings) {
      const item = document.createElement('div');
      item.className = 'ops-warning';
      item.dataset.level = w.level || 'warn';
      item.textContent = w.message;
      warningsEl.append(item);
    }
    warningsEl.hidden = false;
  }

  $('#ops-today-teams').textContent = `${data.todayTeams || 0}팀`;
  $('#ops-active-links').textContent = `${data.todayKst} · 유효 QR ${data.activeTeams || 0}건`;

  const totalGen = (Number(data.totalFinalPhotoBytes) || 0) + (Number(data.totalFinalVideoBytes) || 0);
  $('#ops-generated-bytes').textContent = formatBytes(totalGen);
  $('#ops-avg-bytes').textContent = data.avgBytesPerTeam > 0
    ? `사진 ${formatBytes(data.totalFinalPhotoBytes)} · 영상 ${formatBytes(data.totalFinalVideoBytes)} · 평균 ${formatBytes(data.avgBytesPerTeam)}/팀`
    : (data.migration002Applied === false ? '002 마이그레이션 적용 후 측정' : '측정된 완성 파일 없음');

  $('#ops-archive-status').textContent = `완료 ${data.archivedCount || 0} · 대기 ${data.pendingArchiveCount || 0} · 실패 ${data.failedArchiveCount || 0}`;
  $('#ops-archive-sub').textContent = data.primaryMediaStorage === 'drive' ? 'Drive 원본 보관 기준' : '현재 기본 저장소 유지 모드';

  const hasBacklog = (data.pendingArchiveCount || 0) + (data.failedArchiveCount || 0) > 0;
  $('#ops-retry-archives').hidden = !(data.drivePrimaryActive && hasBacklog);

  const q = data.driveQuota || {};
  if (!q.configured) {
    $('#ops-drive-quota').textContent = '미설정';
    $('#ops-drive-projected').textContent = 'Drive OAuth 4종 설정 시 실측 표시';
  } else if (q.errorCode) {
    $('#ops-drive-quota').textContent = '조회 실패';
    $('#ops-drive-projected').textContent = `오류 코드: ${q.errorCode}`;
  } else if (q.limit && q.remaining !== null && q.remaining !== undefined) {
    $('#ops-drive-quota').textContent = `${formatBytes(q.remaining)} / ${formatBytes(q.limit)}`;
    $('#ops-drive-projected').textContent = q.projectedTeamsRemaining !== null
      ? `예상 잔여 약 ${q.projectedTeamsRemaining.toLocaleString('ko-KR')}팀 (${q.projectionBasis === 'measured' ? '실측 평균' : '4.5MB 기준'})`
      : `사용 중 ${formatBytes(q.usage)}`;
  } else {
    $('#ops-drive-quota').textContent = `사용 ${formatBytes(q.usage)}`;
    $('#ops-drive-projected').textContent = '총 한도 제한 없음/미제공';
  }

  $('#ops-transfer-bytes').textContent = formatBytes(data.approxTransferBytes || 0);
  $('#ops-status').textContent = `마지막 확인: ${new Date().toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${data.transferNote || ''}`;
}

async function loadOpsStats({ force = false } = {}) {
  if (!session.paired) { renderOpsDashboard(); return; }
  const btn = $('#ops-refresh');
  btn.disabled = true;
  renderOpsDashboard(null);
  try {
    const response = await fetch(`/api/ops/stats${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `운영 현황을 불러오지 못했어요(HTTP ${response.status}).`);
    renderOpsDashboard(data);
  } catch (error) {
    renderOpsDashboard(null, error.message || '운영 현황을 불러오지 못했어요.');
  } finally {
    btn.disabled = false;
  }
}

$('#ops-refresh').addEventListener('click', () => loadOpsStats({ force: true }));
$('#ops-retry-archives').addEventListener('click', async () => {
  const btn = $('#ops-retry-archives');
  btn.disabled = true;
  try {
    const response = await fetch('/api/ops/retry-archives', { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '보관 재시도에 실패했어요.');
    toast(`보관 재시도: 시도 ${data.attempted}건 · 완료 ${data.archived}건 · 실패 ${data.failed}건`);
    await loadOpsStats({ force: false });
  } catch (error) {
    toast(error.message || '보관 재시도에 실패했어요.');
  } finally {
    btn.disabled = false;
  }
});

function settingsTab(tab) {
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.setAttribute('aria-selected',String(button.dataset.settingsTab === tab)));
  document.querySelectorAll('[data-settings-panel]').forEach(panel => { panel.hidden = panel.dataset.settingsPanel !== tab; });
  if (tab === 'remote') renderRemoteUI(remoteCamera.getState());
  if (tab === 'ops') loadOpsStats({ force: false });
}
document.querySelectorAll('[data-settings-tab]').forEach(button => button.addEventListener('click', () => settingsTab(button.dataset.settingsTab)));
$('#settings-dialog').addEventListener('close', () => {
  clearInterval(remoteExpiryTimer);
  hero?.setActive(screen === 'welcome');
  syncIdle();
  if (cameraSourceChangedInDialog && screen === 'camera' && !capturing && !preparing) {
    cameraSourceChangedInDialog = false;
    prepareCapture();
  }
  cameraSourceChangedInDialog = false;
});
$('#frame-guide-dialog').addEventListener('close',()=>syncIdle());
$('#result-extend').addEventListener('click',()=>resultSession.extend());

// Operator settings are device-local. Pairing grants upload access with an HttpOnly cookie.
function refreshPairUI() {
  $('.unpaired-dot').hidden = session.paired;
  $('#pair-status').textContent = session.paired ? '이 기기는 촬영 부스로 연결되어 있어요.' : '서버의 운영 PIN을 입력하면 사진 전송을 사용할 수 있어요.';
  $('#booth-pin').hidden = session.paired; $('#pair-button').hidden = session.paired; $('#unpair-button').hidden = !session.paired;
  renderRemoteUI(remoteCamera.getState());
}
async function refreshSession() {
  const version=++sessionVersion;
  const response = await fetch('/api/session', { cache: 'no-store' });
  if (!response.ok) throw new Error('사진 서버에 연결하지 못했어요.');
  const next=await response.json();if(version!==sessionVersion)return;
  session = next; refreshPairUI();
}
function renderDraftAssets() {
  if (draft.logo) { $('#logo-preview').src = draft.logo; $('#logo-preview').hidden = false; }
  else { $('#logo-preview').removeAttribute('src'); $('#logo-preview').hidden = true; }
  const list = $('#custom-frame-list'); list.replaceChildren();
  for (const frame of draft.customFrames) {
    const chip = document.createElement('span'); chip.className = 'custom-frame-chip';
    const label = document.createElement('span'); label.textContent = `${frame.name} · ${LAYOUTS.find(l=>l.id===frame.layout)?.name||frame.layout}`;
    const caption=document.createElement('label');caption.className='frame-caption-toggle';const check=document.createElement('input');check.type='checkbox';check.checked=frame.showCaption!==false;check.addEventListener('change',()=>frame.showCaption=check.checked);caption.append(check,document.createTextNode('하단 문구 포함'));
    const button = document.createElement('button'); button.type = 'button'; button.innerHTML = CLOSE_ICON; button.setAttribute('aria-label', `${frame.name} 프레임 삭제`);
    button.addEventListener('click', () => { draft.customFrames = draft.customFrames.filter(item => item.id !== frame.id); renderDraftAssets(); });
    chip.append(label, caption, button); list.append(chip);
  }
}
function openSettings() {
  if (capturing || preparing || screen === 'processing') return;
  draft = structuredClone(settings);
  cameraSourceChangedInDialog = false;
  $('#setting-school').value = draft.school;
  $('#setting-mirror').value = String(draft.mirror);
  $('#setting-fill-light').value = String(!!draft.fillLight);
  $('#setting-capture-mode').value=draft.captureMode;$('#setting-test-mode').value=String(!!draft.testMode);
  $('#team-count').textContent=`오늘/누적 이용 팀 수: ${draft.totalTeams||0}팀`;
  $('#booth-pin').value = '';
  $('#settings-error').hidden = true; $('#pair-error').hidden = true; $('#remote-error').hidden = true;
  $('#setting-logo').value = ''; $('#setting-frame').value = '';
  renderDraftAssets(); refreshPairUI(); renderRemoteUI(remoteCamera.getState());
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
  const g=geometry(layout);$('#frame-guide-title').textContent = `${LAYOUTS.find(l=>l.id===layout).name} · ${g.width}×${g.height}`;
  $('#frame-guide-image').src = `/templates/${layout}-frame.svg`;
  $('#frame-guide-download').href=`/templates/${layout}-frame.svg`;$('#frame-guide-download').download=`${layout}-frame.svg`;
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
  sessionVersion++;
  try {
    const response = await fetch('/api/unpair', { method: 'POST' });
    if (!response.ok) throw new Error();
    session.paired = false;
    if (remoteCamera.getState().roomId) await remoteCamera.disconnect({ notifyServer: false });
    if (getCameraSource() === 'remote') { setCameraSource('local'); cameraSourceChangedInDialog = true; }
    refreshPairUI();
    toast('기기 연결을 해제했어요.');
  }
  catch { toast('기기 연결을 해제하지 못했어요. 인터넷을 확인해 주세요.'); }
});
$('#setting-camera-source').addEventListener('change', event => {
  setCameraSource(event.target.value);
  cameraSourceChangedInDialog = true;
  renderRemoteUI(remoteCamera.getState());
});
$('#remote-create').addEventListener('click', async () => {
  $('#remote-error').hidden = true;
  if (!session.paired) {
    $('#remote-error').textContent = '먼저 ‘기기 연결’ 탭에서 운영 PIN으로 부스를 연결해 주세요.';
    $('#remote-error').hidden = false;
    return;
  }
  $('#remote-create').disabled = true;
  try {
    await remoteCamera.createPairingSession();
    toast('아이폰 카메라 연결 QR을 만들었어요.');
  } catch (error) {
    $('#remote-error').textContent = error.message;
    $('#remote-error').hidden = false;
  } finally {
    $('#remote-create').disabled = !session.paired;
  }
});
$('#remote-reconnect').addEventListener('click', async () => {
  $('#remote-error').hidden = true;
  $('#remote-reconnect').disabled = true;
  try {
    await remoteCamera.reconnect({ timeoutMs: 8000 });
    toast('아이폰 카메라에 다시 연결했어요.');
  } catch (error) {
    $('#remote-error').textContent = error.message;
    $('#remote-error').hidden = false;
  } finally {
    $('#remote-reconnect').disabled = false;
  }
});
$('#remote-disconnect').addEventListener('click', async () => {
  $('#remote-error').hidden = true;
  $('#remote-disconnect').disabled = true;
  try {
    autoSelectedRoomId = '';
    await remoteCamera.disconnect({ notifyServer: true });
    if (getCameraSource() === 'remote') {
      setCameraSource('local');
      cameraSourceChangedInDialog = true;
    }
    renderRemoteUI(remoteCamera.getState());
    toast('아이폰 연결을 끊고 아이패드 기본 카메라로 전환했어요.');
  } finally {
    $('#remote-disconnect').disabled = false;
  }
});
$('#remote-copy-url').addEventListener('click', async () => {
  const url = remoteCamera.getState().senderUrl;
  if (!url) return;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
    else { $('#remote-url').select(); document.execCommand('copy'); }
    toast('아이폰 연결 주소를 복사했어요.');
  } catch {
    $('#remote-url').select();
    toast('주소 입력칸에서 직접 복사해 주세요.');
  }
});
async function readFileData(file, limit) {
  if (file.size > limit) throw new Error(`파일이 너무 커요. 최대 ${limit / 1024 / 1024}MB까지 등록할 수 있어요.`);
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('파일을 읽지 못했어요.')); reader.readAsDataURL(file); });
}
$('#setting-logo').addEventListener('change', async event => {
  const file = event.target.files[0],expectedDraft=draft; if (!file) return;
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
    if(draft!==expectedDraft)return;
    draft.logo = canvas.toDataURL('image/png'); renderDraftAssets();
  } catch (error) { toast(error.message); }
  event.target.value = '';
});
$('#logo-remove').addEventListener('click', () => { draft.logo = null; renderDraftAssets(); });
$('#setting-frame').addEventListener('change', async event => {
  const expectedDraft=draft;
  try {
    const layout = $('#setting-frame-layout').value;
    for (const file of event.target.files) {
      if (draft.customFrames.length >= 12) throw new Error('프레임은 최대 12개까지 등록할 수 있어요.');
      if (file.type !== 'image/png') throw new Error('프레임은 투명 배경 PNG로 등록해 주세요.');
      if(file.size>4*1024*1024)throw new Error('프레임은 최대 4MB까지 등록할 수 있어요.');
      const data=URL.createObjectURL(file);draftUrls.push(data);
      const image = await loadImage(data); const g = geometry(layout);
      if(draft!==expectedDraft)return;
      if (image.naturalWidth !== g.width || image.naturalHeight !== g.height) throw new Error(`${file.name}: ${g.width}×${g.height}px 크기로 만들어 주세요.`);
      // Store self-contained bytes rather than an external file-backed handle.
      const blob=new Blob([await file.arrayBuffer()],{type:'image/png'});
      if(draft!==expectedDraft)return;
      draft.customFrames.push({ id: crypto.randomUUID(), name: truncate(file.name.replace(/\.png$/i, ''), 16), layout, showCaption:$('#setting-frame-caption').checked, data,blob });
    }
    renderDraftAssets();
  } catch (error) { if(draft===expectedDraft){renderDraftAssets(); toast(error.message);} }
  event.target.value = '';
});
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  // Enter in the PIN field pairs, rather than silently closing the form.
  if (document.activeElement === $('#booth-pin')) { $('#pair-button').click(); return; }
  const next = { ...draft, school: $('#setting-school').value.trim().replace(/^haegang high school$/i,'Haegang High School'), countdown: 5, mirror: $('#setting-mirror').value === 'true', fillLight: $('#setting-fill-light').value === 'true',captureMode:$('#setting-capture-mode').value,testMode:$('#setting-test-mode').value==='true' };
  try {
    await writeFrames(next.customFrames);await writeSettings(next);next.customFrames=await readFrames();settings = next;
    document.body.dataset.fillLight = String(!!settings.fillLight);
    if (!settings.customFrames.some(item => item.id === state.customId)) state.customId = null;
    applyBranding(); renderFrames();
    if (screen === 'design') updatePreview();
    cameraSourceChangedInDialog = false;
    $('#settings-dialog').close(); toast('부스 설정을 저장했어요.');
    if (screen === 'camera' && !capturing) prepareCapture();
  } catch (error) { console.error('Booth settings persistence failed:',error?.name||'StorageError');$('#settings-error').textContent = '설정을 저장하지 못했어요. 저장 공간을 확인하거나 프레임 수를 줄여 주세요.'; $('#settings-error').hidden = false; }
});

$('#counter-reset').addEventListener('click',async()=>{settings.totalTeams=0;draft.totalTeams=0;await writeSettings(settings);$('#team-count').textContent='오늘/누적 이용 팀 수: 0팀';});
function syncGuide(){ $('#camera-guide-grid').hidden=!settings.showGuideGrid;$('#guide-grid-toggle').setAttribute('aria-pressed',String(!!settings.showGuideGrid)); }
$('#guide-grid-toggle').addEventListener('click',()=>{settings.showGuideGrid=!settings.showGuideGrid;syncGuide();writeSettings(settings).catch(()=>{});});
$('#settings-dialog').addEventListener('close',()=>{draftUrls.forEach(url=>URL.revokeObjectURL(url));draftUrls=[];draft=null;});
try { settings = { ...defaults, ...await readSettings() };settings.customFrames=await readFrames(); }
catch { toast('기기 저장 공간을 사용할 수 없어 기본 설정으로 시작해요.'); }
syncGuide();
settings.school = String(settings.school || '').replace(/^haegang high school$/i,'Haegang High School');
document.body.dataset.fillLight = String(!!settings.fillLight);
applyBranding();
syncCameraSourceUI();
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
