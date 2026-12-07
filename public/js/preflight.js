// Operator-only "행사 시작 전 점검" (pre-event preflight) runner & UI renderer.
// Triggered only by explicit operator button click with single-flight guard.
// Never disconnects active cameras or displays debug UI on student screens.

const STATUS_LABELS = Object.freeze({
  running: '점검 중',
  ok: '정상',
  warn: '주의',
  fail: '실패',
  unconfigured: '미설정'
});

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / (1024 ** 3)).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function createPreflightRunner({
  button,
  listEl,
  summaryEl,
  getSession,
  refreshSession,
  inspectCamera,
  inspectRetouch = null,
  getQueueSummary,
  isTestMode = () => false
}) {
  let running = false;

  function renderItems(items, summaryText = '') {
    if (!listEl) return;
    listEl.replaceChildren();
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'preflight-row';
      row.dataset.preflightId = item.id;
      row.dataset.status = item.status;

      const head = document.createElement('div');
      head.className = 'preflight-row-head';
      const title = document.createElement('strong');
      title.textContent = item.label;
      const badge = document.createElement('span');
      badge.className = 'preflight-badge';
      badge.dataset.status = item.status;
      badge.textContent = STATUS_LABELS[item.status] || item.status;
      head.append(title, badge);

      const detail = document.createElement('p');
      detail.className = 'preflight-detail';
      detail.textContent = item.detail;

      row.append(head, detail);
      listEl.append(row);
    }
    if (summaryEl) summaryEl.textContent = summaryText;
  }

  function initialItems() {
    return [
      { id: 'auth', label: '운영 PIN 인증', status: 'running', detail: '부스 연결 세션을 확인하고 있어요...' },
      { id: 'camera', label: '카메라 · 실수신 영상', status: 'running', detail: '현재 카메라 연결과 프레임 상태를 읽고 있어요...' },
      { id: 'retouch', label: '실시간 얼굴 보정', status: 'running', detail: '로컬 모델 자산과 워커 상태를 확인하고 있어요...' },
      { id: 'storage', label: '사진 서버 · 저장소', status: 'running', detail: '저장소 응답을 확인하고 있어요...' },
      { id: 'drive', label: 'Google Drive 접근', status: 'running', detail: 'Drive 구성과 읽기 상태를 확인하고 있어요...' },
      { id: 'gateway', label: '미디어 게이트웨이', status: 'running', detail: '게이트웨이 상태를 확인하고 있어요...' },
      { id: 'localQueue', label: '기기 임시 보관 · 여유 공간', status: 'running', detail: '미전송 수량과 저장 여유를 계산하고 있어요...' }
    ];
  }

  async function evaluateCamera() {
    try {
      const cam = await inspectCamera();
      if (cam.source === 'remote') {
        if (cam.status === 'connected' && cam.appliedPowerMode === 'suspended') {
          return {
            id: 'camera',
            label: '카메라 · 실수신 영상',
            status: 'warn',
            detail: '아이폰 카메라 절전 대기 중(카메라 꺼짐 · 메인 2분 무입력 자동 절전). 참가자가 시작하거나 촬영 화면에 들어가면 자동으로 다시 켜져요.'
          };
        }
        if (cam.status === 'connected' && cam.appliedPowerMode === 'failed') {
          return {
            id: 'camera',
            label: '카메라 · 실수신 영상',
            status: 'fail',
            detail: cam.powerError || '아이폰 카메라 자동 재시작에 실패했어요. 아이폰 화면에서 ‘후면 카메라 다시 켜기’를 눌러 주세요.'
          };
        }
        if (cam.status === 'connected' && cam.appliedPowerMode === 'standbyLow' && cam.live && cam.hasFrames) {
          return {
            id: 'camera',
            label: '카메라 · 실수신 영상',
            status: 'ok',
            detail: `아이폰 카메라 저전력 대기 중 · 현재 실수신 ${cam.width}×${cam.height}${cam.fps ? ` · ${cam.fps}fps` : ''} (촬영 준비 시 원래 화질로 자동 복귀)`
          };
        }
        if (cam.live && cam.hasFrames) {
          return {
            id: 'camera',
            label: '카메라 · 실수신 영상',
            status: 'ok',
            detail: `아이폰 카메라 연결됨 · 실수신 ${cam.width}×${cam.height}${cam.fps ? ` · ${cam.fps}fps` : ''} (${cam.framesReceived}프레임 수신)`
          };
        }
        if (cam.live) {
          return {
            id: 'camera',
            label: '카메라 · 실수신 영상',
            status: 'warn',
            detail: '아이폰 트랙은 연결됐지만 실수신 프레임/해상도 확인 전이에요. 촬영 화면에서 미리보기를 확인해 주세요.'
          };
        }
        return {
          id: 'camera',
          label: '카메라 · 실수신 영상',
          status: 'fail',
          detail: `아이폰 카메라가 선택됐지만 현재 연결되지 않았어요(상태: ${cam.status}). ‘아이폰 카메라’ 탭에서 연결해 주세요.`
        };
      }
      if (!cam.secureContext || !cam.hasMediaDevices) {
        return {
          id: 'camera',
          label: '카메라 · 실수신 영상',
          status: 'fail',
          detail: 'HTTPS 보안 환경 또는 카메라 API를 사용할 수 없어요.'
        };
      }
      if (cam.live && cam.width > 0 && cam.height > 0) {
        return {
          id: 'camera',
          label: '카메라 · 실수신 영상',
          status: 'ok',
          detail: `아이패드 기본 카메라 활성 · ${cam.width}×${cam.height}${cam.fps ? ` · ${cam.fps}fps` : ''}${cam.videoLive ? ' (프레임 수신 중)' : ' (트랙 준비됨)'}`
        };
      }
      if (cam.deviceCount === 0) {
        return {
          id: 'camera',
          label: '카메라 · 실수신 영상',
          status: 'fail',
          detail: '감지된 로컬 카메라 장치가 없어요.'
        };
      }
      return {
        id: 'camera',
        label: '카메라 · 실수신 영상',
        status: 'warn',
        detail: `로컬 카메라 대기 상태(아직 촬영 화면 미진입 · 실제 프레임 미수신${cam.deviceCount !== null ? ` · 감지 장치 ${cam.deviceCount}대` : ''}). 첫 촬영 전 미리보기 확인을 권장해요.`
      };
    } catch {
      return {
        id: 'camera',
        label: '카메라 · 실수신 영상',
        status: 'fail',
        detail: '카메라 상태를 읽지 못했어요.'
      };
    }
  }

  async function evaluateRetouch() {
    try {
      const info = typeof inspectRetouch === 'function' ? await inspectRetouch() : null;
      if (!info || !info.enabled) {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'ok',
          detail: '운영 설정에서 꺼짐 · 모델/워커 미로드 (추가 부하 없음)'
        };
      }
      const strongText = info.strongAllowed ? '강한 성형 허용됨' : '강한 성형 꺼짐(자연 보정만)';
      if (info.state === 'unsupported' || info.state === 'auto-off') {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'warn',
          detail: `보정 일시 해제(${info.reason || '지원 불가/오류'}) · 기본 6종 필터와 촬영은 정상 동작해요.`
        };
      }
      if (typeof Worker !== 'function' || typeof WebAssembly !== 'object') {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'warn',
          detail: '이 브라우저에서는 Web Worker 또는 WebAssembly를 지원하지 않아 기본 필터로 촬영돼요.'
        };
      }
      const [wasmRes, modelRes] = await Promise.all([
        fetch('/vendor/mediapipe/wasm/vision_wasm_internal.wasm', { method: 'HEAD', signal: AbortSignal.timeout(4000) }).catch(() => null),
        fetch('/vendor/mediapipe/models/face_landmarker.task', { method: 'HEAD', signal: AbortSignal.timeout(4000) }).catch(() => null)
      ]);
      if (!wasmRes?.ok || !modelRes?.ok) {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'warn',
          detail: '로컬 WASM 또는 랜드마크 모델 파일에 접근하지 못했어요. 기본 6종 필터와 촬영은 정상 동작해요.'
        };
      }
      if (info.state === 'degraded') {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'warn',
          detail: `기본 보정 적용 중(${info.reason || '기기 부하 완화'}) · ${strongText}`
        };
      }
      if (info.state === 'ready') {
        return {
          id: 'retouch',
          label: '실시간 얼굴 보정',
          status: 'ok',
          detail: `로컬 엔진 준비됨(${info.delegate || 'CPU'} WASM · ${strongText}${info.lastInferenceMs ? ` · 최근 추론 ${info.lastInferenceMs}ms` : ''})`
        };
      }
      return {
        id: 'retouch',
        label: '실시간 얼굴 보정',
        status: 'ok',
        detail: `로컬 모델·WASM 확인됨 · 참가자가 보정 켜기를 누르면 준비돼요 (${strongText})`
      };
    } catch {
      return {
        id: 'retouch',
        label: '실시간 얼굴 보정',
        status: 'warn',
        detail: '얼굴 보정 상태를 확인하지 못했어요. 기본 촬영은 정상 동작해요.'
      };
    }
  }

  async function evaluateLocalQueue() {
    try {
      const summary = await getQueueSummary();
      if (summary?.storageError) {
        return {
          id: 'localQueue',
          label: '기기 임시 보관 · 여유 공간',
          status: 'fail',
          detail: `기기 저장소(IndexedDB)를 확인하지 못했어요(${summary.storageErrorCode || 'IDB_UNAVAILABLE'}). ${summary.storageErrorMessage || '브라우저 저장 공간 권한을 확인해 주세요.'}`
        };
      }
      let estNote = '';
      let lowDisk = false;
      if (navigator.storage?.estimate) {
        try {
          const est = await navigator.storage.estimate();
          if (Number.isFinite(est?.quota) && Number.isFinite(est?.usage) && est.quota > 0) {
            const free = Math.max(0, est.quota - est.usage);
            estNote = ` · 기기 여유 약 ${formatBytes(free)}`;
            if (free < 64 * 1024 * 1024) lowDisk = true;
          }
        } catch { /* Optional estimate. */ }
      }
      const capMb = Math.round(summary.maxBytes / (1024 * 1024));
      const atCap = summary.pendingCount >= summary.maxTeams || summary.totalBytes >= summary.maxBytes;
      const hasPending = summary.pendingCount > 0;
      const status = atCap ? 'fail' : (hasPending || lowDisk ? 'warn' : 'ok');
      const testNote = isTestMode() ? ' · 현재 테스트 모드(업로드 생략)' : '';
      return {
        id: 'localQueue',
        label: '기기 임시 보관 · 여유 공간',
        status,
        detail: `미전송 ${summary.pendingCount}/${summary.maxTeams}팀 (${formatBytes(summary.totalBytes)} / ${capMb}MB)${estNote}${testNote}`
      };
    } catch {
      return {
        id: 'localQueue',
        label: '기기 임시 보관 · 여유 공간',
        status: 'warn',
        detail: '기기 저장소(IndexedDB) 상태를 읽지 못했어요.'
      };
    }
  }

  async function run() {
    if (running) return null;
    running = true;
    if (button) button.disabled = true;
    const state = initialItems();
    renderItems(state, '행사 시작 전 점검을 실행하고 있어요...');

    const update = (id, patch) => {
      const idx = state.findIndex(item => item.id === id);
      if (idx >= 0) state[idx] = { ...state[idx], ...patch };
      renderItems(state, '행사 시작 전 점검을 실행하고 있어요...');
    };

    try {
      // 1) Local checks run independently without interrupting streams.
      const cameraPromise = evaluateCamera().then(res => update('camera', res));
      const retouchPromise = evaluateRetouch().then(res => update('retouch', res));
      const queuePromise = evaluateLocalQueue().then(res => update('localQueue', res));

      // 2) Verify session & run server-side /api/ops/preflight if paired.
      let sessionOnline = true;
      try {
        await refreshSession();
      } catch {
        sessionOnline = false;
      }
      const session = getSession() || {};

      if (!sessionOnline) {
        update('auth', { status: 'fail', detail: '사진 서버에 연결할 수 없어요. 네트워크 상태를 확인해 주세요.' });
        update('storage', { status: 'fail', detail: '서버 연결 실패로 저장소를 점검하지 못했어요.' });
        update('drive', { status: 'warn', detail: '서버 연결 후 Drive 상태를 확인할 수 있어요.' });
        update('gateway', { status: 'warn', detail: '서버 연결 후 게이트웨이 상태를 확인할 수 있어요.' });
      } else if (!session.paired) {
        update('auth', { status: 'fail', detail: '운영 PIN이 연결되지 않았어요. ‘기기 연결’ 탭에서 PIN을 입력해 주세요.' });
        update('storage', { status: 'warn', detail: '운영 PIN 연결 후 서버 저장소를 점검할 수 있어요.' });
        update('drive', { status: 'warn', detail: '운영 PIN 연결 후 Drive 접근을 점검할 수 있어요.' });
        update('gateway', { status: 'warn', detail: '운영 PIN 연결 후 게이트웨이 상태를 점검할 수 있어요.' });
      } else {
        update('auth', { status: 'ok', detail: '운영 PIN 세션 연결됨' });
        try {
          const response = await fetch('/api/ops/preflight', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(12000)
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            if (response.status === 401) {
              update('auth', { status: 'fail', detail: '운영 PIN 세션이 만료되었어요. 다시 연결해 주세요.' });
            }
            const errMsg = data?.error || `사전 점검 요청에 실패했어요(HTTP ${response.status}).`;
            update('storage', { status: 'fail', detail: errMsg });
            update('drive', { status: 'warn', detail: '사전 점검 실패로 확인하지 못했어요.' });
            update('gateway', { status: 'warn', detail: '사전 점검 실패로 확인하지 못했어요.' });
          } else {
            const c = data.checks || {};
            if (c.auth) update('auth', { status: c.auth.status, detail: c.auth.detail });
            if (c.storage) {
              update('storage', {
                status: c.storage.status,
                detail: `${c.storage.detail}${c.storage.latencyMs ? ` · ${c.storage.latencyMs}ms` : ''}${c.storage.code ? ` [${c.storage.code}]` : ''}`
              });
            }
            if (c.drive) {
              const quotaText = c.drive.remainingBytes !== null && c.drive.remainingBytes !== undefined
                ? ` · 잔여 ${formatBytes(c.drive.remainingBytes)}${c.drive.limitBytes ? ` / ${formatBytes(c.drive.limitBytes)}` : ''}`
                : '';
              update('drive', {
                status: c.drive.status,
                detail: `${c.drive.detail}${quotaText}${c.drive.code ? ` [${c.drive.code}]` : ''}`
              });
            }
            if (c.gateway) {
              update('gateway', {
                status: c.gateway.status,
                detail: `${c.gateway.detail}${c.gateway.latencyMs ? ` · ${c.gateway.latencyMs}ms` : ''}${c.gateway.code ? ` [${c.gateway.code}]` : ''}`
              });
            }
          }
        } catch (error) {
          const msg = error?.name === 'TimeoutError' || error?.name === 'AbortError'
            ? '서버 사전 점검 응답 시간이 초과되었어요.'
            : '서버 사전 점검 요청 중 네트워크 오류가 발생했어요.';
          update('storage', { status: 'fail', detail: msg });
          update('drive', { status: 'warn', detail: '서버 점검 실패로 확인하지 못했어요.' });
          update('gateway', { status: 'warn', detail: '서버 점검 실패로 확인하지 못했어요.' });
        }
      }

      await Promise.allSettled([cameraPromise, retouchPromise, queuePromise]);

      const fails = state.filter(item => item.status === 'fail').length;
      const warns = state.filter(item => item.status === 'warn').length;
      const stamp = new Date().toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const summary = fails > 0
        ? `점검 완료 (${stamp}) · 실패 ${fails}건, 주의 ${warns}건 — 빨간 항목을 확인해 주세요.`
        : warns > 0
          ? `점검 완료 (${stamp}) · 주의 ${warns}건 — 안내 문구와 검증 범위를 확인해 주세요.`
          : `점검 완료 (${stamp}) · 확인된 항목 모두 정상(실제 파일 쓰기는 첫 촬영 시 검증)`;
      renderItems(state, summary);
      return state;
    } finally {
      running = false;
      if (button) button.disabled = false;
    }
  }

  return {
    run,
    isRunning: () => running
  };
}
