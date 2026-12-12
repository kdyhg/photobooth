import test from 'node:test';
import assert from 'node:assert/strict';
import {
  header,
  packet,
  decodeStatus,
  completed,
  isTransientPostSendFault,
  PRINT_CANVAS,
  PRINT_SAFE_INSET,
  PRINT_JPEG_QUALITY,
  PRINT_ENHANCE_PRESETS,
  normalizeEnhancePreset,
  qrExclusionRects,
  enhancePrintImageData,
  stripCutGuideSpec,
  drawStripCutGuide,
  placement,
  planStorageAdd,
  createKodakPrinter
} from '../public/js/kodak-printer.js';

test('captured header and 200 byte chunks', () => {
  assert.deepEqual([...header(1044467)], [15, 239, 243, 0, 0, 0, 1, 0, 0, 0]);
  const b = Uint8Array.from({ length: 403 }, (_, i) => i % 256);
  assert.deepEqual([...packet(b, 200).slice(0, 5)], [0, 0, 200, 0, 200]);
  assert.deepEqual([...packet(b, 400).slice(0, 5)], [0, 1, 144, 0, 3]);
  assert.deepEqual([...packet(b, 400).slice(5)], [144, 145, 146]);
});

test('completion needs observed change; fault never completes', () => {
  const a = new Uint8Array(17);
  a[0] = 6;
  const b = a.slice();
  b[2] = 7;
  assert.equal(completed(a, b, false), false);
  assert.equal(completed(a, b, true), true);
  b[3] = 2;
  assert.equal(completed(a, b, true), false);
  assert.equal(decodeStatus(b).fault, 2);
  assert.throws(() => decodeStatus(new Uint8Array(16)));
});

test('all five layouts preserve aspect ratio inside PD460 overscan safe area', () => {
  for (const [l, w, h] of [
    ['strip', 600, 1800],
    ['grid', 1200, 1800],
    ['zigzag', 1200, 1800],
    ['poster', 1200, 1800],
    ['postcard', 1800, 1200]
  ]) {
    const p = placement(l, w, h);
    assert.ok(p.x >= PRINT_SAFE_INSET.x - 1e-9 && p.y >= PRINT_SAFE_INSET.y - 1e-9);
    assert.ok(p.x + p.w * p.copies <= PRINT_CANVAS.width - PRINT_SAFE_INSET.x + 1e-9);
    assert.ok(p.y + p.h <= PRINT_CANVAS.height - PRINT_SAFE_INSET.y + 1e-9);
    assert.equal(p.copies, l === 'strip' ? 2 : 1);
    assert.equal(p.rotated, l === 'postcard');
    const expectedRatio = l === 'strip' ? 1 / 3 : 2 / 3;
    assert.ok(Math.abs(p.w / p.h - expectedRatio) < 1e-9);
  }
  const strip = placement('strip', 600, 1800);
  assert.deepEqual({ x: strip.x, y: strip.y, w: strip.w, h: strip.h }, { x: 48, y: 74, w: 572, h: 1716 });
});

test('isTransientPostSendFault accepts only busy fault 14 in phase 5 or 255', () => {
  assert.equal(isTransientPostSendFault({ busy: true, phase: 5, fault: 14 }), true);
  assert.equal(isTransientPostSendFault({ busy: true, phase: 255, fault: 14 }), true);
  assert.equal(isTransientPostSendFault({ busy: false, phase: 5, fault: 14 }), false);
  assert.equal(isTransientPostSendFault({ busy: true, phase: 0, fault: 14 }), false);
  assert.equal(isTransientPostSendFault({ busy: true, phase: 5, fault: 2 }), false);
});

test('storage auto-evicts oldest done/cancelled blobs at limit while keeping 24h dedup', () => {
  const now = 1_700_000_000_000;
  const rows = [
    { id: 'done-old', state: 'done', createdAt: now - 5000, updatedAt: now - 4000, jpeg: { size: 2000 }, thumb: { size: 100 } },
    { id: 'done-new', state: 'done', createdAt: now - 3000, updatedAt: now - 2000, jpeg: { size: 2000 }, thumb: { size: 100 } }
  ];
  const plan = planStorageAdd(rows, { id: 'new-3', jpeg: { size: 2000 }, thumb: { size: 100 } }, { now, maxJobs: 2, maxBytes: 10000 });
  assert.equal(plan.duplicate, false);
  assert.deepEqual(plan.evictIds, ['done-old']);

  // Cleared record still blocks duplicate ID within 24h.
  const afterEvict = [
    { ...rows[0], jpeg: null, thumb: null },
    rows[1]
  ];
  const dup = planStorageAdd(afterEvict, { id: 'done-old', jpeg: { size: 100 } }, { now, maxJobs: 2, maxBytes: 10000 });
  assert.equal(dup.duplicate, true);

  // Active pending/uncertain jobs are never evicted and still enforce limit.
  const activeOnly = [
    { id: 'p1', state: 'pending', createdAt: now - 2000, jpeg: { size: 2000 } },
    { id: 'u1', state: 'uncertain', createdAt: now - 1000, jpeg: { size: 2000 } }
  ];
  assert.throws(() => planStorageAdd(activeOnly, { id: 'p3', jpeg: { size: 2000 } }, { now, maxJobs: 2, maxBytes: 10000 }));
});

function fixture({ failAt = 0, busyCode = 1, seed = [], postSendStatuses = null, stepMs = 600, transientFaultGraceMs = 10000 } = {}) {
  const data = new Map(seed.map(x => [x.id, { ...x }]));
  const writes = [];
  let auto = false, readCount = 0, connected = false, callback = null, removed = 0, phase = 0;
  const savedPrefs = new Map();
  const encodeOpts = [];
  let seqIdx = 0;
  let clock = 1_700_000_000_000;
  const store = {
    list: async () => [...data.values()].map(x => ({ ...x })),
    add: async j => {
      if (data.has(j.id)) return false;
      data.set(j.id, { ...j });
      return true;
    },
    change: async (id, allowed, patch) => {
      const r = data.get(id);
      if (!r || !allowed.includes(r.state)) return false;
      data.set(id, { ...r, ...patch });
      return true;
    },
    claim: async enabled => {
      if ([...data.values()].some(x => ['printing', 'uncertain'].includes(x.state))) return null;
      const r = [...data.values()].find(x => x.state === 'pending' && (enabled || x.manual));
      if (!r) return null;
      const j = { ...r, state: 'printing' };
      data.set(r.id, j);
      return j;
    },
    recover: async () => {
      for (const [id, r] of data.entries()) {
        if (r.state === 'printing') data.set(id, { ...r, state: 'uncertain', message: '앱이 중단되어 실제 출력 여부 확인 필요' });
      }
    },
    prune: async () => {},
    clearFinished: async () => {
      for (const [id, r] of data.entries()) {
        if (['done', 'cancelled'].includes(r.state)) data.set(id, { ...r, jpeg: null, thumb: null });
      }
    }
  };
  const makeStatus = () => {
    const a = new Uint8Array(17);
    a[0] = 6;
    if (postSendStatuses && phase > 0) {
      const item = postSendStatuses[Math.min(seqIdx++, postSendStatuses.length - 1)];
      a[1] = item.op;
      a[2] = item.phase;
      a[3] = item.fault;
      a[10] = item.counter ?? readCount;
      if (item.op === 0 && item.phase === 7 && item.fault === 0) {
        a[10] = ++readCount;
        phase = 0;
      }
      return new DataView(a.buffer);
    }
    if (phase === 1) { a[1] = busyCode; phase = 2; }
    else if (phase === 2) { a[2] = 7; a[10] = ++readCount; phase = 0; }
    else a[10] = readCount;
    return new DataView(a.buffer);
  };
  const model = new Uint8Array(343);
  model.set([80, 68, 52, 54, 48], 183);
  const writer = {
    properties: { writeWithoutResponse: true },
    writeValueWithoutResponse: async a => {
      writes.push([...a]);
      if (failAt && writes.length === failAt) throw Error('simulated write failure');
      if (a.length === 10) { phase = 1; seqIdx = 0; }
    }
  };
  const gatt = {
    get connected() { return connected; },
    connect: async () => { connected = true; return gatt; },
    disconnect: () => { connected = false; callback?.(); },
    getPrimaryService: async () => ({
      getCharacteristic: async u =>
        u.startsWith('9877e0cc')
          ? writer
          : u.startsWith('9877e0ce')
            ? { readValue: async () => new DataView(model.buffer) }
            : { readValue: async () => makeStatus() }
    })
  };
  const browser = {
    bluetooth: {
      requestDevice: async () => ({
        gatt,
        addEventListener: (_, cb) => { callback = cb; },
        removeEventListener: (_, cb) => { if (callback === cb) { callback = null; removed++; } }
      })
    }
  };
  const printer = createKodakPrinter({
    store,
    browser,
    prefs: { getItem: k => (k === 'four-shots-kodak-auto' ? String(auto) : savedPrefs.get(k) ?? null), setItem: (k, v) => { if (k === 'four-shots-kodak-auto') auto = v === 'true'; else savedPrefs.set(k, String(v)); } },
    encode: async (b, _l, opts) => { encodeOpts.push(opts); return { jpeg: b, thumb: b }; },
    now: () => clock,
    delay: async ms => { clock += ms >= 600 ? stepMs : ms; },
    transientFaultGraceMs
  });
  const bytes = Uint8Array.from([255, 216, 1, 2, 3, 255, 217]);
  const image = { size: bytes.length, arrayBuffer: async () => bytes.buffer };
  const put = id => printer.enqueue({ id, blob: image, layout: 'grid', createdAt: Date.now() });
  return { printer, writes, data, put, encodeOpts, getRemoved: () => removed, triggerUnexpectedDisconnect: () => { connected = false; callback?.(); } };
}

async function until(fn) {
  for (let i = 0; i < 2000; i++) {
    if (fn()) return;
    await Promise.resolve();
  }
  throw Error('condition not reached');
}

test('OFF skips registration; FIFO, same ID dedup and one transfer at a time', async () => {
  const f = fixture({ busyCode: 2 });
  try {
    await until(() => f.printer.snapshot().ready);
    assert.equal(f.printer.snapshot().needsAttention, false);
    assert.equal(await f.put('off'), false);
    f.printer.setAuto(true);
    await f.put('one');
    await f.put('two');
    assert.equal(await f.put('one'), false);
    assert.equal(f.writes.length, 0);
    await f.printer.connect();
    await until(() => [...f.data.values()].every(x => x.state === 'done') && !f.printer.snapshot().working);
    assert.equal(f.writes.length, 4);
    assert.deepEqual([...f.data.keys()], ['one', 'two']);
    assert.equal(f.printer.snapshot().needsAttention, false);
  } finally {
    f.printer.dispose();
  }
});

test('transient busy fault 14 (phase 5/255) clears within grace window and completes normally', async () => {
  const f = fixture({
    postSendStatuses: [
      { op: 1, phase: 5, fault: 14 },
      { op: 1, phase: 255, fault: 14 },
      { op: 1, phase: 255, fault: 0 },
      { op: 1, phase: 0, fault: 0 },
      { op: 0, phase: 7, fault: 0 }
    ]
  });
  try {
    await until(() => f.printer.snapshot().ready);
    f.printer.setAuto(true);
    await f.put('transient-14');
    await f.printer.connect();
    await until(() => f.data.get('transient-14').state === 'done' && !f.printer.snapshot().working);
    assert.equal(f.printer.snapshot().paused, false);
    assert.equal(f.printer.snapshot().needsAttention, false);
  } finally {
    f.printer.dispose();
  }
});

test('persistent fault 14 beyond grace window halts safely as uncertain without auto-retry', async () => {
  const f = fixture({
    postSendStatuses: [{ op: 1, phase: 255, fault: 14 }],
    stepMs: 2500,
    transientFaultGraceMs: 6000
  });
  try {
    await until(() => f.printer.snapshot().ready);
    f.printer.setAuto(true);
    await f.put('stuck-14');
    await f.put('next-queued');
    await f.printer.connect();
    await until(() => f.data.get('stuck-14').state === 'uncertain' && !f.printer.snapshot().working);
    assert.equal(f.data.get('next-queued').state, 'pending');
    assert.equal(f.printer.snapshot().paused, true);
    assert.equal(f.printer.snapshot().needsAttention, true);
  } finally {
    f.printer.dispose();
  }
});

test('mid-write failure blocks next job, flags attention, and paused retry guides resume without confirm()', async () => {
  const f = fixture({ failAt: 2 });
  try {
    await until(() => f.printer.snapshot().ready);
    f.printer.setAuto(true);
    await f.put('one');
    await f.put('two');
    await f.printer.connect();
    await until(() => f.data.get('one').state === 'uncertain' && !f.printer.snapshot().working);
    assert.equal(f.data.get('two').state, 'pending');
    assert.equal(f.writes.length, 2);
    assert.equal(f.printer.snapshot().paused, true);
    assert.equal(f.printer.snapshot().needsAttention, true);

    // Action resolves uncertain without blocking window.confirm and guides operator to resume.
    await f.printer.action('one', 'done');
    assert.equal(f.data.get('one').state, 'done');
    assert.match(f.printer.snapshot().notice, /대기열 재개/);
    assert.equal(f.printer.snapshot().paused, true);
  } finally {
    f.printer.dispose();
  }
});

test('startup recovers interrupted printing job into uncertain before connect', async () => {
  const bytes = Uint8Array.from([255, 216, 1, 2, 3, 255, 217]);
  const f = fixture({
    seed: [{ id: 'crashed-1', state: 'printing', createdAt: Date.now(), jpeg: { size: bytes.length, arrayBuffer: async () => bytes.buffer } }]
  });
  try {
    await until(() => f.printer.snapshot().ready);
    assert.equal(f.data.get('crashed-1').state, 'uncertain');
    assert.equal(f.printer.snapshot().needsAttention, true);
    await f.printer.action('crashed-1', 'cancel');
    assert.equal(f.data.get('crashed-1').state, 'cancelled');
    assert.equal(f.printer.snapshot().needsAttention, false);
  } finally {
    f.printer.dispose();
  }
});

test('manual disconnect detaches listener and preserves disconnect notice', async () => {
  const f = fixture();
  try {
    await until(() => f.printer.snapshot().ready);
    await f.printer.connect();
    assert.equal(f.printer.snapshot().connected, true);
    f.printer.disconnect();
    assert.equal(f.printer.snapshot().connected, false);
    assert.equal(f.printer.snapshot().notice, '연결 해제됨');
    assert.equal(f.getRemoved(), 1);
  } finally {
    f.printer.dispose();
  }
});

test('multi-sheet enqueue (sheets=2 for 4 strips) queues two sequential 1-sheet jobs and blocks duplicate team ID', async () => {
  const f = fixture();
  try {
    await until(() => f.printer.snapshot().ready);
    f.printer.setAuto(true);
    const bytes = Uint8Array.from([255, 216, 1, 2, 3, 255, 217]);
    const image = { size: bytes.length, arrayBuffer: async () => bytes.buffer };
    assert.equal(await f.printer.enqueue({ id: 'team-4cut', blob: image, layout: 'strip', createdAt: Date.now(), sheets: 2 }), true);
    assert.equal(await f.printer.enqueue({ id: 'team-4cut', blob: image, layout: 'strip', createdAt: Date.now(), sheets: 2 }), false);
    assert.deepEqual([...f.data.keys()], ['team-4cut', 'team-4cut#2']);
    assert.equal(f.data.get('team-4cut').sheetTotal, 2);
    assert.equal(f.data.get('team-4cut#2').sheetIndex, 2);
    await f.printer.connect();
    await until(() => [...f.data.values()].every(x => x.state === 'done') && !f.printer.snapshot().working);
    // Two separate jobs -> 2 headers (each with byte[6] === 1) + 2 payload chunks = 4 writes.
    assert.equal(f.writes.length, 4);
    assert.equal(f.writes[0][6], 1);
    assert.equal(f.writes[2][6], 1);
  } finally {
    f.printer.dispose();
  }
});

test('stripCutGuideSpec places center seam at x=620 for 1:3 dual-strip and skips single-copy layouts', () => {
  assert.equal(PRINT_JPEG_QUALITY, 0.96);
  const stripP = placement('strip', 600, 1800);
  const spec = stripCutGuideSpec(stripP);
  assert.ok(spec);
  assert.equal(spec.x, 620);
  assert.ok(spec.topMark.y1 < spec.topMark.y2 && spec.topMark.y2 < stripP.y);
  assert.ok(spec.bottomMark.y1 > stripP.y + stripP.h && spec.bottomMark.y1 < spec.bottomMark.y2);
  assert.equal(spec.centerLine.y1, stripP.y + 8);
  assert.equal(spec.centerLine.y2, stripP.y + stripP.h - 8);

  const strokes = [];
  const fakeCtx = {
    save() {}, restore() {},
    beginPath() {}, moveTo(x, y) { strokes.push(['M', x, y]); }, lineTo(x, y) { strokes.push(['L', x, y]); },
    setLineDash() {}, stroke() {}
  };
  assert.equal(drawStripCutGuide(fakeCtx, stripP, 'rgb(5,5,5)'), true);
  assert.equal(strokes.length, 6);
  assert.equal(stripCutGuideSpec(placement('grid', 1200, 1800)), null);
  assert.equal(drawStripCutGuide(fakeCtx, placement('postcard', 1800, 1200)), false);
});

test('qrExclusionRects covers both 1:3 strip QR zones and rotated postcard QR zone within canvas', () => {
  const stripRects = qrExclusionRects('strip', placement('strip', 600, 1800));
  assert.equal(stripRects.length, 2);
  assert.ok(stripRects[0].x < 620 && stripRects[1].x > 620);
  assert.equal(stripRects[0].y, stripRects[1].y);
  for (const r of stripRects) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= PRINT_CANVAS.width && r.y + r.h <= PRINT_CANVAS.height);
  }
  const postRects = qrExclusionRects('postcard', placement('postcard', 1800, 1200));
  assert.equal(postRects.length, 1);
  assert.ok(postRects[0].x >= 0 && postRects[0].y >= 0);
  assert.ok(postRects[0].x + postRects[0].w <= PRINT_CANVAS.width);
  assert.ok(postRects[0].y + postRects[0].h <= PRINT_CANVAS.height);
});

test('enhancePrintImageData sharpens photo edges while keeping QR exclusion zone bit-identical', () => {
  assert.equal(normalizeEnhancePreset('unknown'), 'subtle');
  assert.equal(normalizeEnhancePreset('off'), 'off');
  assert.equal(normalizeEnhancePreset('medium'), 'medium');
  assert.ok(PRINT_ENHANCE_PRESETS.subtle.sharpAmount > 0 && PRINT_ENHANCE_PRESETS.medium.sharpAmount > PRINT_ENHANCE_PRESETS.subtle.sharpAmount);

  const w = 16, h = 16;
  const makePattern = () => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const bright = x >= 8 ? 190 : 80;
        data[i] = bright;
        data[i + 1] = bright - 10;
        data[i + 2] = bright - 20;
        data[i + 3] = 255;
      }
    }
    return { width: w, height: h, data };
  };

  // 'off' does not modify pixels.
  const offImg = makePattern();
  const offSnap = offImg.data.slice();
  assert.equal(enhancePrintImageData(offImg, 'off'), false);
  assert.deepEqual([...offImg.data], [...offSnap]);

  // 'medium' boosts edge contrast outside excludeRects, leaves excludeRects untouched.
  const img = makePattern();
  const qrRect = { x: 0, y: 10, w: 6, h: 6 };
  const beforeQr = [];
  for (let y = 10; y < 16; y++) for (let x = 0; x < 6; x++) beforeQr.push(img.data[(y * w + x) * 4]);
  assert.equal(enhancePrintImageData(img, 'medium', { bounds: { x: 0, y: 0, w, h }, excludeRects: [qrRect] }), true);

  // Edge at x=8, y=4 should be brighter than original 190; x=7, y=4 darker than original 80.
  assert.ok(img.data[(4 * w + 8) * 4] > 190);
  assert.ok(img.data[(4 * w + 7) * 4] < 80);

  // QR exclusion zone must remain bit-identical.
  const afterQr = [];
  for (let y = 10; y < 16; y++) for (let x = 0; x < 6; x++) afterQr.push(img.data[(y * w + x) * 4]);
  assert.deepEqual(afterQr, beforeQr);
});

test('setEnhance persists preset and passes it into print encoder', async () => {
  const f = fixture();
  try {
    await until(() => f.printer.snapshot().ready);
    assert.equal(f.printer.snapshot().enhance, 'subtle');
    f.printer.setEnhance('medium');
    assert.equal(f.printer.snapshot().enhance, 'medium');
    f.printer.setAuto(true);
    await f.put('enhance-job');
    assert.equal(f.encodeOpts.at(-1)?.enhance, 'medium');
  } finally {
    f.printer.dispose();
  }
});
