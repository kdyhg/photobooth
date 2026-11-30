export const MESSAGE_SETS = [
  [
    '보정할 곳이 없어서 AI가 실직 위기에 처한 중...',
    '비주얼이 너무 눈부셔서 화면 밝기 낮추는 중...',
    '미모 데이터 용량이 너무 커서 압축하는 중...',
    '얼굴 감상하느라 인쇄 버튼 누르는 걸 깜빡하는 중...',
    '베스트 컷이 너무 많아서 기계가 고민하는 중...'
  ],
  [
    '수영만에서 요트 타고 사진 공수해 오는 중...',
    '마린시티 바닷바람에 인화지 바짝 말리는 중...',
    '광안대교 건너서 고화질 데이터 받아오는 중...',
    '해강고 급식 줄보다 빠르게 나오는 중...',
    '해강고 앞 바다로 날아갈 뻔한 사진 붙잡는 중...'
  ],
  [
    '부스 안에 숨어 있는 요정이 손으로 직접 그리는 중...',
    '픽셀 하나하나 장인정신으로 색칠하는 중...',
    '로딩 바가 99%에서 멈추지 않도록 기도하는 중...',
    '프린터가 잉크 짜내느라 영혼을 갈아 넣는 중...',
    '사진 속 어색한 손동작 자연스럽게 합의 보는 중...'
  ],
  [
    '졸업사진보다 100배 잘 나와서 백업하는 중...',
    '10년 뒤 동창회 안줏거리 굽는 중...',
    '선생님 몰래 화질 200%로 끌어올리는 중...',
    '오늘의 흑역사... 아니, 레전드 컷 박제하는 중...',
    '수행평가 마감 직전 속도로 빠르게 생성하는 중...'
  ]
];

export function createProcessing() {
  const root = document.querySelector('#processing-screen');
  const bar = document.querySelector('#processing-progress');
  const caption = document.querySelector('#processing-caption');
  let timer, fade, percentage = 0, stages, expectedVideo = true;
  function stop() { clearInterval(timer); clearTimeout(fade); caption.classList.remove('is-leaving'); }
  function setPercent(value) {
    percentage = Math.max(percentage, Math.round(value));
    bar.setAttribute('aria-valuenow', String(percentage));
    document.querySelector('#processing-percent').textContent = `${percentage}%`;
    document.querySelector('#processing-fill').style.width = `${percentage}%`;
  }
  return {
    start(withVideo) {
      stop(); percentage = 0; expectedVideo = withVideo;
      stages = { composition: 0, photo: 0, encoding: 0, video: 0 };
      setPercent(0);
      const selected = Math.floor(Math.random() * MESSAGE_SETS.length), messages = MESSAGE_SETS[selected];
      root.dataset.messageSet = String(selected); let index = 0;
      caption.textContent = messages[0];
      timer = setInterval(() => {
        caption.classList.add('is-leaving');
        fade = setTimeout(() => { caption.textContent = messages[++index % messages.length]; caption.classList.remove('is-leaving'); }, 350);
      }, 2200);
    },
    update(stage, fraction) {
      if (!stages) return;
      stages[stage] = Math.max(stages[stage], Math.min(1, Math.max(0, fraction)));
      const value = expectedVideo ? stages.composition * 10 + stages.photo * 20 + stages.encoding * 50 + stages.video * 20 : stages.composition * 30 + stages.photo * 70;
      setPercent(Math.min(98, value));
    },
    complete() { stop(); setPercent(100); },
    stop
  };
}
