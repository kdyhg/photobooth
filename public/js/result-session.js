export const RESULT_SETS = [
  [
    'QR 안 찍고 가면 이 레전드 컷은 영원히 서버 속으로.',
    '카메라 켜세요. 이 비주얼을 갤러리에 안 넣는 건 반칙입니다.',
    '눈으로만 담기엔 아깝습니다. 지금 바로 QR 스캔.',
    '스토리 업로드까지 10초 전. QR부터 찍으세요.',
    '다운로드 안 하면 기계가 서운해합니다.'
  ],
  [
    '잘 나온 건 본인 탓, 못 나온 건 조명 탓입니다.',
    '솔직히 이 정도면 화보집 내도 됩니다.',
    '어색한 표정도 3년 뒤에 보면 다 추억입니다.',
    '방금 셔터 누른 손, 금손 인정합니다.',
    '졸업사진 대신 이걸 제출하고 싶어지는 결과물.'
  ],
  [
    '오늘의 가장 웃긴 순간, 저장 완료.',
    '다시 오지 않을 오늘, 선명하게 남겼습니다.',
    '지금 이 표정 그대로 남은 하루도 쭉.',
    '오늘의 해강고, 이 사진으로 기록 끝.',
    '꽤 괜찮은 순간을 방금 통과했습니다.'
  ],
  [
    '사진 챙기고, 소지품 챙기고, 자존감도 챙겨 가세요.',
    '아쉬우면 한 판 더. 부스는 도망가지 않습니다.',
    '만족했다면 저장하고, 아쉬웠다면 다시 처음으로.',
    '완벽한 마무리입니다. 이제 QR 찍고 퇴장할 시간.'
  ]
];

export function createResultSession(onExpire) {
  const title = document.querySelector('#result-greeting');
  const notice = document.querySelector('#result-timeout');
  const readyNote = document.querySelector('#result-ready-note');
  let cycle, fade, warning, timeout, deadline = 0;
  function syncReadyNote() {
    if (!readyNote) return;
    const hasText = Boolean(readyNote.textContent && readyNote.textContent.trim());
    readyNote.hidden = !hasText || !notice.hidden;
  }
  function stop() {
    clearInterval(cycle); clearTimeout(fade); clearTimeout(warning); clearTimeout(timeout);
    deadline = 0; notice.hidden = true; syncReadyNote(); title.classList.remove('is-leaving');
    delete document.querySelector('#result-screen').dataset.expiresAt;
  }
  function checkDeadline() {
    if (!deadline) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) { stop(); onExpire(); }
    else { notice.hidden = remaining > 10000; syncReadyNote(); }
  }
  function schedule() {
    clearTimeout(warning); clearTimeout(timeout);
    document.querySelector('#result-screen').dataset.expiresAt = String(deadline);
    checkDeadline();
    if (!deadline) return;
    warning = setTimeout(checkDeadline, Math.max(0, deadline - Date.now() - 10000));
    timeout = setTimeout(checkDeadline, Math.max(0, deadline - Date.now()));
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkDeadline(); });
  return {
    start() {
      stop(); deadline = Date.now() + 60000;
      document.querySelector('#result-screen').dataset.expiresAt = String(deadline);
      const selected = Math.floor(Math.random() * RESULT_SETS.length), messages = RESULT_SETS[selected];
      document.querySelector('#result-screen').dataset.messageSet = String(selected);
      let index = 0; title.textContent = messages[0];
      cycle = setInterval(() => {
        title.classList.add('is-leaving');
        fade = setTimeout(() => { title.textContent = messages[++index % messages.length]; title.classList.remove('is-leaving'); }, 550);
      }, 4500);
      schedule();
    },
    extend(ms = 30000) {
      if (!deadline || !Number.isFinite(ms) || ms <= 0) return;
      deadline = Math.max(deadline, Date.now()) + ms; schedule();
    },
    stop
  };
}
