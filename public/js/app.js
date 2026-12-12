import { readSettings, writeSettings, readFrames, writeFrames, frameSource } from './storage.js';
import { warmCamera, startCamera, detachCamera, keepAwake, capture, prepareCameraEffects, setCameraFilter, redrawCameraEffects, hasCameraRetouchShader, configureRemoteCamera, setCameraSource, getCameraSource, inspectCameraStatus } from './camera.js';
import { createRemoteCamera } from './remote-camera.js';
import { FILTERS } from './camera-effects.js';
import { createFaceRetouchController } from './face-retouch.js';
import { THEMES, BUILTIN_OVERLAYS, LAYOUTS, geometry, printOutputWidth, compose, toBlob, loadImage, characterCount, truncate } from './compositor.js';
import { createHero } from './hero3d.js';
import { createPrintStage, computeCaptionCloseup } from './print-stage.js';
import { createStepTimer, fillSelectionIndices } from './step-timer.js';
import { createSlotSwapper } from './slot-swap.js';
import { createUploadQueue } from './upload-queue.js';
import { createPreflightRunner } from './preflight.js';
import { startTimelapse } from './timelapse.js';
import { createProcessing } from './processing.js';
import { createResultSession } from './result-session.js';
import './viewport.js';
import { mountKodakPrinter } from './kodak-printer.js';

const $ = selector => document.querySelector(selector);
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
const defaults = { school: '', logo: null, customFrames: [], countdown: 5, mirror: true, fillLight: false, captureMode:'pick6', showGuideGrid:false, totalTeams:0, testMode:false, stripOnlyMode:false, remoteIdleAutoOff:true, retouchEnabled:true, retouchDefaultOn:false, retouchStrong:false, retouchPreset:'subtle' };
let selectedIndices=[], draftUrls=[];
let settings = { ...defaults }, draft;
let session = { paired: false, ttlHours: 24, publicUrl: null };
let sessionVersion=0;
let screen = 'welcome', designStep = 1, capturing = false, run = 0, previewVersion = 0;
let preparing = false, readyForCapture = false;
let previewTimer, idleTimer, idleDeadline = 0, shutterBuffer;
let resultBlob, resultObjectUrl, uploadId, uploaded = false, uploading = false, toastTimer, audioContext, hero, printStage, slotSwapper;
let resultUrl = '', resultQrDataUrl = '', resultExpiresAt = 0, resultContinuationToken = '', queuedCurrentUpload = false, queueSaveError = '', offlineQueuedResult = false;
const queuedUploadIds = new Set();
const pendingDeleteConfirm = new Set();
let stepTransitionToken = 0, selectionPreviewVersion = 0, selectionPreviewScratch = null, completingSelection = false;
let framesRevision = 0, renderedFramesStructKey = '', renderedFramesThemeId = '', frameRenderVersion = 0, overlayThumbVersion = 0;
const DESIGN_STEP_MS = 30000, SELECT_STEP_MS = 60000, WELCOME_REMOTE_IDLE_MS = 120000;
let welcomeRemoteIdleTimer = 0, welcomeRemoteIdleDeadline = 0, welcomeRemoteSuspended = false, activeSettingsTab = 'connection';
const stepTimer = createStepTimer({
  onTick: renderStepTimer,
  onExpire: handleStepTimerExpire
});
let timelapse, videoBlob, videoExpected = false, videoProcessing = false, videoUploading = false, videoUploaded = false, videoFailed = false;
let videoSkipped = false, revealing = false, photoError = '', videoError = '';
const processing = createProcessing();
let latestPrinterAuto = false;
function isStripOnlyMode() { return settings.stripOnlyMode === true; }
function firstDesignStep() { return isStripOnlyMode() ? 2 : 1; }
function shouldShowPrintCopiesStep() { return Boolean(!settings.testMode && latestPrinterAuto); }
function syncDesignWizardMeta() {
  const stripOnly = isStripOnlyMode();
  const hasCopies = shouldShowPrintCopiesStep();
  const steps = [...(stripOnly ? [] : [1]), 2, 3, ...(hasCopies ? [4] : [])];
  const total = steps.length;
  steps.forEach((stepNum, idx) => {
    const el = $(`#design-substep-${stepNum}`);
    if (el) {
      el.textContent = `${idx + 1} / ${total}`;
      el.setAttribute('aria-label', `꾸미기 ${idx + 1} / ${total}`);
    }
  });
  const frameHome = $('#frame-home');
  const frameSpacer = $('#frame-spacer');
  if (frameHome && frameSpacer) {
    frameHome.hidden = !stripOnly;
    frameSpacer.hidden = stripOnly;
  }
  const designNext = $('#design-next');
  if (designNext) {
    designNext.textContent = hasCopies ? '다음' : '촬영하기';
  }
  if (screen === 'design') {
    if (stripOnly && designStep === 1) {
      state.layout = 'strip';
      state.customId = null;
      setDesignStep(2, { instant: true });
    } else if (!hasCopies && designStep === 4) {
      setDesignStep(3, { instant: true });
    }
  }
}
const kodakPrinter = mountKodakPrinter(document.querySelector('#settings-printer'), {
  onError: message => console.warn('Kodak print:', message),
  onStateChange: s => {
    latestPrinterAuto = Boolean(s?.auto);
    syncDesignWizardMeta();
  }
});
const resultSession = createResultSession(resetSession);
const video = $('#camera-video');
let autoSelectedRoomId = '', remoteExpiryTimer, remoteExpiryHudTimer = 0, cameraSourceChangedInDialog = false;
const faceRetouch = createFaceRetouchController({
  onStatusChange: status => {
    renderRetouchUI(status);
    if (screen === 'camera' && !capturing) {
      try { redrawCameraEffects(); } catch { /* Ignore if WebGL not active yet. */ }
    }
  }
});
const remoteCamera = createRemoteCamera({
  onStateChange: handleRemoteState,
  onStreamInterrupt: handleRemoteInterrupt
});
configureRemoteCamera(remoteCamera);

function formatRemoteExpiryKst(expiresAt, nowMs = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const readParts = ms => {
    const parts = fmt.formatToParts(new Date(ms));
    const get = type => parts.find(p => p.type === type)?.value || '00';
    return { dayKey: `${get('year')}-${get('month')}-${get('day')}`, month: Number(get('month')), day: Number(get('day')), hm: `${get('hour')}:${get('minute')}` };
  };
  const target = readParts(expiresAt);
  const current = readParts(nowMs);
  return target.dayKey === current.dayKey ? target.hm : `${target.month}/${target.day} ${target.hm}`;
}

function syncRemoteExpiryHud(rs = remoteCamera.getState()) {
  clearTimeout(remoteExpiryHudTimer);
  remoteExpiryHudTimer = 0;
  const hud = $('#remote-expiry-hud');
  if (!hud) return;
  const nowMs = Date.now();
  const expiresAt = Number(rs.expiresAt) || 0;
  const active = getCameraSource() === 'remote' && rs.status === 'connected' && expiresAt > nowMs;
  if (!active) {
    hud.hidden = true;
    hud.textContent = '';
    delete hud.dataset.expiresAt;
    return;
  }
  hud.textContent = `아이폰 · ${formatRemoteExpiryKst(expiresAt, nowMs)} 만료`;
  hud.dataset.expiresAt = String(expiresAt);
  hud.hidden = false;
  if (!document.hidden) {
    const waitMs = Math.min(Math.max(1000, expiresAt - nowMs + 250), 2147483647);
    remoteExpiryHudTimer = setTimeout(() => {
      syncRemoteExpiryHud();
      if ($('#settings-dialog')?.open) updateRemoteExpiryText();
    }, waitMs);
  }
}

function syncCameraSourceUI() {
  const source = getCameraSource();
  document.body.dataset.cameraSource = source;
  if ($('#setting-camera-source')) $('#setting-camera-source').value = source;
  if ($('#camera-source-badge')) $('#camera-source-badge').hidden = source !== 'remote' || !readyForCapture;
  syncRemoteExpiryHud();
}

function updateRemoteExpiryText(rs = remoteCamera.getState()) {
  if (!rs.roomId || rs.status !== 'waiting' || !rs.joinExpiresAt) {
    if (rs.status === 'connected') {
      const exp = Number(rs.expiresAt) || 0;
      if (exp > Date.now()) {
        $('#remote-expiry').textContent = `아이폰과 연결되어 있어요 · ${formatRemoteExpiryKst(exp)} 만료 (다음 팀 초기화 후에도 유지돼요.)`;
      } else if (exp > 0) {
        $('#remote-expiry').textContent = '아이폰 연결 세션이 만료되었어요. 새 QR을 만들어 다시 연결해 주세요.';
      } else {
        $('#remote-expiry').textContent = '아이폰과 연결되어 있어요. 다음 팀 초기화 후에도 유지돼요.';
      }
    } else {
      $('#remote-expiry').textContent = '';
    }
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
    if (rs.powerSupported) {
      if (rs.appliedPowerMode === 'suspended') {
        details.push('절전 대기 중(카메라 자동 꺼짐 · 다음 팀 시작 시 자동 켜짐)');
      } else if (rs.appliedPowerMode === 'standbyLow') {
        details.push('저전력 대기 중(촬영 준비 시 고화질 자동 복귀)');
      } else if (rs.appliedPowerMode === 'failed') {
        details.push(rs.powerError || '카메라 재시작 필요(아이폰에서 다시 켜기 눌러 주세요)');
      } else {
        details.push('제어 채널 직접 연결(대기 폴링 중지)');
      }
    } else {
      details.push('제어 채널 직접 연결(대기 폴링 중지)');
    }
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
  $('#remote-reconnect').hidden = !(rs.roomId && rs.senderJoined && (['disconnected', 'connecting', 'reconnecting'].includes(rs.status) || (rs.status === 'connected' && rs.appliedPowerMode === 'failed')));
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
  if (showQr && rs.status === 'waiting' && !document.hidden) {
    remoteExpiryTimer = setInterval(() => {
      if (document.hidden) { clearInterval(remoteExpiryTimer); return; }
      updateRemoteExpiryText();
    }, 1000);
  }
  syncCameraSourceUI();
}

function computeDesiredRemotePower(rs = remoteCamera.getState()) {
  if (rs.status !== 'connected') return null;
  if (getCameraSource() !== 'remote') {
    return { mode: 'standbyLow', reason: 'local-source' };
  }
  const settingsOpen = Boolean($('#settings-dialog')?.open);
  if (capturing) {
    return { mode: 'live', reason: 'capturing' };
  }
  if (screen === 'camera') {
    return { mode: 'live', reason: 'camera-ready' };
  }
  if (settingsOpen) {
    if (activeSettingsTab === 'remote' && !welcomeRemoteSuspended) {
      return { mode: 'live', reason: 'settings-inspect' };
    }
    if (welcomeRemoteSuspended && settings.remoteIdleAutoOff !== false) {
      return { mode: 'suspended', reason: 'welcome-idle-120s' };
    }
    return { mode: 'standbyLow', reason: 'settings' };
  }
  if (screen === 'design') {
    return designStep >= 3
      ? { mode: 'live', reason: 'design-prewarm' }
      : { mode: 'standbyLow', reason: 'design' };
  }
  if (screen === 'select') return { mode: 'standbyLow', reason: 'select' };
  if (screen === 'processing') return { mode: 'standbyLow', reason: 'processing' };
  if (screen === 'result') return { mode: 'standbyLow', reason: 'result' };
  if (welcomeRemoteSuspended && settings.remoteIdleAutoOff !== false) {
    return { mode: 'suspended', reason: 'welcome-idle-120s' };
  }
  return { mode: 'standbyLow', reason: 'welcome' };
}

function syncRemotePower(explicitReason = '') {
  const rs = remoteCamera.getState();
  document.body.dataset.remotePowerMode = rs.status === 'connected' ? (rs.appliedPowerMode || 'live') : 'idle';
  if (rs.status !== 'connected') return;
  const desired = computeDesiredRemotePower(rs);
  if (!desired) return;
  remoteCamera.setPowerProfile(desired.mode, {
    reason: explicitReason || desired.reason,
    teamRun: run
  });
}

function welcomeRemoteIdleEligible(rs = remoteCamera.getState()) {
  return (
    screen === 'welcome' &&
    !preparing &&
    !capturing &&
    !document.querySelector('dialog[open]') &&
    getCameraSource() === 'remote' &&
    settings.remoteIdleAutoOff !== false &&
    rs.status === 'connected' &&
    Boolean(rs.powerSupported) &&
    !welcomeRemoteSuspended
  );
}

function syncWelcomeRemoteIdle(reset = true) {
  clearTimeout(welcomeRemoteIdleTimer);
  welcomeRemoteIdleTimer = 0;
  if (!welcomeRemoteIdleEligible()) {
    welcomeRemoteIdleDeadline = 0;
    delete document.body.dataset.welcomeRemoteIdleExpiresAt;
    return;
  }
  if (reset || !welcomeRemoteIdleDeadline) {
    welcomeRemoteIdleDeadline = Date.now() + WELCOME_REMOTE_IDLE_MS;
  }
  document.body.dataset.welcomeRemoteIdleExpiresAt = String(welcomeRemoteIdleDeadline);
  const remaining = welcomeRemoteIdleDeadline - Date.now();
  if (remaining <= 0) {
    welcomeRemoteSuspended = true;
    welcomeRemoteIdleDeadline = 0;
    delete document.body.dataset.welcomeRemoteIdleExpiresAt;
    faceRetouch.releaseWorker();
    syncRemotePower('welcome-idle-120s');
    return;
  }
  welcomeRemoteIdleTimer = setTimeout(() => {
    welcomeRemoteIdleTimer = 0;
    if (!welcomeRemoteIdleEligible()) return;
    welcomeRemoteSuspended = true;
    welcomeRemoteIdleDeadline = 0;
    delete document.body.dataset.welcomeRemoteIdleExpiresAt;
    faceRetouch.releaseWorker();
    syncRemotePower('welcome-idle-120s');
  }, remaining);
}

function handleRemoteState(rs) {
  if (rs.status !== 'connected') {
    welcomeRemoteSuspended = false;
  }
  if (rs.status === 'connected' && rs.roomId && rs.roomId !== autoSelectedRoomId) {
    autoSelectedRoomId = rs.roomId;
    welcomeRemoteSuspended = false;
    setCameraSource('remote');
    toast('아이폰 후면 카메라가 연결되었어요.');
    if (screen === 'camera' && !capturing && !preparing) prepareCapture();
  } else if (rs.status === 'connected' && getCameraSource() === 'remote' && screen === 'camera' && !capturing && !preparing && !readyForCapture && rs.appliedPowerMode !== 'failed' && rs.powerTransition !== 'error') {
    prepareCapture();
  }
  document.body.dataset.remotePowerMode = rs.status === 'connected' ? (rs.appliedPowerMode || 'live') : 'idle';
  renderRemoteUI(rs);
  if (rs.status === 'connected' && rs.controlChannelOpen) {
    syncRemotePower();
    syncWelcomeRemoteIdle(false);
  } else {
    syncWelcomeRemoteIdle(false);
  }
}

function handleRemoteInterrupt(error) {
  remoteCamera.cancelPendingLiveGate('abort');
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
function renderStepTimer(info) {
  document.body.dataset.stepTimerState = info.state;
  document.body.dataset.stepTimerKey = info.key || '';
  const hud = $('#step-timer-hud');
  if (!hud) return;
  const active = (info.state === 'running' || info.state === 'paused') && (screen === 'design' || screen === 'select');
  hud.hidden = !active;
  hud.dataset.stepTimer = active ? (info.key || '') : '';
  hud.dataset.timerState = info.state;
  hud.dataset.remainingMs = String(Math.round(info.remainingMs));
  hud.dataset.timerWarning = String(Boolean(info.warning));
  const label = hud.querySelector('.step-timer-value');
  if (label && active) {
    label.textContent = String(info.secondsLeft);
    hud.setAttribute('aria-label', `남은 시간 ${info.secondsLeft}초`);
  }
}
function handleStepTimerExpire(key) {
  if (document.querySelector('dialog[open]')) return;
  if (screen === 'design') {
    if (key === 'design-1' && designStep === 1) { setDesignStep(2); return; }
    if (key === 'design-2' && designStep === 2) { setDesignStep(3); return; }
    if (key === 'design-3' && designStep === 3) {
      if (shouldShowPrintCopiesStep()) setDesignStep(4);
      else prepareCapture();
      return;
    }
    if (key === 'design-4' && designStep === 4) { prepareCapture(); return; }
  } else if (screen === 'select' && key === 'select' && !completingSelection) {
    slotSwapper?.cancelPending();
    const finalIndices = fillSelectionIndices(selectedIndices, state.shots.length, 4);
    if (!finalIndices.length) return;
    completingSelection = true;
    selectedIndices = finalIndices;
    renderSelection({ skipPreview: true });
    completeSelection([...finalIndices]);
  }
}
function syncCaptionCloseupCSS() {
  const paper = document.querySelector('[data-caption-paper]');
  const viewport = $('#caption-viewport');
  if (!paper) return null;
  const omitted = config().customFrame?.showCaption === false;
  const viewportRect = viewport?.getBoundingClientRect() || null;
  // Measure un-transformed layout dimensions so repeated calls never double-scale.
  const unW = paper.offsetWidth;
  const unH = paper.offsetHeight;
  const paperRect = (viewportRect && unW > 0 && unH > 0)
    ? {
        left: viewportRect.left + (viewportRect.width - unW) / 2,
        top: viewportRect.top + (viewportRect.height - unH) / 2,
        width: unW,
        height: unH
      }
    : paper.getBoundingClientRect();
  const spec = computeCaptionCloseup(state.layout, !omitted, paperRect, viewportRect);
  paper.dataset.closeup = String(spec.active);
  paper.style.setProperty('--closeup-ty', `${spec.tyPx.toFixed(2)}px`);
  paper.style.setProperty('--closeup-scale', spec.zoom.toFixed(4));
  // CSS +Y points down while Three.js +Y points up, so rotateX has opposite sign.
  paper.style.setProperty('--closeup-rx', `${(-spec.rotX * 180 / Math.PI).toFixed(2)}deg`);
  paper.style.setProperty('--closeup-ry', `${(spec.rotY * 180 / Math.PI).toFixed(2)}deg`);
  return { omitted, paperRect, viewportRect, spec };
}
function runCssCardFlip(fromRect) {
  if (!fromRect || !fromRect.width || !fromRect.height) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const paper = document.querySelector('.frame-stage [data-paper]');
  if (!paper || typeof paper.animate !== 'function') return;
  const toRect = paper.getBoundingClientRect();
  if (!toRect.width || !toRect.height) return;
  const dx = (fromRect.left + fromRect.width / 2) - (toRect.left + toRect.width / 2);
  const dy = (fromRect.top + fromRect.height / 2) - (toRect.top + toRect.height / 2);
  const sx = fromRect.width / toRect.width;
  const sy = fromRect.height / toRect.height;
  paper.animate([
    { offset: 0, transform: `perspective(1200px) translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy}) rotateY(0deg) rotateZ(0deg)` },
    { offset: 0.34, transform: `perspective(1200px) translate3d(${dx * 0.45}px, ${dy * 0.45}px, 90px) scale(${(sx + 1) / 2}, ${(sy + 1) / 2}) rotateY(-22deg) rotateZ(-3.5deg)` },
    { offset: 0.78, transform: 'perspective(1200px) translate3d(0, 0, 8px) scale(1, 1) rotateY(4deg) rotateZ(0.8deg)' },
    { offset: 1, transform: 'perspective(1200px) translate3d(0, 0, 0) scale(1, 1) rotateY(0deg) rotateZ(0deg)' }
  ], { duration: 960, easing: 'ease-out' });
}
function showScreen(next) {
  if (screen !== next) run++;
  if (next !== 'camera') {
    remoteCamera.cancelPendingLiveGate('screen-change');
    faceRetouch.stopTracking({ clear: true });
    detachCamera(video);
  }
  if (next !== 'welcome') {
    welcomeRemoteSuspended = false;
  }
  if (next !== 'design') {
    stepTransitionToken++;
    printStage?.setActive(false);
    if ($('#design-3d-stage')) $('#design-3d-stage').dataset.flying = 'false';
    delete document.body.dataset.printStageVisible;
  }
  if (next !== 'design' && next !== 'select') stepTimer.stop();
  if (next !== 'select') slotSwapper?.cancelPending();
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
  syncRemotePower(`screen-${next}`);
  syncWelcomeRemoteIdle(true);
}
function config(shots = [], extra = {}) {
  return {
    layout: state.layout,
    themeId: state.themeId,
    overlayId: state.overlayId,
    datePosition: 'bottom-right',
    captionFont: state.captionFont,
    message: state.message,
    school: settings.school,
    logo: settings.logo,
    customFrame: settings.customFrames.find(frame => frame.id === state.customId),
    capturedAt: state.capturedAt || Date.now(),
    shots,
    ...extra
  };
}
function freshState() {
  return {
    layout: 'strip',
    themeId: 'white',
    overlayId: 'none',
    datePosition: 'bottom-right',
    captionFont: 'gothic',
    printSheets: 1,
    customId: null,
    message: '',
    filterId: 'natural',
    retouchOn: Boolean(settings.retouchEnabled !== false && settings.retouchDefaultOn === true),
    capturedAt: null,
    shots: []
  };
}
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
  const g = geometry(state.layout);
  document.querySelectorAll('[data-paper]').forEach(paper => {
    paper.style.setProperty('--paper-aspect', `${g.width} / ${g.height}`);
    paper.style.setProperty('--caption-top', `${g.footer.messageY / g.height * 100 - 1.8}%`);
  });
  document.body.dataset.paperLayout = state.layout;
  const omitted = config().customFrame?.showCaption === false;
  if ($('#caption-note')) $('#caption-note').textContent = omitted ? '이 완성형 프레임에는 문구·학교명·로고가 추가되지 않아요.' : '비워두면 문구 없이 완성돼요.';
  // Caption highlight box is drawn directly on the canvas so it aligns identically in 2D and 3D WebGL closeup.
  if ($('.caption-highlight')) $('.caption-highlight').hidden = true;
  if ($('.caption-callout')) $('.caption-callout').hidden = omitted;
  document.querySelectorAll('[data-caption-font]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.captionFont === state.captionFont)));
  const isStrip = state.layout === 'strip';
  document.querySelectorAll('[data-print-sheets]').forEach(b => {
    const sheets = Number(b.dataset.printSheets) === 2 ? 2 : 1;
    const selected = state.printSheets === sheets;
    const labelEl = b.querySelector('[data-copies-label]') || b;
    labelEl.textContent = isStrip ? `${sheets * 2}장` : `${sheets}장`;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-pressed', String(selected));
  });
  syncDesignWizardMeta();
  if (screen === 'design' && designStep === 3) syncCaptionCloseupCSS();
}
async function updatePreview({ pulse = false } = {}) {
  const version = ++previewVersion;
  const showGuide = screen === 'design' && designStep === 3;
  try {
    const canvas = await compose(config([], { showCaptionGuide: showGuide }), document.createElement('canvas'));
    if (version !== previewVersion) return null;
    for (const id of ['design-preview', 'message-preview']) {
      const target = $(`#${id}`);
      if (!target) continue;
      target.width = canvas.width; target.height = canvas.height;
      target.getContext('2d').drawImage(canvas, 0, 0);
    }
    printStage?.setTexture(canvas, { layout: state.layout, themeId: state.themeId, pulse });
    canvas.width = 0;
    return true;
  } catch (error) { toast(error.message); return null; }
}
function releaseContainerCanvases(container) {
  container?.querySelectorAll('canvas').forEach(c => { c.width = 0; c.height = 0; });
}
function syncFrameSelectionState() {
  $('#frame-options').querySelectorAll('[data-theme-id]').forEach(button => {
    const selected = button.dataset.themeId === state.themeId;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  $('#overlay-options').querySelectorAll('[data-overlay]').forEach(button => {
    button.setAttribute('aria-pressed', String(state.overlayId === button.dataset.overlay));
  });
  const clearBtn = $('#overlay-options').querySelector('[data-custom-clear="true"]');
  if (clearBtn) clearBtn.setAttribute('aria-pressed', String(!state.customId));
  $('#overlay-options').querySelectorAll('[data-custom-id]').forEach(button => {
    const selected = state.customId === button.dataset.customId;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}
function updateOverlayThumbnails() {
  const version = ++overlayThumbVersion;
  const baseCfg = { ...config(), customFrame: null, message: '', school: '', logo: null, includeDate: false };
  $('#overlay-options').querySelectorAll('[data-overlay]').forEach(button => {
    const mini = button.querySelector('canvas.overlay-mini');
    if (!mini) return;
    const scratch = document.createElement('canvas');
    compose({ ...baseCfg, overlayId: button.dataset.overlay }, scratch, 96)
      .then(() => {
        if (version !== overlayThumbVersion || !mini.isConnected) return;
        mini.width = scratch.width;
        mini.height = scratch.height;
        mini.getContext('2d').drawImage(scratch, 0, 0);
      })
      .catch(() => {})
      .finally(() => { scratch.width = 0; scratch.height = 0; });
  });
}
function renderFrames({ force = false } = {}) {
  const container = $('#frame-options');
  const designs = $('#overlay-options');
  const custom = settings.customFrames.filter(item => item.layout === state.layout);
  const structKey = `${state.layout}|${framesRevision}|${custom.map(f => `${f.id}:${f.name}:${f.showCaption !== false}`).join(',')}`;
  if (!force && structKey === renderedFramesStructKey) {
    syncFrameSelectionState();
    if (renderedFramesThemeId !== state.themeId) {
      renderedFramesThemeId = state.themeId;
      updateOverlayThumbnails();
    }
    return;
  }
  renderedFramesStructKey = structKey;
  renderedFramesThemeId = state.themeId;
  const myFrameVersion = ++frameRenderVersion;
  releaseContainerCanvases(container);
  container.replaceChildren();
  const baseCfg = { ...config(), overlayId: 'none', customFrame: null, message: '', school: '', logo: null, includeDate: false };
  for (const theme of THEMES) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option';
    button.dataset.themeId = theme.id;
    const selected = theme.id === state.themeId;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
    const swatch = document.createElement('canvas'); swatch.className = 'frame-swatch';
    const scratch = document.createElement('canvas');
    compose({ ...baseCfg, themeId: theme.id }, scratch, 48)
      .then(() => {
        if (myFrameVersion !== frameRenderVersion || !swatch.isConnected) return;
        swatch.width = scratch.width;
        swatch.height = scratch.height;
        swatch.getContext('2d').drawImage(scratch, 0, 0);
      })
      .catch(() => {})
      .finally(() => { scratch.width = 0; scratch.height = 0; });
    const label = document.createElement('span'); label.textContent = theme.name;
    button.append(swatch, label);
    button.addEventListener('click', () => { state.themeId = theme.id; renderFrames(); updatePreview({ pulse: true }); });
    container.append(button);
  }
  releaseContainerCanvases(designs);
  designs.replaceChildren();
  for (const overlay of BUILTIN_OVERLAYS) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option overlay-option';
    button.dataset.overlay = overlay.id; button.setAttribute('aria-pressed', String(state.overlayId === overlay.id));
    const mini = document.createElement('canvas'); mini.className = 'overlay-mini';
    const label = document.createElement('span'); label.textContent = overlay.name; button.append(mini, label);
    button.addEventListener('click', () => { state.overlayId = overlay.id; applyBranding(); renderFrames(); updatePreview({ pulse: true }); });
    designs.append(button);
  }
  updateOverlayThumbnails();
  if (custom.length) {
    const clear = document.createElement('button'); clear.type = 'button'; clear.className = 'frame-option';
    clear.dataset.customClear = 'true';
    clear.textContent = '우리 반 프레임 없음'; clear.setAttribute('aria-pressed', String(!state.customId));
    clear.addEventListener('click', () => { state.customId = null; applyBranding(); renderFrames(); updatePreview({ pulse: true }); });
    designs.append(clear);
  }
  for (const frame of custom) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'frame-option custom';
    button.dataset.customId = frame.id;
    button.classList.toggle('selected', state.customId === frame.id); button.setAttribute('aria-pressed', String(state.customId === frame.id));
    const image = document.createElement('img');
    frameSource(frame.id).then(src => { if (myFrameVersion === frameRenderVersion && image.isConnected) image.src = src; }).catch(() => {});
    image.alt = ''; image.className = 'frame-swatch';
    const label = document.createElement('span'); label.textContent = frame.name;
    button.append(image, label);
    button.addEventListener('click', () => { state.customId = frame.id; applyBranding(); renderFrames(); updatePreview({ pulse: true }); });
    designs.append(button);
  }
}
function updateLayoutButtons() {
  document.querySelectorAll('[data-layout]').forEach(button => {
    const selected = button.dataset.layout === state.layout;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
  });
}
function syncDesignStageForStep(step, { prevStep, fromRect, instant = false } = {}) {
  const stageEl = $('#design-3d-stage');
  const omitted = config().customFrame?.showCaption === false;
  const webgl = Boolean(printStage?.isWebGL());
  document.body.dataset.printStageWebgl = String(webgl);
  if (step === 1 || step === 4) {
    if (stageEl) stageEl.dataset.flying = 'false';
    delete document.body.dataset.printStageVisible;
    printStage?.setActive(false);
    return;
  }
  if (step === 2) {
    const toRect = document.querySelector('.frame-stage [data-paper]')?.getBoundingClientRect();
    if (webgl && toRect?.width && toRect?.height) {
      document.body.dataset.printStageVisible = 'true';
      if (!instant && prevStep === 1 && fromRect) {
        if (stageEl) stageEl.dataset.flying = 'true';
        const token = stepTransitionToken;
        printStage.flyFromCardToFrame({
          fromRect,
          toRect,
          layout: state.layout,
          themeId: state.themeId,
          onDone: () => {
            if (token === stepTransitionToken && stageEl) stageEl.dataset.flying = 'false';
          }
        });
      } else {
        if (stageEl) stageEl.dataset.flying = 'false';
        printStage.showFrameInstant({ toRect, layout: state.layout, themeId: state.themeId });
      }
    } else {
      delete document.body.dataset.printStageVisible;
      if (!instant && prevStep === 1 && fromRect) runCssCardFlip(fromRect);
    }
    return;
  }
  if (step === 3) {
    const info = syncCaptionCloseupCSS();
    const paperRect = info?.paperRect;
    const viewportRect = info?.viewportRect;
    if (webgl && paperRect?.width && paperRect?.height) {
      document.body.dataset.printStageVisible = 'true';
      if (stageEl) stageEl.dataset.flying = 'false';
      if (!instant && prevStep === 2) {
        printStage.focusFooter({
          fromRect,
          paperRect,
          viewportRect,
          layout: state.layout,
          themeId: state.themeId,
          showCaption: !omitted
        });
      } else {
        printStage.showCaptionInstant({
          paperRect,
          viewportRect,
          layout: state.layout,
          themeId: state.themeId,
          showCaption: !omitted
        });
      }
    } else {
      delete document.body.dataset.printStageVisible;
    }
  }
}
function setDesignStep(step, { instant = false } = {}) {
  if (step === 1 && isStripOnlyMode()) {
    state.layout = 'strip';
    state.customId = null;
    step = 2;
    instant = true;
  }
  if (step === 4 && !shouldShowPrintCopiesStep()) {
    step = 3;
    instant = true;
  }
  const prevStep = designStep;
  const myToken = ++stepTransitionToken;
  let fromRect = null;
  if (!instant && screen === 'design') {
    if (prevStep === 1 && step === 2) {
      fromRect = document.querySelector(`[data-layout="${state.layout}"] .format-art svg`)?.getBoundingClientRect() || null;
    } else if (prevStep === 2 && step === 3) {
      fromRect = document.querySelector('.frame-stage [data-paper]')?.getBoundingClientRect() || null;
    }
  }
  stepTimer.stop();
  designStep = step; document.body.dataset.wizardStep = String(step);
  document.querySelectorAll('[data-design-step]').forEach(panel => { panel.hidden = Number(panel.dataset.designStep) !== step; });
  applyBranding();
  if (step === 2 || !renderedFramesStructKey) renderFrames();
  updateLayoutButtons();
  if (screen === 'design') {
    stepTimer.start(DESIGN_STEP_MS, { key: `design-${step}`, warnAtMs: 10000 });
    if (document.querySelector('dialog[open]')) stepTimer.pause();
    syncRemotePower(step >= 3 ? 'design-prewarm' : 'design');
  }
  const stageArgs = { prevStep, fromRect, instant };
  if (step === 1 || step === 4) {
    syncDesignStageForStep(step, stageArgs);
    if (step === 1) updatePreview();
  } else {
    updatePreview().then(ok => {
      if (!ok || myToken !== stepTransitionToken || screen !== 'design' || designStep !== step) return;
      syncDesignStageForStep(step, stageArgs);
    });
  }
}
function enterDesign(step = 1) { showScreen('design'); setDesignStep(step, { instant: true }); }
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
  // Design substeps (30s each) and 6-shot selection (60s) have dedicated step timers;
  // keep the 120s idle reset for camera standby without conflicting with them.
  return !preparing && !capturing && !document.querySelector('dialog[open]') && (screen === 'camera' && readyForCapture);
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
for (const name of ['pointerdown','keydown','input']) document.addEventListener(name,()=>{syncIdle(); if (screen === 'welcome' && !welcomeRemoteSuspended) syncWelcomeRemoteIdle(true);},{passive:true});
function beginWelcome() {
  welcomeRemoteSuspended = false;
  unlockAudio();
  warmCamera().catch(() => {});
  if (isStripOnlyMode()) {
    state.layout = 'strip';
    state.customId = null;
  }
  enterDesign(firstDesignStep());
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
  button.append(art,name);$('#layout-options').append(button);
}
document.querySelectorAll('[data-layout]').forEach(button => button.addEventListener('click', () => {
  state.layout = button.dataset.layout; state.customId = null; state.datePosition = 'bottom-right'; applyBranding(); updateLayoutButtons(); updatePreview();
}));
function updateMessage() {
  const field = $('#message'); if (characterCount(field.value) > 20) field.value = truncate(field.value,20);
  state.message = field.value; $('#message-count').textContent = `${characterCount(field.value)} / 20`;
  $('#message-clear').hidden=!field.value;
  clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview,60);
}
$('#message-clear').addEventListener('click',()=>{$('#message').value='';updateMessage();$('#message').focus();});
document.querySelectorAll('[data-caption-font]').forEach(button=>button.addEventListener('click',()=>{state.captionFont=button.dataset.captionFont;applyBranding();updatePreview();}));
document.querySelectorAll('[data-print-sheets]').forEach(button=>button.addEventListener('click',()=>{state.printSheets=Number(button.dataset.printSheets)===2?2:1;applyBranding();}));
document.querySelectorAll('.message-presets button').forEach(button=>button.addEventListener('click',()=>{ $('#message').value=button.textContent; updateMessage(); }));
$('#message').addEventListener('input', event => { if (!event.isComposing) updateMessage(); });
$('#message').addEventListener('compositionend', updateMessage);
$('#message').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); event.target.blur(); }
});
$('#design-home').addEventListener('click', () => { if (!preparing && !capturing) resetSession(); });
$('#frame-home')?.addEventListener('click', () => { if (!preparing && !capturing) resetSession(); });
$('#shape-next').addEventListener('click', () => { if (!preparing && !capturing && screen === 'design' && designStep === 1) setDesignStep(2); });
$('#frame-next').addEventListener('click', () => { if (!preparing && !capturing && screen === 'design' && designStep === 2) setDesignStep(3); });
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
function ensureRun(id) {
  if (id !== run || document.hidden || screen !== 'camera') throw new Error('촬영이 중단됐어요. 카메라를 다시 확인한 뒤 촬영해 주세요.');
}
function resetCaptureUI() {
  document.body.dataset.captureState = 'preparing';
  $('#camera-error').hidden = true; $('#camera-retry').hidden = true;
  $('#countdown').textContent = ''; $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
  $('#camera-placeholder p').textContent = getCameraSource() === 'remote' ? '아이폰 고화질 영상을 준비하고 있어요.' : '카메라를 준비하고 있어요.';
  $('#camera-placeholder').hidden = false;
  $('#filter-controls').hidden = true; $('#capture-start').hidden = true; $('#capture-controls').hidden = true;
  $('#capture-label').hidden = true;
  $('#capture-abort').hidden = true; $('#capture-freeze').hidden = true;
  $('#capture-freeze').width = 0;
  document.querySelectorAll('.shot-dots i').forEach(dot=>delete dot.dataset.active);
}
function syncFaceRetouchConfig() {
  faceRetouch.configure({
    enabled: settings.retouchEnabled !== false,
    participantOn: Boolean(settings.retouchEnabled !== false && state.retouchOn),
    strongAllowed: settings.retouchStrong === true,
    preset: settings.retouchPreset === 'balanced' ? 'balanced' : 'subtle'
  });
}
function renderRetouchUI(status = faceRetouch.getStatus()) {
  const wrap = $('#retouch-controls');
  const offBtn = $('#retouch-off');
  const onBtn = $('#retouch-on');
  const note = $('#retouch-status');
  if (!wrap || !offBtn || !onBtn || !note) return;

  const featureEnabled = settings.retouchEnabled !== false;
  const shaderOk = hasCameraRetouchShader();
  const showControls = featureEnabled && shaderOk && screen === 'camera' && readyForCapture && !capturing && !preparing;
  wrap.hidden = !featureEnabled || !shaderOk;
  wrap.dataset.strong = String(settings.retouchStrong === true);
  wrap.dataset.state = status.state || 'idle';

  const broken = status.state === 'auto-off' || status.state === 'unsupported';
  const effectiveOn = Boolean(featureEnabled && state.retouchOn && !broken);
  offBtn.setAttribute('aria-pressed', String(!effectiveOn));
  onBtn.setAttribute('aria-pressed', String(effectiveOn));
  onBtn.disabled = broken || !shaderOk || capturing || preparing;
  offBtn.disabled = !shaderOk || capturing || preparing;
  onBtn.textContent = settings.retouchStrong === true ? '보정 켜기 (강하게)' : '보정 켜기';

  let noteText = '';
  let noteState = status.state || 'idle';
  if (featureEnabled && shaderOk && (showControls || screen === 'camera')) {
    if (status.state === 'loading' && state.retouchOn) {
      noteText = '보정 준비 중 · 준비 전에도 바로 촬영할 수 있어요.';
    } else if (status.state === 'degraded' && state.retouchOn) {
      noteText = '기본 보정 적용 · 프레임 안정화를 위해 약하게 동작해요.';
    } else if (status.state === 'auto-off' || status.state === 'unsupported') {
      noteText = '보정 일시 해제 · 기본 색감 필터로 촬영해요.';
    }
  }
  note.textContent = noteText;
  note.dataset.state = noteState;
  note.hidden = !noteText;
  if (screen === 'camera') fitCameraPreview();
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
$('#retouch-off')?.addEventListener('click', () => {
  if (capturing || preparing) return;
  state.retouchOn = false;
  syncFaceRetouchConfig();
  renderRetouchUI();
  try { redrawCameraEffects(); } catch { /* Ignore if WebGL unavailable. */ }
});
$('#retouch-on')?.addEventListener('click', () => {
  if (capturing || preparing || settings.retouchEnabled === false) return;
  const st = faceRetouch.getStatus();
  if (st.state === 'auto-off' || st.state === 'unsupported') return;
  state.retouchOn = true;
  syncFaceRetouchConfig();
  renderRetouchUI();
  try { redrawCameraEffects(); } catch { /* Ignore if WebGL unavailable. */ }
});
function cameraFailure(error) {
  $('#scene-transition').classList.remove('active'); $('#scene-transition').style.removeProperty('transition-duration');
  capturing = false; remoteCamera.setCaptureActive(false); timelapse?.cancel(); timelapse = null;
  faceRetouch.stopTracking({ clear: true });
  state.shots.forEach(shot=>shot.width=0); state.shots=[];
  $('#settings-open').disabled = false;
  document.body.dataset.captureState = 'error';
  readyForCapture = false; $('#capture-start').hidden = true; $('#filter-controls').hidden = true;
  $('#camera-source-badge').hidden = true;
  $('#capture-controls').hidden = false; $('#capture-label').hidden = true; $('#countdown').textContent = '';
  $('#camera-placeholder').hidden = true; $('#camera-error').textContent = error.message; $('#camera-error').hidden = false;
  $('#camera-intro').hidden = true; $('#camera-window').classList.remove('is-intro');
  $('#camera-retry').hidden = false;
  $('#capture-abort').hidden = true; $('#capture-freeze').hidden = true; $('#capture-freeze').width = 0;
  syncIdle();
  fitCameraPreview();
}
async function prepareCapture() {
  if (capturing || preparing) return;
  stepTimer.stop();
  welcomeRemoteSuspended = false;
  preparing = true; readyForCapture = false; $('#message').blur();
  try {
    if (getCameraSource() === 'remote') {
      remoteCamera.setPowerProfile('live', { reason: 'camera-ready', teamRun: run + 1 });
    }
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
    await startCamera(video, { teamRun: id }); ensureRun(id);
    syncFaceRetouchConfig();
    const canvas = document.createElement('canvas'); canvas.id = 'camera-filtered';
    $('#camera-filtered').replaceWith(canvas);
    const available = prepareCameraEffects(video,canvas,{ratio:geometry(state.layout).ratio,mirror:settings.mirror,filterId:state.filterId,retouch:settings.retouchEnabled !== false ? faceRetouch : null,onError:error => {
      if (screen === 'camera') { run++; cameraFailure(error); }
    },onRetouchError:() => {
      // Retouch failure is strictly isolated from cameraFailure: keep 6 filters and capture working.
      faceRetouch.triggerAutoOff('보정 셰이더를 준비하지 못해 일시 해제했어요.');
    }});
    renderFilters(available); $('#filter-note').hidden = available;
    $('#camera-placeholder').hidden = true; $('#filter-controls').hidden = false;
    $('#capture-controls').hidden = false; document.body.dataset.captureState = 'ready';
    $('#capture-start').hidden = false;
    readyForCapture = true;
    preparing = false;
    renderRetouchUI();
    syncCameraSourceUI();
    fitCameraPreview();
  } catch (error) { if (screen === 'camera') cameraFailure(error); else toast(error.message); }
  finally { preparing = false; renderRetouchUI(); syncIdle(); $('#settings-open').disabled = capturing || screen === 'processing'; $('#scene-transition').classList.remove('active'); }
}
async function beginCapture() {
  if (capturing || preparing || !readyForCapture) return;
  if (getCameraSource() === 'remote' && !remoteCamera.isLiveReadyForCapture()) {
    cameraFailure(new Error('아이폰 고화질 영상이 아직 준비되지 않았어요. 잠시 후 다시 시도해 주세요.'));
    return;
  }
  readyForCapture = false;
  syncCameraSourceUI();
  unlockAudio();
  const id = ++run;
  timelapse?.cancel(); timelapse = null;
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = '';
  $('#processing-error').hidden = true; $('#processing-back').hidden = true;
  capturing = true; remoteCamera.setCaptureActive(getCameraSource() === 'remote'); syncRemotePower('capturing'); $('#settings-open').disabled = true; state.shots = []; state.capturedAt = null;
  syncIdle();
  try {
    $('#scene-transition').style.transitionDuration = '180ms'; $('#scene-transition').classList.add('active');
    await delay(180); ensureRun(id);
    document.body.dataset.captureState = 'intro'; $('#capture-controls').hidden = true;
    $('#filter-controls').hidden = true; $('#capture-start').hidden = true;
    $('#capture-abort').hidden = false; fitCameraPreview();
    const frame = $('#camera-window');
    ensureRun(id); frame.classList.add('is-intro');
    $('#camera-intro').hidden = false; $('#camera-intro').dataset.startedAt = String(performance.now());
    $('#scene-transition').classList.remove('active');
    await delay(2000); ensureRun(id);
    if (getCameraSource() === 'remote' && !remoteCamera.isLiveReadyForCapture()) {
      throw new Error('아이폰 카메라 연결이 끊겼거나 고화질 화면이 멈췄어요. 아이폰을 확인한 뒤 다시 촬영해 주세요.');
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
    remoteCamera.cancelPendingLiveGate('capture-error');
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
function clearSelection(){
  selectionPreviewVersion++;
  slotSwapper?.cancelPending();
  if ($('#selection-swap-status')) $('#selection-swap-status').textContent = '';
  $('#shot-selection').querySelectorAll('canvas').forEach(c=>c.width=0);
  $('#shot-selection').replaceChildren();
  const preview = $('#selection-preview');
  if (preview) { preview.width = 0; preview.height = 0; delete preview.dataset.selectedOrder; }
  if (selectionPreviewScratch) { selectionPreviewScratch.width = 0; selectionPreviewScratch.height = 0; }
  selectedIndices=[];
}
async function updateSelectionPreview() {
  if (screen !== 'select') return;
  const version = ++selectionPreviewVersion;
  const partialShots = Array.from({ length: 4 }, (_, slot) => selectedIndices[slot] !== undefined ? state.shots[selectedIndices[slot]] : null);
  const previewWidth = state.layout === 'strip' ? 360 : state.layout === 'postcard' ? 720 : 540;
  try {
    selectionPreviewScratch ||= document.createElement('canvas');
    const canvas = await compose(config(partialShots), selectionPreviewScratch, previewWidth);
    if (version !== selectionPreviewVersion || screen !== 'select') return;
    const target = $('#selection-preview');
    if (!target) return;
    target.width = canvas.width;
    target.height = canvas.height;
    target.getContext('2d').drawImage(canvas, 0, 0);
    target.dataset.selectedOrder = selectedIndices.join(',');
    target.dataset.renderVersion = String(version);
    slotSwapper?.sync();
  } catch (error) {
    if (version === selectionPreviewVersion) toast(error.message);
  }
}
function renderSelection({ skipPreview = false } = {}){
  $('#selection-count').textContent=`${selectedIndices.length} / 4 선택됨`;$('#selection-confirm').disabled=selectedIndices.length!==4;
  $('#shot-selection').querySelectorAll('button').forEach((button,i)=>{const order=selectedIndices.indexOf(i);button.setAttribute('aria-pressed',String(order>=0));button.querySelector('.selection-order').textContent=order>=0?String(order+1):'';});
  slotSwapper?.sync();
  if (!skipPreview) updateSelectionPreview();
}
function showSelection(){
  completingSelection = false;
  clearSelection();showScreen('select');applyBranding();
  state.shots.forEach((shot,i)=>{const button=document.createElement('button');button.type='button';button.className='shot-choice';button.setAttribute('aria-label',`${i+1}번째 사진`);
  const preview=document.createElement('canvas');preview.width=Math.min(640,shot.width);preview.height=Math.round(preview.width*shot.height/shot.width);preview.getContext('2d').drawImage(shot,0,0,preview.width,preview.height);
  const badge=document.createElement('span');badge.className='selection-order';button.append(preview,badge);
  button.addEventListener('click',()=>{if(completingSelection)return;slotSwapper?.cancelPending();const at=selectedIndices.indexOf(i);if(at>=0)selectedIndices.splice(at,1);else if(selectedIndices.length<4)selectedIndices.push(i);renderSelection();});$('#shot-selection').append(button);
  });renderSelection();
  stepTimer.start(SELECT_STEP_MS, { key: 'select', warnAtMs: 10000 });
  if (document.querySelector('dialog[open]')) stepTimer.pause();
}
$('#selection-reset').addEventListener('click',()=>{if(completingSelection)return;slotSwapper?.cancelPending();if($('#selection-swap-status'))$('#selection-swap-status').textContent='';selectedIndices=[];renderSelection();});
$('#selection-confirm').addEventListener('click',()=>{if(completingSelection||selectedIndices.length!==4)return;slotSwapper?.cancelPending();completingSelection=true;stepTimer.stop();completeSelection([...selectedIndices]);});
function processingFailure(error){
  const hasUnsavedPhoto = Boolean(resultBlob && !uploaded && !queuedCurrentUpload);
  const suffix = hasUnsavedPhoto ? ' 지금 벗어나면 사진이 사라져요. 먼저 ‘이 기기에 사진 저장’으로 저장해 주세요.' : '';
  photoError = `${error?.message || '처리 중 문제가 생겼어요.'}${suffix}`;
  if (hasUnsavedPhoto && !queueSaveError) queueSaveError = error?.message || '기기 임시 보관에 실패했어요.';
  renderProcessingError();
  $('#upload-retry').hidden = !resultBlob;
  $('#photo-only').hidden = true;
  $('#offline-save-next').hidden = true;
  $('#local-download-photo').hidden = !resultBlob;
  $('#local-download-video').hidden = !videoBlob;
  $('#processing-back').hidden = false;
}
async function requestPhotoQrDataUrl(targetUploadId) {
  if (settings.testMode || !session.paired || navigator.onLine === false) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch('/api/photos/qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: targetUploadId }),
      signal: controller.signal
    });
    if (response.status === 401) {
      session.paired = false;
      refreshPairUI();
      return '';
    }
    if (!response.ok) return '';
    const data = await response.json().catch(() => ({}));
    return typeof data?.qr === 'string' && data.qr.startsWith('data:image/') ? data.qr : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}
async function completeSelection(indices){
  // Release rejected stills now; finish() synchronously prunes the matching clip buffers.
  const chosen=indices.map(i=>state.shots[i]);state.shots.forEach((s,i)=>{if(!indices.includes(i))s.width=0;});state.shots=chosen;clearSelection();
  try{
    uploadId = crypto.randomUUID(); const movieId = uploadId;
    const printSheetsForTeam = state.printSheets === 2 ? 2 : 1;
    resultUrl = ''; resultQrDataUrl = ''; resultExpiresAt = 0; resultContinuationToken = '';
    queuedCurrentUpload = false; queueSaveError = ''; offlineQueuedResult = false;
    const finalConfig = config(state.shots);
    capturing = false; showScreen('processing'); processing.start(videoExpected);
    const processingRun = run;
    // Fetch deterministic pickup QR once so saved 1x PNG & 2x supersampled print canvas embed the exact pickup QR at bottom-left.
    // Timelapse uses finalConfig without qrDataUrl so video stays clean.
    const shouldAutoPrint = Boolean(!settings.testMode && kodakPrinter?.snapshot().auto);
    const qrPromise = requestPhotoQrDataUrl(movieId);
    const photoJob = (async () => {
      const embeddedQr = await qrPromise;
      const canvas = await compose({ ...finalConfig, qrDataUrl: embeddedQr }, document.createElement('canvas'));
      try { return await toBlob(canvas); }
      finally { canvas.width = 0; canvas.height = 0; }
    })();
    const printCanvasJob = shouldAutoPrint ? (async () => {
      const embeddedQr = await qrPromise;
      return compose({ ...finalConfig, qrDataUrl: embeddedQr }, document.createElement('canvas'), printOutputWidth(finalConfig.layout));
    })().catch(() => null) : Promise.resolve(null);
    let movieJob = Promise.resolve();
    if (timelapse) {
      videoProcessing = true;
      movieJob = timelapse.finish(finalConfig, fraction => { if (uploadId === movieId) processing.update('encoding',fraction); },indices).then(async blob => {
        if (uploadId === movieId) {
          videoBlob = blob; videoProcessing = false; processing.update('encoding',1);
          if(settings.testMode){videoUploaded=true;processing.update('video',1);revealResultWhenReady();return;}
          if (queuedCurrentUpload) {
            const attachRes = await uploadQueue.attachLateVideo(movieId, blob, blob.type || 'video/webm');
            if (attachRes.saved) {
              if (screen === 'result' && offlineQueuedResult) {
                $('#result-ready-note').textContent = '사진과 타임랩스 영상 모두 기기에 보관됐어요 · 운영 설정에서 재전송 및 QR 복구가 가능해요.';
                $('#result-ready-note').hidden = false;
              }
              if (screen !== 'processing' && session.paired && navigator.onLine !== false) {
                uploadQueue.drain({ manual: false });
              }
            } else {
              queueSaveError = attachRes.message || '영상을 기기 저장소에 보관하지 못했어요.';
              if (screen === 'result' && offlineQueuedResult) {
                $('#result-ready-note').textContent = '사진만 기기에 보관됐어요. 영상은 용량 한도로 기기 저장에 실패해 메모리에 임시 보유 중이에요. 운영 설정에서 저장·재전송해 주세요.';
                $('#result-ready-note').hidden = false;
              } else if (screen === 'processing') {
                videoError = `${queueSaveError} 사진만 기기 보관 중이며 영상은 메모리에 임시 보유 중이에요. 이 기기에 영상을 직접 저장하거나 대기 항목을 정리해 주세요.`;
                renderProcessingError();
              }
            }
          }
          if (uploaded && screen === 'processing') uploadMovie();
          return;
        }
        // Previous team already moved on while video was still encoding: attach videoBlob safely without polluting next team UI.
        if (queuedUploadIds.has(movieId) && !settings.testMode) {
          const attachRes = await uploadQueue.attachLateVideo(movieId, blob, blob.type || 'video/webm');
          if (attachRes.saved) {
            queuedUploadIds.delete(movieId);
            if (session.paired && navigator.onLine !== false) uploadQueue.drain({ manual: false });
          } else if ($('#settings-dialog')?.open) {
            renderQueueOps();
          }
        }
      }).catch(async () => {
        if (uploadId === movieId) {
          videoProcessing = false; videoFailed = true; videoError = '영상을 만들지 못했어요. 사진은 받아갈 수 있어요.';
          if (queuedCurrentUpload) {
            const existing = await uploadQueue.readRecord(movieId).catch(() => null);
            if (existing) {
              await uploadQueue.saveRecord({
                ...existing,
                videoUnavailable: true,
                status: existing.status === 'needs_auth' ? 'needs_auth' : (existing.photoUploaded ? 'pending_video' : 'pending_photo')
              }, { bypassCapacity: true });
              if (screen !== 'processing' && session.paired && navigator.onLine !== false) {
                uploadQueue.drain({ manual: false });
              }
            }
          }
          if(settings.testMode){videoSkipped=true;toast(videoError);revealResultWhenReady();}else renderProcessingError();
          return;
        }
        if (queuedUploadIds.has(movieId) && !settings.testMode) {
          const existing = await uploadQueue.readRecord(movieId).catch(() => null);
          if (existing) {
            await uploadQueue.saveRecord({
              ...existing,
              videoUnavailable: true,
              status: existing.status === 'needs_auth' ? 'needs_auth' : (existing.photoUploaded ? 'pending_video' : 'pending_photo')
            }, { bypassCapacity: true });
            if (session.paired && navigator.onLine !== false) uploadQueue.drain({ manual: false });
          }
          queuedUploadIds.delete(movieId);
        }
      });
    }
    Promise.allSettled([photoJob,movieJob,printCanvasJob]).then(() => finalConfig.shots.forEach(shot => { shot.width = 0; }));
    const blob = await photoJob;
    if (processingRun !== run || screen !== 'processing') {
      void printCanvasJob.then(c => { if (c) { c.width = 0; c.height = 0; } });
      return;
    }
    processing.update('composition',1);
    resultBlob = blob; uploaded = false;
    // Printing owns its own Blob/IDB queue; never await or interrupt photo/video QR processing.
    if (shouldAutoPrint && !settings.testMode && kodakPrinter?.snapshot().auto) {
      const createdAt = state.capturedAt || Date.now();
      void printCanvasJob.then(async printCanvas => {
        try {
          await kodakPrinter.enqueue({ id: movieId, blob: printCanvas || blob, layout: finalConfig.layout, createdAt, sheets: printSheetsForTeam });
        } catch (error) {
          console.warn('Kodak enqueue:', error.message);
        } finally {
          if (printCanvas) { printCanvas.width = 0; printCanvas.height = 0; }
        }
      });
    } else {
      void printCanvasJob.then(c => { if (c) { c.width = 0; c.height = 0; } });
    }
    if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl);
    resultObjectUrl = URL.createObjectURL(blob); $('#result-image').src = resultObjectUrl;
    $('#qr-image').hidden = true; $('#qr-placeholder').hidden = false;
    $('#offline-result-box').hidden = true;
    $('#upload-retry').hidden = true;
    state.shots = [];
    $('#qr-area').hidden=settings.testMode;
    if(settings.testMode){uploaded=true;processing.update('photo',1);$('#expiry-label').textContent='';await revealResultWhenReady();}
    else if (navigator.onLine === false) {
      const saveRes = await persistCurrentTeamToQueue({
        reason: 'offline',
        statusOverride: videoProcessing ? 'encoding_video' : 'pending_photo',
        errorMessage: '인터넷 연결이 끊겨 기기에 임시 보관하고 있어요.'
      });
      if (queuedCurrentUpload && saveRes.saved) {
        revealOfflineQueuedResult();
      } else {
        photoError = `${queueSaveError || '인터넷이 끊겼고 기기 임시 보관에 실패했어요.'} 지금 벗어나면 사진이 사라지니 ‘이 기기에 사진 저장’으로 먼저 저장해 주세요.`;
        renderProcessingError();
      }
    } else {
      await uploadResult();
    }
  } catch (error) {
    timelapse?.cancel(); timelapse = null; videoProcessing = false;
    state.shots.forEach(s=>s.width=0);state.shots=[];processingFailure(error);
  }
}
async function abortCapture() {
  if (screen !== 'camera' || !capturing) return;
  ++run; capturing = false; readyForCapture = false;
  remoteCamera.cancelPendingLiveGate('abort');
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
$('#design-next').addEventListener('click', () => {
  if (preparing || capturing || screen !== 'design' || designStep !== 3) return;
  if (shouldShowPrintCopiesStep()) {
    $('#message').blur();
    setDesignStep(4);
  } else {
    prepareCapture();
  }
});
$('#copies-next')?.addEventListener('click', () => {
  if (preparing || capturing || screen !== 'design' || designStep !== 4) return;
  prepareCapture();
});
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

const uploadQueue = createUploadQueue({
  getSession: () => session,
  isTestMode: () => Boolean(settings.testMode),
  getForegroundUploadId: () => (screen === 'processing' ? uploadId : null),
  onAuthExpired: () => {
    session.paired = false;
    refreshPairUI();
    renderQueueOps();
  },
  onChange: () => {
    renderQueueOps();
  },
  onItemCompleted: () => {
    // Background completion NEVER touches active student UI / QR / current screen!
    if ($('#settings-dialog')?.open) renderQueueOps();
  }
});

const preflight = createPreflightRunner({
  button: $('#ops-preflight-run'),
  listEl: $('#ops-preflight-list'),
  summaryEl: $('#ops-preflight-summary'),
  getSession: () => session,
  refreshSession,
  inspectCamera: () => inspectCameraStatus(video),
  inspectRetouch: () => ({ ...faceRetouch.getStatus(), enabled: settings.retouchEnabled !== false, strongAllowed: settings.retouchStrong === true }),
  getQueueSummary: () => uploadQueue.getSummary(),
  isTestMode: () => Boolean(settings.testMode)
});

async function persistCurrentTeamToQueue({ reason = 'failed', statusOverride = null, errorMessage = '', errorCode = '', isPermanent = false } = {}) {
  if (settings.testMode || !uploadId || (!resultBlob && !uploaded)) return { saved: false, code: 'SKIPPED' };
  const status = statusOverride || (
    reason === 'needs_auth'
      ? 'needs_auth'
      : isPermanent
        ? 'failed_permanent'
        : videoProcessing
          ? 'encoding_video'
          : uploaded
            ? 'pending_video'
            : 'pending_photo'
  );
  const res = await uploadQueue.saveRecord({
    uploadId,
    createdAt: state.capturedAt || Date.now(),
    status,
    layout: state.layout,
    photoBlob: uploaded ? null : resultBlob,
    videoBlob: videoUploaded ? null : videoBlob,
    videoMime: videoBlob?.type || '',
    photoBytes: resultBlob?.size || 0,
    videoBytes: videoBlob?.size || 0,
    videoExpected,
    photoUploaded: uploaded,
    videoUploaded,
    videoUnavailable: videoSkipped || videoFailed,
    continuationToken: resultContinuationToken,
    resultUrl,
    qrDataUrl: resultQrDataUrl,
    expiresAt: resultExpiresAt,
    lastError: errorMessage,
    lastErrorCode: errorCode
  });
  if (res.saved) {
    queuedCurrentUpload = true;
    queueSaveError = '';
    queuedUploadIds.add(uploadId);
  } else {
    queuedCurrentUpload = false;
    queueSaveError = res.message || '기기 임시 보관에 실패했어요.';
  }
  return res;
}

function revealOfflineQueuedResult() {
  if (!queuedCurrentUpload) return;
  offlineQueuedResult = true;
  $('#processing-error').hidden = true;
  processing.complete();
  if (uploaded && resultQrDataUrl) {
    $('#qr-area').hidden = false;
    $('#offline-result-box').hidden = true;
    $('#result-ready-note').textContent = videoProcessing
      ? '사진 QR이 준비됐어요. 타임랩스 영상은 마무리 후 기기에 보관돼 자동으로 전송돼요.'
      : '사진 QR이 준비됐어요. 타임랩스 영상은 기기에 보관돼 자동으로 전송돼요.';
    $('#result-ready-note').hidden = false;
  } else {
    $('#qr-area').hidden = true;
    $('#offline-result-box').hidden = false;
    const titleEl = $('#offline-result-box b');
    if (titleEl) {
      titleEl.textContent = videoProcessing
        ? '사진을 기기에 보관했어요.'
        : (videoExpected && !videoSkipped && !videoFailed && videoBlob ? '사진과 영상을 기기에 보관했어요.' : '기기에 보관했어요.');
    }
    $('#offline-result-detail').textContent = session.paired
      ? (videoProcessing
        ? '사진은 기기에 보관했고, 타임랩스 영상은 마무리 중이에요. 인터넷이 연결되면 자동으로 전송돼요. 운영 선생님께 알려주세요.'
        : '인터넷이 연결되면 자동으로 전송돼요. 운영 선생님께 알려주세요.')
      : '운영 PIN 연결이 필요해 기기에 보관했어요. 운영 선생님께 알려주세요.';
    $('#result-ready-note').textContent = videoProcessing
      ? '사진 임시 보관 완료 · 영상 마무리 후 함께 보관돼요.'
      : '임시 보관 완료 · 운영 설정에서 재전송 및 QR 복구가 가능해요.';
    $('#result-ready-note').hidden = false;
  }
  showScreen('result');
}

function downloadInMemoryPhoto() {
  if (!resultBlob) return;
  const url = URL.createObjectURL(resultBlob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = `our-four-moments-${(uploadId || 'local').slice(0, 8)}.png`;
    document.body.append(a);
    a.click();
    a.remove();
    toast('이 기기에 사진을 저장했어요.');
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function downloadInMemoryVideo() {
  if (!videoBlob) return;
  const ext = videoBlob.type?.includes('mp4') ? 'mp4' : 'webm';
  const url = URL.createObjectURL(videoBlob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = `photobooth-timelapse-${(uploadId || 'local').slice(0, 8)}.${ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    toast('이 기기에 영상을 저장했어요.');
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function uploadResult() {
  if (uploading || !resultBlob || screen !== 'processing') return;
  uploading = true; photoError = ''; queueSaveError = ''; renderProcessingError();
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
      result = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401) { session.paired = false; refreshPairUI(); }
        throw Object.assign(new Error(result.error || '사진을 전송하지 못했어요.'), { status: response.status, code: result.code || `HTTP_${response.status}` });
      }
    }
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    resultUrl = result.url || '';
    resultQrDataUrl = result.qr || '';
    resultExpiresAt = Number(result.expiresAt) || 0;
    resultContinuationToken = result.continuationToken || resultContinuationToken;
    // Prepare the final QR offscreen; reveal it only after both files are ready.
    $('#qr-image').src = result.qr; await $('#qr-image').decode();
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    $('#qr-image').hidden = false; $('#qr-placeholder').hidden = true; uploaded = true;
    $('#expiry-label').textContent = `${new Date(result.expiresAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}까지 저장 가능`;
    if (queuedCurrentUpload) {
      await uploadQueue.saveRecord({
        uploadId: expectedUploadId,
        photoUploaded: true,
        photoBlob: null,
        continuationToken: resultContinuationToken,
        resultUrl,
        qrDataUrl: resultQrDataUrl,
        expiresAt: resultExpiresAt,
        status: videoExpected && !videoUploaded && !videoSkipped ? (videoProcessing ? 'encoding_video' : 'pending_video') : 'uploading'
      }, { bypassCapacity: true });
    }
    // Live connectivity confirmed: wake any stalled background queue items (active team excluded by foreground guard).
    if (!settings.testMode) uploadQueue.wakeAndDrain({ resetAttempts: true }).catch(() => {});
    processing.update('photo',1); uploadMovie(); revealResultWhenReady();
  } catch (error) {
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    const isAuth = error?.stage !== 'direct-put' && (error?.status === 401 || /HTTP 401\b/.test(String(error?.message || '')));
    const isPermanent = [400, 413, 415, 422].includes(error?.status);
    if (isAuth) { session.paired = false; refreshPairUI(); }
    const baseMsg = error.name === 'AbortError'
      ? '전송이 오래 걸려요.'
      : (error.message || '사진을 전송하지 못했어요.');
    const saveRes = await persistCurrentTeamToQueue({
      reason: isAuth ? 'needs_auth' : 'failed',
      errorMessage: baseMsg,
      errorCode: error?.code || '',
      isPermanent
    });
    if (screen !== 'processing' || expectedUploadId !== uploadId) return;
    photoError = saveRes.saved
      ? (videoProcessing
        ? `${baseMsg} 사진은 기기에 임시 보관했고 영상은 마무리 중이에요. 다시 시도하거나 다음으로 넘어갈 수 있어요.`
        : `${baseMsg} 기기에 임시 보관했어요. 다시 시도하거나 다음으로 넘어갈 수 있어요.`)
      : `${baseMsg} ${saveRes.message || '자동 임시 보관에 실패했어요.'} 지금 벗어나면 사진이 사라지니 ‘이 기기에 사진 저장’으로 먼저 저장해 주세요.`;
  } finally {
    clearTimeout(timeout);
    if (expectedUploadId === uploadId) { uploading = false; renderProcessingError(); }
  }
}
$('#upload-retry').addEventListener('click',uploadResult);
$('#offline-save-next').addEventListener('click', () => {
  if (!queuedCurrentUpload) return;
  revealOfflineQueuedResult();
});
$('#local-download-photo').addEventListener('click', downloadInMemoryPhoto);
$('#local-download-video').addEventListener('click', downloadInMemoryVideo);
function renderProcessingError() {
  if (screen !== 'processing') return;
  $('#processing-error').hidden = !photoError && !videoError;
  $('#processing-error-message').textContent = photoError || videoError;
  $('#upload-retry').hidden = !photoError || uploading;
  $('#video-retry').hidden = !!photoError || !videoError || !videoBlob || videoUploading;
  $('#photo-only').hidden = !!photoError || !videoError || !uploaded || videoUploading;
  $('#offline-save-next').hidden = !queuedCurrentUpload || uploading || videoUploading;
  $('#local-download-photo').hidden = !resultBlob || !queueSaveError;
  $('#local-download-video').hidden = !videoBlob || !queueSaveError;
}
async function revealResultWhenReady() {
  if (screen !== 'processing' || revealing || !uploaded || (videoExpected && !videoUploaded && !videoSkipped)) return;
  revealing = true; const expectedId = uploadId;
  $('#processing-error').hidden = true; processing.complete();
  if (!settings.testMode && expectedId && resultQrDataUrl) {
    uploadQueue.finalizeToRecovery({
      uploadId: expectedId,
      createdAt: state.capturedAt || Date.now(),
      resultUrl,
      qrDataUrl: resultQrDataUrl,
      expiresAt: resultExpiresAt,
      videoExpected,
      videoUploaded,
      videoUnavailable: videoSkipped,
      photoBytes: resultBlob?.size || 0,
      videoBytes: videoBlob?.size || 0
    }).catch(() => {});
    queuedUploadIds.delete(expectedId);
  }
  await delay(400);
  if (uploadId === expectedId && screen === 'processing') {
    $('#offline-result-box').hidden = true;
    $('#qr-area').hidden = settings.testMode;
    const readyText = settings.testMode ? '테스트 모드 (QR 미발급)' : '';
    $('#result-ready-note').textContent = readyText;
    $('#result-ready-note').hidden = !readyText;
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
      await uploadVideo(videoBlob,expectedId,controller.signal, fraction => { if (uploadId === expectedId) processing.update('video',fraction); }, resultContinuationToken);
    } else if (session.uploadMode === 'blob') {
      const { uploadVideo } = await import('./blob-upload.js');
      await uploadVideo(videoBlob,expectedId,controller.signal, fraction => { if (uploadId === expectedId) processing.update('video',fraction); }, resultContinuationToken);
    } else {
      const response = await fetch('/api/videos',{method:'POST',headers:{'Content-Type':videoBlob.type,'X-Upload-Id':expectedId,...(resultContinuationToken ? {'X-Upload-Continuation':resultContinuationToken} : {})},body:videoBlob,signal:controller.signal});
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        if (response.status === 401) { session.paired = false; refreshPairUI(); }
        throw Object.assign(new Error(data.error || '영상을 전송하지 못했어요.'), { status: response.status, code: data.code || `HTTP_${response.status}` });
      }
    }
    if (uploadId !== expectedId) return;
    videoUploaded = true; processing.update('video',1);
    if (!settings.testMode) uploadQueue.wakeAndDrain({ resetAttempts: true }).catch(() => {});
    revealResultWhenReady();
  } catch (error) {
    if (uploadId !== expectedId) return;
    const isAuth = error?.stage !== 'direct-put' && (error?.status === 401 || /HTTP 401\b/.test(String(error?.message || '')));
    const isPermanent = [400, 404, 413, 415, 422].includes(error?.status);
    if (isAuth) { session.paired = false; refreshPairUI(); }
    const baseMsg = error?.name === 'AbortError' ? '영상 전송 시간이 초과되었어요.' : (error?.message || '영상 전송이 끊겼어요.');
    const saveRes = await persistCurrentTeamToQueue({
      reason: isAuth ? 'needs_auth' : 'failed',
      statusOverride: isAuth ? 'needs_auth' : (isPermanent ? 'failed_permanent' : 'pending_video'),
      errorMessage: baseMsg,
      errorCode: error?.code || '',
      isPermanent
    });
    if (uploadId !== expectedId) return;
    videoError = saveRes.saved
      ? `${baseMsg} 사진 QR은 이미 발급됐고, 영상은 기기에 임시 보관했어요.`
      : `${baseMsg} ${saveRes.message || '영상 자동 보관에 실패했어요.'} ‘이 기기에 영상 저장’으로 직접 저장하거나 사진만 받아갈 수 있어요.`;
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
    const response = await fetch('/api/videos/unavailable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uploadId:expectedId,...(resultContinuationToken ? {continuationToken:resultContinuationToken} : {})}),signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error();
    if (expectedId !== uploadId) return;
    videoSkipped = true; videoError = ''; revealResultWhenReady();
  } catch { videoError = '전송 상태를 확인하지 못했어요. 다시 눌러 주세요.'; renderProcessingError(); }
  finally { $('#photo-only').disabled = false; }
});
$('#processing-back').addEventListener('click', () => {
  timelapse?.cancel(); timelapse = null; uploadId = null; resultBlob = null;
  resultContinuationToken = '';
  queuedCurrentUpload = false; queueSaveError = ''; offlineQueuedResult = false;
  videoProcessing = false; enterDesign(3);
});
$('#next-team').addEventListener('click', () => {
  resetSession();
});
function resetSession() {
  clearTimeout(previewTimer); clearTimeout(idleTimer); idleDeadline=0;
  clearTimeout(welcomeRemoteIdleTimer); welcomeRemoteIdleTimer = 0; welcomeRemoteIdleDeadline = 0; welcomeRemoteSuspended = false;
  remoteCamera.cancelPendingLiveGate('reset');
  stepTimer.stop(); stepTransitionToken++; completingSelection = false;
  slotSwapper?.cancelPending();
  printStage?.setActive(false);
  if ($('#design-3d-stage')) $('#design-3d-stage').dataset.flying = 'false';
  delete document.body.dataset.printStageVisible;
  readyForCapture = false;
  remoteCamera.setCaptureActive(false);
  if ($('#frame-guide-dialog').open) $('#frame-guide-dialog').close();
  if ($('#recovery-qr-dialog')?.open) $('#recovery-qr-dialog').close();
  if ($('#settings-dialog').open) $('#settings-dialog').close();
  // If a queued team is still encoding its timelapse in the background, detach without cancelling
  // so its finished videoBlob attaches to its queued IndexedDB record independently of the next team.
  if (queuedCurrentUpload && videoProcessing) {
    timelapse = null;
  } else {
    timelapse?.cancel(); timelapse = null;
  }
  videoBlob = null; videoExpected = videoProcessing = videoUploading = videoUploaded = videoFailed = false;
  videoSkipped = revealing = false; photoError = videoError = ''; uploading = false;
  queuedCurrentUpload = false; queueSaveError = ''; offlineQueuedResult = false;
  resultUrl = ''; resultQrDataUrl = ''; resultExpiresAt = 0; resultContinuationToken = '';
  state.shots.forEach(s=>s.width=0);clearSelection();
  faceRetouch.resetForNewTeam();
  run++; state = freshState(); designStep = 1; previewVersion++;
  syncFaceRetouchConfig();
  resultBlob = null; uploadId = null; uploaded = false;
  if (resultObjectUrl) URL.revokeObjectURL(resultObjectUrl); resultObjectUrl = null;
  $('#result-image').removeAttribute('src'); $('#qr-image').removeAttribute('src'); $('#next-team').disabled = false;
  $('#offline-result-box').hidden = true; $('#qr-area').hidden = false;
  if ($('#result-ready-note')) { $('#result-ready-note').textContent = ''; $('#result-ready-note').hidden = true; }
  $('#capture-freeze').hidden=true; $('#capture-freeze').width=0; $('#capture-abort').hidden=true;
  $('#message').value = ''; $('#message-count').textContent = '0 / 20';$('#message-clear').hidden=true;
  showScreen('welcome');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capturing) run++;
  if (document.hidden) {
    clearInterval(remoteExpiryTimer);
    clearTimeout(remoteExpiryHudTimer);
    remoteExpiryHudTimer = 0;
  } else {
    remoteCamera.checkExpiryNow();
    if (screen === 'camera') keepAwake();
    syncIdle(false);
    syncWelcomeRemoteIdle(false);
    syncRemoteExpiryHud();
    if ($('#settings-dialog')?.open) renderRemoteUI(remoteCamera.getState());
  }
});
window.addEventListener('offline', () => toast('인터넷 연결이 끊겼어요. 촬영 결과는 유지돼요.'));
window.addEventListener('pageshow',async event=>{if(event.persisted){try{settings.customFrames=await readFrames();framesRevision++;if(screen==='design'){renderFrames({force:true});updatePreview();}}catch{toast('기기 프레임을 불러오지 못했어요. 운영 설정을 확인해 주세요.');}}});
window.addEventListener('pagehide', () => {
  stepTimer.stop();
  faceRetouch.dispose();
  printStage?.dispose();
  slotSwapper?.dispose();
  uploadQueue?.dispose();
  clearInterval(remoteExpiryTimer);
  clearTimeout(remoteExpiryHudTimer);
  clearTimeout(welcomeRemoteIdleTimer);
  if (remoteCamera.getState().roomId) remoteCamera.disconnect({ notifyServer: true, keepalive: true });
});
window.addEventListener('resize', () => {
  if (screen !== 'design') return;
  if (designStep === 3) {
    const info = syncCaptionCloseupCSS();
    printStage?.realign({
      step: 3,
      captionPaperRect: info?.paperRect,
      captionViewportRect: info?.viewportRect,
      layout: state.layout,
      showCaption: !info?.omitted
    });
  } else if (designStep === 2) {
    printStage?.realign({
      step: 2,
      frameRect: document.querySelector('.frame-stage [data-paper]')?.getBoundingClientRect(),
      layout: state.layout
    });
  }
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

function formatKstTime(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function openRecoveryQrDialog(entry) {
  if (!entry?.qrDataUrl) return;
  const expired = Number(entry.expiresAt) > 0 && Number(entry.expiresAt) <= Date.now();
  $('#recovery-qr-image').src = entry.qrDataUrl;
  $('#recovery-qr-status').textContent = expired ? '만료된 QR코드 (다운로드 기간 종료)' : '유효한 QR코드';
  $('#recovery-qr-status').dataset.expired = String(expired);
  const expText = entry.expiresAt
    ? new Date(entry.expiresAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
    : '-';
  $('#recovery-qr-meta').textContent = `촬영 ${formatKstTime(entry.createdAt)} · 만료 ${expText}${entry.hasVideo ? ' · 영상 포함' : ' · 사진만'}`;
  stepTimer.pause();
  $('#recovery-qr-dialog').showModal();
  $('#recovery-qr-title').focus({ preventScroll: true });
}

async function renderQueueOps() {
  const listEl = $('#ops-queue-list');
  const recWrap = $('#ops-recovery-wrap');
  const recList = $('#ops-recovery-list');
  const summaryEl = $('#ops-queue-summary');
  const retryAllBtn = $('#ops-queue-retry-all');
  if (!listEl || !summaryEl) return;

  const summary = await uploadQueue.getSummary();
  const capMb = Math.round(summary.maxBytes / (1024 * 1024));
  if (summary.storageError) {
    summaryEl.textContent = `기기 보관함 확인 불가 (${summary.storageErrorCode || 'IDB_UNAVAILABLE'})`;
    summaryEl.dataset.storageError = 'true';
  } else {
    summaryEl.textContent = `전송 대기 ${summary.pendingCount}/${summary.maxTeams}팀 · ${formatBytes(summary.totalBytes)} / ${capMb} MB`;
    delete summaryEl.dataset.storageError;
  }
  if (retryAllBtn) {
    retryAllBtn.hidden = summary.storageError || summary.pendingCount === 0;
    retryAllBtn.disabled = uploadQueue.isDraining() || !session.paired || settings.testMode;
  }

  const statusLabels = {
    encoding_video: '영상 생성 중',
    pending_photo: '전송 대기',
    pending_video: '영상만 대기',
    uploading: '전송 중',
    needs_auth: '재연결 필요',
    failed_permanent: '전송 불가(4xx)'
  };

  listEl.replaceChildren();
  if (summary.storageError && !summary.items.length) {
    const err = document.createElement('p');
    err.className = 'ops-warning';
    err.dataset.level = 'error';
    err.textContent = `기기 임시 보관함(IndexedDB)을 읽지 못했어요: ${summary.storageErrorMessage || '저장소 접근 불가'}`;
    listEl.append(err);
  } else if (!summary.items.length) {
    const empty = document.createElement('p');
    empty.className = 'ops-queue-empty';
    empty.textContent = '전송 대기 중인 항목이 없어요.';
    listEl.append(empty);
  } else {
    if (summary.storageError) {
      const err = document.createElement('p');
      err.className = 'ops-warning';
      err.dataset.level = 'error';
      err.textContent = `기기 저장소 접근 실패(${summary.storageErrorCode || 'IDB_UNAVAILABLE'}) · 아래 메모리 보유 항목을 먼저 저장해 주세요.`;
      listEl.append(err);
    }
    for (const item of summary.items) {
      const card = document.createElement('div');
      card.className = 'ops-queue-item';
      card.dataset.uploadId = item.uploadId;
      card.dataset.status = item.status;

      const row = document.createElement('div');
      row.className = 'ops-queue-row';
      const title = document.createElement('strong');
      title.textContent = `${formatKstTime(item.createdAt)} · ${formatBytes(item.totalBytes)}`;
      const badge = document.createElement('span');
      badge.className = 'queue-badge';
      badge.dataset.status = item.status;
      badge.textContent = statusLabels[item.status] || item.status;
      row.append(title, badge);

      const meta = document.createElement('p');
      meta.className = 'ops-queue-meta';
      const parts = [
        item.photoUploaded ? '사진 완료' : (item.hasPhotoBlob ? '사진 기기 보관' : '사진 대기'),
        item.videoExpected
          ? (item.videoUploaded
            ? '영상 완료'
            : item.videoUnavailable
              ? '영상 생략'
              : item.hasVideoBlob
                ? '영상 기기 보관'
                : item.hasInMemoryVideo
                  ? '영상 기기저장 실패(메모리 보유)'
                  : '영상 대기')
          : '영상 없음'
      ];
      if (item.attempts > 0) parts.push(`시도 ${item.attempts}회`);
      if (item.videoStorageError) parts.push(item.videoStorageError);
      else if (item.lastError) parts.push(item.lastError);
      meta.textContent = parts.join(' · ');

      const actions = document.createElement('div');
      actions.className = 'ops-queue-actions';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'button secondary';
      retryBtn.textContent = '재전송';
      retryBtn.disabled = uploadQueue.isDraining() || !session.paired || settings.testMode || item.status === 'encoding_video' || item.status === 'failed_permanent';
      retryBtn.addEventListener('click', () => { uploadQueue.drain({ manual: true, targetUploadId: item.uploadId }); });
      actions.append(retryBtn);

      if (item.hasPhotoBlob) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'button secondary';
        dlBtn.textContent = '사진 저장';
        dlBtn.addEventListener('click', () => { uploadQueue.downloadPendingPhoto(item.uploadId).catch(() => toast('사진을 저장하지 못했어요.')); });
        actions.append(dlBtn);
      }

      if (item.hasVideoBlob || item.hasInMemoryVideo) {
        const dlVidBtn = document.createElement('button');
        dlVidBtn.type = 'button';
        dlVidBtn.className = 'button secondary';
        dlVidBtn.textContent = '영상 저장';
        dlVidBtn.addEventListener('click', () => { uploadQueue.downloadPendingVideo(item.uploadId).catch(() => toast('영상을 저장하지 못했어요.')); });
        actions.append(dlVidBtn);
      }

      if (item.qrDataUrl) {
        const qrBtn = document.createElement('button');
        qrBtn.type = 'button';
        qrBtn.className = 'button secondary';
        qrBtn.textContent = 'QR 보기';
        qrBtn.addEventListener('click', () => openRecoveryQrDialog(item));
        actions.append(qrBtn);
      }

      if (pendingDeleteConfirm.has(item.uploadId)) {
        const confirmDel = document.createElement('button');
        confirmDel.type = 'button';
        confirmDel.className = 'button secondary danger-confirm';
        confirmDel.textContent = '정말 삭제(복구 불가)';
        confirmDel.addEventListener('click', async () => {
          pendingDeleteConfirm.delete(item.uploadId);
          await uploadQueue.removePending(item.uploadId);
          toast('선택한 대기 항목을 삭제했어요.');
        });
        const cancelDel = document.createElement('button');
        cancelDel.type = 'button';
        cancelDel.className = 'button secondary';
        cancelDel.textContent = '취소';
        cancelDel.addEventListener('click', () => {
          pendingDeleteConfirm.delete(item.uploadId);
          renderQueueOps();
        });
        actions.append(confirmDel, cancelDel);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'button secondary';
        delBtn.textContent = '삭제';
        delBtn.addEventListener('click', () => {
          pendingDeleteConfirm.add(item.uploadId);
          renderQueueOps();
        });
        actions.append(delBtn);
      }

      card.append(row, meta, actions);
      listEl.append(card);
    }
  }

  if (recWrap && recList) {
    recList.replaceChildren();
    recWrap.hidden = summary.recovery.length === 0;
    for (const entry of summary.recovery.slice(0, 8)) {
      const expired = Number(entry.expiresAt) > 0 && Number(entry.expiresAt) <= Date.now();
      const item = document.createElement('div');
      item.className = 'ops-recovery-item';
      item.dataset.uploadId = entry.uploadId;
      item.dataset.expired = String(expired);
      const row = document.createElement('div');
      row.className = 'ops-recovery-row';
      const label = document.createElement('span');
      label.className = 'ops-queue-meta';
      label.textContent = `${formatKstTime(entry.createdAt)} · ${entry.hasVideo ? '사진+영상' : '사진'}`;
      const badge = document.createElement('span');
      badge.className = 'queue-badge';
      badge.dataset.status = expired ? 'expired' : 'ready';
      badge.textContent = expired ? '만료됨' : '유효 QR';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'button secondary';
      openBtn.textContent = 'QR 다시 열기';
      openBtn.disabled = !entry.qrDataUrl;
      openBtn.addEventListener('click', () => openRecoveryQrDialog(entry));
      row.append(label, badge, openBtn);
      item.append(row);
      recList.append(item);
    }
  }
}

$('#ops-preflight-run').addEventListener('click', () => {
  $('#ops-preflight-box').hidden = false;
  preflight.run();
});
$('#ops-queue-retry-all').addEventListener('click', () => {
  uploadQueue.drain({ manual: true });
});
for (const id of ['recovery-qr-close', 'recovery-qr-done']) {
  $(`#${id}`).addEventListener('click', () => $('#recovery-qr-dialog').close());
}
$('#recovery-qr-dialog').addEventListener('close', () => {
  if (!document.querySelector('dialog[open]')) stepTimer.resume();
  syncIdle();
});

$('#ops-refresh').addEventListener('click', () => { loadOpsStats({ force: true }); renderQueueOps(); });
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
  activeSettingsTab = tab;
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.setAttribute('aria-selected',String(button.dataset.settingsTab === tab)));
  document.querySelectorAll('[data-settings-panel]').forEach(panel => { panel.hidden = panel.dataset.settingsPanel !== tab; });
  if (tab === 'remote') renderRemoteUI(remoteCamera.getState());
  if (tab === 'printer') kodakPrinter?.render();
  if (tab === 'ops') { loadOpsStats({ force: false }); renderQueueOps(); }
  syncRemotePower();
}
document.querySelectorAll('[data-settings-tab]').forEach(button => button.addEventListener('click', () => settingsTab(button.dataset.settingsTab)));
$('#settings-dialog').addEventListener('close', () => {
  clearInterval(remoteExpiryTimer);
  pendingDeleteConfirm.clear();
  hero?.setActive(screen === 'welcome');
  if (!document.querySelector('dialog[open]')) {
    stepTimer.resume();
    if (screen === 'design' && (designStep === 2 || designStep === 3)) {
      syncDesignStageForStep(designStep, { instant: true });
    }
  }
  syncIdle();
  syncRemotePower('settings-close');
  syncWelcomeRemoteIdle(true);
  if (cameraSourceChangedInDialog && screen === 'camera' && !capturing && !preparing) {
    cameraSourceChangedInDialog = false;
    prepareCapture();
  }
  cameraSourceChangedInDialog = false;
});
$('#frame-guide-dialog').addEventListener('close', () => {
  if (!document.querySelector('dialog[open]')) stepTimer.resume();
  syncIdle();
});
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
  $('#setting-capture-mode').value=draft.captureMode;$('#setting-test-mode').value=String(!!draft.testMode);if($('#setting-strip-only'))$('#setting-strip-only').value=String(draft.stripOnlyMode===true);
  if ($('#setting-remote-idle-off')) $('#setting-remote-idle-off').value = String(draft.remoteIdleAutoOff !== false);
  if ($('#setting-retouch-enabled')) $('#setting-retouch-enabled').value = String(draft.retouchEnabled !== false);
  if ($('#setting-retouch-default')) $('#setting-retouch-default').value = String(draft.retouchDefaultOn === true);
  if ($('#setting-retouch-strong')) $('#setting-retouch-strong').value = String(draft.retouchStrong === true);
  if ($('#setting-retouch-preset')) $('#setting-retouch-preset').value = draft.retouchPreset === 'balanced' ? 'balanced' : 'subtle';
  $('#team-count').textContent=`오늘/누적 이용 팀 수: ${draft.totalTeams||0}팀`;
  $('#booth-pin').value = '';
  $('#settings-error').hidden = true; $('#pair-error').hidden = true; $('#remote-error').hidden = true;
  $('#setting-logo').value = ''; $('#setting-frame').value = '';
  renderDraftAssets(); refreshPairUI(); renderRemoteUI(remoteCamera.getState());
  settingsTab('connection');
  hero?.setActive(false);
  stepTimer.pause();
  printStage?.setActive(false);
  delete document.body.dataset.printStageVisible;
  $('#settings-dialog').showModal();
  syncIdle();
  syncWelcomeRemoteIdle(false);
  syncRemotePower('settings-open');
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
  stepTimer.pause();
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
    uploadQueue.resetAuthPaused({ triggerDrain: !settings.testMode }).catch(() => {});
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
  if (event.target.value === 'local') welcomeRemoteSuspended = false;
  syncRemotePower('source-switch');
  syncWelcomeRemoteIdle(true);
  renderRemoteUI(remoteCamera.getState());
});
$('#setting-remote-idle-off')?.addEventListener('change', event => {
  if (draft) draft.remoteIdleAutoOff = event.target.value !== 'false';
  settings.remoteIdleAutoOff = event.target.value !== 'false';
  if (!settings.remoteIdleAutoOff && welcomeRemoteSuspended) {
    welcomeRemoteSuspended = false;
    syncRemotePower('idle-off-disabled');
  }
  syncWelcomeRemoteIdle(true);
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
  const next = { ...draft, school: $('#setting-school').value.trim().replace(/^haegang high school$/i,'Haegang High School'), countdown: 5, mirror: $('#setting-mirror').value === 'true', fillLight: $('#setting-fill-light').value === 'true',captureMode:$('#setting-capture-mode').value,testMode:$('#setting-test-mode').value==='true',stripOnlyMode:$('#setting-strip-only')?$('#setting-strip-only').value==='true':settings.stripOnlyMode===true, remoteIdleAutoOff: $('#setting-remote-idle-off') ? $('#setting-remote-idle-off').value !== 'false' : settings.remoteIdleAutoOff !== false, retouchEnabled: $('#setting-retouch-enabled') ? $('#setting-retouch-enabled').value !== 'false' : settings.retouchEnabled !== false, retouchDefaultOn: $('#setting-retouch-default') ? $('#setting-retouch-default').value === 'true' : settings.retouchDefaultOn === true, retouchStrong: $('#setting-retouch-strong') ? $('#setting-retouch-strong').value === 'true' : settings.retouchStrong === true, retouchPreset: $('#setting-retouch-preset') && $('#setting-retouch-preset').value === 'balanced' ? 'balanced' : 'subtle' };
  try {
    await writeFrames(next.customFrames);await writeSettings(next);next.customFrames=await readFrames();settings = next; framesRevision++;
    if (!settings.retouchEnabled) state.retouchOn = false;
    else if (screen !== 'camera') state.retouchOn = Boolean(settings.retouchDefaultOn);
    syncFaceRetouchConfig();
    renderRetouchUI();
    document.body.dataset.fillLight = String(!!settings.fillLight);
    if (settings.stripOnlyMode && state.layout !== 'strip') { state.layout = 'strip'; state.customId = null; }
    if (!settings.customFrames.some(item => item.id === state.customId)) state.customId = null;
    applyBranding(); renderFrames({ force: true });
    if (screen === 'design') updatePreview();
    cameraSourceChangedInDialog = false;
    $('#settings-dialog').close(); toast('부스 설정을 저장했어요.');
    if (screen === 'camera' && !capturing) prepareCapture();
  } catch (error) { console.error('Booth settings persistence failed:',error?.name||'StorageError');$('#settings-error').textContent = '설정을 저장하지 못했어요. 저장 공간을 확인하거나 프레임 수를 줄여 주세요.'; $('#settings-error').hidden = false; }
});

$('#counter-reset').addEventListener('click',async()=>{settings.totalTeams=0;draft.totalTeams=0;await writeSettings(settings);$('#team-count').textContent='오늘/누적 이용 팀 수: 0팀';});
function syncGuide() {
  const show = Boolean(settings.showGuideGrid);
  $('#camera-guide-grid').hidden = !show;
  $('#guide-grid-toggle').setAttribute('aria-pressed', String(show));
}
$('#guide-grid-toggle').addEventListener('click', () => {
  settings.showGuideGrid = !settings.showGuideGrid;
  delete settings.guideMode;
  syncGuide();
  writeSettings(settings).catch(() => {});
});
$('#settings-dialog').addEventListener('close',()=>{draftUrls.forEach(url=>URL.revokeObjectURL(url));draftUrls=[];draft=null;});
try { settings = { ...defaults, ...await readSettings() };settings.customFrames=await readFrames(); }
catch { toast('기기 저장 공간을 사용할 수 없어 기본 설정으로 시작해요.'); }
if ('guideMode' in settings) {
  if (settings.guideMode === 'grid') settings.showGuideGrid = true;
  else if (['solo', 'duo', 'group', 'off'].includes(settings.guideMode)) settings.showGuideGrid = false;
  delete settings.guideMode;
}
syncGuide();
state.retouchOn = Boolean(settings.retouchEnabled !== false && settings.retouchDefaultOn === true);
syncFaceRetouchConfig();
settings.school = String(settings.school || '').replace(/^haegang high school$/i,'Haegang High School');
document.body.dataset.fillLight = String(!!settings.fillLight);
applyBranding();
syncCameraSourceUI();
try { await refreshSession(); }
catch { toast('사진 서버에 연결하지 못했어요. 운영 설정을 확인해 주세요.'); }
await uploadQueue.recoverInterruptedOnStartup().catch(() => {});
if (session.paired && !settings.testMode && navigator.onLine !== false) {
  uploadQueue.drain({ manual: false }).catch(() => {});
}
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
printStage = createPrintStage(document.querySelector('#design-3d-stage'));
document.body.dataset.printStageWebgl = String(printStage.isWebGL());
slotSwapper = createSlotSwapper({
  paper: document.querySelector('.select-print-stage [data-paper]'),
  canvas: document.querySelector('#selection-preview'),
  overlay: document.querySelector('#selection-slot-overlay'),
  getLayout: () => state.layout,
  getSelectedIndices: () => selectedIndices,
  isLocked: () => completingSelection || screen !== 'select',
  onSwap: (a, b) => {
    [selectedIndices[a], selectedIndices[b]] = [selectedIndices[b], selectedIndices[a]];
    renderSelection();
  },
  onStatus: () => {}
});
