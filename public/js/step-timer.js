// Step countdown timer for design substeps (30s each) and 6-shot selection (60s).
// Compatible with Playwright page.clock, supports modal pause/resume, and guards against double firing.

export function fillSelectionIndices(selected, totalShots, targetCount = 4) {
  const count = Math.min(targetCount, Math.max(0, Number(totalShots) || 0));
  const result = [];
  if (Array.isArray(selected)) {
    for (const idx of selected) {
      if (Number.isInteger(idx) && idx >= 0 && idx < totalShots && !result.includes(idx)) {
        result.push(idx);
        if (result.length >= count) break;
      }
    }
  }
  for (let i = 0; i < totalShots && result.length < count; i++) {
    if (!result.includes(i)) result.push(i);
  }
  return result;
}

export function createStepTimer({ onTick = () => {}, onExpire = () => {} } = {}) {
  let token = 0;
  let state = 'idle'; // 'idle' | 'running' | 'paused' | 'expired'
  let key = '';
  let totalMs = 0;
  let remainingMs = 0;
  let deadline = 0;
  let warnAtMs = 5000;
  let expireTimeout = 0;
  let tickInterval = 0;

  function clearHandles() {
    if (expireTimeout) { clearTimeout(expireTimeout); expireTimeout = 0; }
    if (tickInterval) { clearInterval(tickInterval); tickInterval = 0; }
  }

  function snapshot(now = Date.now()) {
    const rem = state === 'running' ? Math.max(0, deadline - now) : Math.max(0, remainingMs);
    const secondsLeft = state === 'idle' ? 0 : Math.ceil(rem / 1000);
    const ratio = totalMs > 0 ? Math.max(0, Math.min(1, rem / totalMs)) : 0;
    const warning = (state === 'running' || state === 'paused') && rem > 0 && rem <= warnAtMs;
    return { key, state, remainingMs: rem, totalMs, secondsLeft, ratio, warning };
  }

  function emit(now = Date.now()) {
    onTick(snapshot(now));
  }

  function fire(expectedToken) {
    if (expectedToken !== token || state !== 'running') return;
    clearHandles();
    remainingMs = 0;
    state = 'expired';
    const expiredKey = key;
    emit();
    onExpire(expiredKey);
  }

  function schedule(expectedToken) {
    clearHandles();
    const wait = Math.max(0, remainingMs);
    if (wait === 0) {
      fire(expectedToken);
      return;
    }
    expireTimeout = setTimeout(() => fire(expectedToken), wait);
    tickInterval = setInterval(() => {
      if (expectedToken !== token || state !== 'running') {
        clearHandles();
        return;
      }
      const now = Date.now();
      const rem = Math.max(0, deadline - now);
      if (rem <= 0) {
        fire(expectedToken);
        return;
      }
      emit(now);
    }, 200);
  }

  return {
    start(durationMs, opts = {}) {
      clearHandles();
      const myToken = ++token;
      key = opts.key || '';
      totalMs = Math.max(1000, Number(durationMs) || 30000);
      remainingMs = totalMs;
      warnAtMs = Number(opts.warnAtMs) || 5000;
      deadline = Date.now() + remainingMs;
      state = 'running';
      emit();
      schedule(myToken);
    },
    pause() {
      if (state !== 'running') return;
      remainingMs = Math.max(0, deadline - Date.now());
      clearHandles();
      state = 'paused';
      emit();
    },
    resume() {
      if (state !== 'paused') return;
      const myToken = token;
      deadline = Date.now() + remainingMs;
      state = 'running';
      emit();
      schedule(myToken);
    },
    stop() {
      ++token;
      clearHandles();
      state = 'idle';
      remainingMs = 0;
      emit();
    },
    getState() {
      return snapshot();
    }
  };
}
