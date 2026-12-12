// Local-only PD460 spooler. Framing and pacing match the successful Bluefy test.
import { geometry } from './compositor.js';
const UUID = x => '9877e0' + x + '-a4d5-4860-a50b-ac10d83b6967';
const wait = ms => new Promise(r => setTimeout(r, ms));
const DAY = 86400000, MAX_JOBS = 40, MAX_BYTES = 60 * 1024 * 1024;
const THUMB_W = 120, THUMB_H = 180;
const TRANSIENT_FAULT14_GRACE_MS = 10000;

// PD460 4x6 borderless 4PASS dye-sub printers physically overscan ~3-3.5% on each edge.
// 1240 x 1864 minus (48px L/R, 74px T/B) yields an exact 2:3 safe area (1144 x 1716),
// so two 1:3 vertical strips (572 x 1716 each) sit at integer coordinates without outer/bottom crop.
export const PRINT_CANVAS = Object.freeze({ width: 1240, height: 1864 });
export const PRINT_SAFE_INSET = Object.freeze({ x: 48, y: 74 });
export const PRINT_JPEG_QUALITY = 0.96;
export const PRINT_ENHANCE_PRESETS = Object.freeze({
  off: Object.freeze({ id: 'off', contrast: 1, saturation: 1, blackPull: 0, sharpAmount: 0, sharpThreshold: 0 }),
  subtle: Object.freeze({ id: 'subtle', contrast: 1.07, saturation: 1.07, blackPull: 4, sharpAmount: 0.45, sharpThreshold: 5 }),
  medium: Object.freeze({ id: 'medium', contrast: 1.13, saturation: 1.13, blackPull: 7, sharpAmount: 0.78, sharpThreshold: 4 })
});
export function normalizeEnhancePreset(value) {
  return value === 'off' || value === 'medium' ? value : 'subtle';
}

const FAULT = {
  1: '리본 소진 가능',
  2: '용지 부족 가능',
  3: '용지 걸림 가능',
  4: '모드 위치 오류 가능',
  5: '카트리지 없음 가능',
  6: '전원 오류 가능',
  9: '용지 경로 오류 가능',
  10: '온도 대기 가능'
};
const LABEL = {
  pending: '대기',
  printing: '인쇄 중',
  done: '완료',
  failed: '실패 (미전송)',
  uncertain: '출력 확인 필요',
  cancelled: '취소'
};

function put24(b, p, n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffff) throw Error('Invalid 24-bit value');
  b[p] = n >>> 16;
  b[p + 1] = (n >>> 8) & 255;
  b[p + 2] = n & 255;
}
export function header(n) {
  const h = new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
  put24(h, 0, n);
  return h;
}
export function packet(bytes, offset) {
  const s = bytes.subarray(offset, offset + 200), p = new Uint8Array(s.length + 5);
  put24(p, 0, offset);
  p[3] = s.length >>> 8;
  p[4] = s.length & 255;
  p.set(s, 5);
  return p;
}
export function decodeStatus(a) {
  if (a.length !== 17 || a[0] !== 6) throw Error('PD460 상태 형식 불일치');
  return { busy: a[1] !== 0, phase: a[2], fault: a[3], raw: a };
}
export function completed(initial, current, busySeen) {
  return current[1] === 0 && current[2] === 7 && current[3] === 0 &&
    (busySeen || current[10] !== initial[10] || current[11] !== initial[11]);
}
// Captured successful official-app PD460 job shows brief fault=14 (0x0E) while busy in phase 5/255
// right after JPEG transfer before clearing to 0 and completing normally (~3s).
export function isTransientPostSendFault(s) {
  return Boolean(s && s.busy && s.fault === 14 && (s.phase === 5 || s.phase === 255));
}
function faultMessage(s) {
  return '프린터 오류 ' + s.fault + ' · ' + (FAULT[s.fault] || '기기 확인 필요') + ' (코드 해석은 추정)';
}
function jpegValid(b) {
  return b.length > 4 && b.length <= 0xffffff && b[0] === 255 && b[1] === 216 && b[b.length - 2] === 255 && b[b.length - 1] === 217;
}
export function placement(layout, w, h, inset = PRINT_SAFE_INSET) {
  const insetX = Math.max(0, Number(inset?.x) || 0);
  const insetY = Math.max(0, Number(inset?.y) || 0);
  const availW = Math.max(1, PRINT_CANVAS.width - insetX * 2);
  const availH = Math.max(1, PRINT_CANVAS.height - insetY * 2);
  const portrait = layout === 'postcard' ? { w: h, h: w } : { w, h };
  const copies = layout === 'strip' ? 2 : 1;
  const scale = Math.min(availW / (portrait.w * copies), availH / portrait.h);
  const drawW = portrait.w * scale;
  const drawH = portrait.h * scale;
  return {
    copies,
    rotated: layout === 'postcard',
    w: drawW,
    h: drawH,
    x: insetX + (availW - drawW * copies) / 2,
    y: insetY + (availH - drawH) / 2
  };
}

export function stripCutGuideSpec(p) {
  if (!p || p.copies !== 2) return null;
  const x = Math.round(p.x + p.w);
  const topMarkEnd = Math.max(12, Math.floor(p.y) - 10);
  const bottomMarkStart = Math.min(PRINT_CANVAS.height - 12, Math.ceil(p.y + p.h) + 10);
  return {
    x,
    topMark: { y1: 12, y2: topMarkEnd },
    bottomMark: { y1: bottomMarkStart, y2: PRINT_CANVAS.height - 12 },
    centerLine: { y1: Math.ceil(p.y) + 8, y2: Math.floor(p.y + p.h) - 8 }
  };
}
function isDarkCssRgb(fill) {
  if (typeof fill !== 'string') return false;
  const m = fill.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/i);
  if (!m) return false;
  const lum = Number(m[1]) * 0.2126 + Number(m[2]) * 0.7152 + Number(m[3]) * 0.0722;
  return lum < 128;
}
export function drawStripCutGuide(ctx, p, edgeFill = '#fff') {
  const spec = stripCutGuideSpec(p);
  if (!spec || !ctx) return false;
  const dark = isDarkCssRgb(edgeFill);
  ctx.save();
  // Crisp outer crop marks in overscan/safe margin for scissors or paper trimmer alignment.
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.65)' : 'rgba(60,60,60,0.55)';
  ctx.lineWidth = 2;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(spec.x, spec.topMark.y1);
  ctx.lineTo(spec.x, spec.topMark.y2);
  ctx.moveTo(spec.x, spec.bottomMark.y1);
  ctx.lineTo(spec.x, spec.bottomMark.y2);
  ctx.stroke();
  // Subtle 1px dashed guide along the seam between the two 1:3 strips.
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.34)' : 'rgba(80,80,80,0.32)';
  ctx.lineWidth = 1;
  ctx.setLineDash([8, 10]);
  ctx.beginPath();
  ctx.moveTo(spec.x, spec.centerLine.y1);
  ctx.lineTo(spec.x, spec.centerLine.y2);
  ctx.stroke();
  ctx.restore();
  return true;
}


export function qrExclusionRects(layout, p, pad = 4) {
  if (!p) return [];
  const g = geometry(layout);
  const qr = g?.footer?.qr;
  if (!qr) return [];
  const rects = [];
  if (p.rotated) {
    // Postcard draw: translate(p.x + p.w, p.y) -> rotate(+90 deg) -> drawImage(img, 0, 0, p.h, p.w)
    const u0 = qr.x / g.width;
    const u1 = (qr.x + qr.size) / g.width;
    const v0 = qr.y / g.height;
    const v1 = (qr.y + qr.size) / g.height;
    rects.push({
      x: Math.max(0, Math.floor(p.x + p.w - v1 * p.w) - pad),
      y: Math.max(0, Math.floor(p.y + u0 * p.h) - pad),
      w: Math.ceil((v1 - v0) * p.w) + pad * 2,
      h: Math.ceil((u1 - u0) * p.h) + pad * 2
    });
  } else {
    const sx = p.w / g.width;
    const sy = p.h / g.height;
    for (let i = 0; i < p.copies; i++) {
      const baseX = p.x + i * p.w;
      rects.push({
        x: Math.max(0, Math.floor(baseX + qr.x * sx) - pad),
        y: Math.max(0, Math.floor(p.y + qr.y * sy) - pad),
        w: Math.ceil(qr.size * sx) + pad * 2,
        h: Math.ceil(qr.size * sy) + pad * 2
      });
    }
  }
  return rects;
}

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

// Print-only luminance unsharp mask + subtle dye-sub tone/saturation boost.
// Leaves QR regions (excludeRects) and pixels outside print bounds completely untouched.
export function enhancePrintImageData(imageData, presetId = 'subtle', { bounds = null, excludeRects = [] } = {}) {
  const preset = PRINT_ENHANCE_PRESETS[normalizeEnhancePreset(presetId)];
  if (!preset || preset.id === 'off' || !imageData?.data) return false;
  const width = imageData.width;
  const height = imageData.height;
  const data = imageData.data;
  if (width < 3 || height < 3) return false;

  const x0 = Math.max(0, Math.floor(bounds ? bounds.x : 0));
  const y0 = Math.max(0, Math.floor(bounds ? bounds.y : 0));
  const x1 = Math.min(width, Math.ceil(bounds ? bounds.x + bounds.w : width));
  const y1 = Math.min(height, Math.ceil(bounds ? bounds.y + bounds.h : height));
  const bw = x1 - x0;
  const bh = y1 - y0;
  if (bw < 3 || bh < 3) return false;

  const { contrast, saturation, blackPull, sharpAmount, sharpThreshold } = preset;

  // Build luminance buffer only for the active print bounds so memory stays compact (~7.8MB max).
  const luma = new Float32Array(bw * bh);
  for (let row = 0; row < bh; row++) {
    const sy = y0 + row;
    let srcOff = (sy * width + x0) * 4;
    let dstOff = row * bw;
    for (let col = 0; col < bw; col++, srcOff += 4, dstOff++) {
      luma[dstOff] = data[srcOff] * 0.2126 + data[srcOff + 1] * 0.7152 + data[srcOff + 2] * 0.0722;
    }
  }

  const isExcluded = (px, py) => {
    for (let i = 0; i < excludeRects.length; i++) {
      const r = excludeRects[i];
      if (px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h) return true;
    }
    return false;
  };

  for (let row = 0; row < bh; row++) {
    const sy = y0 + row;
    const rUp = row > 0 ? row - 1 : 0;
    const rDn = row + 1 < bh ? row + 1 : bh - 1;
    const rowOff = row * bw;
    const upOff = rUp * bw;
    const dnOff = rDn * bw;

    for (let col = 0; col < bw; col++) {
      const sx = x0 + col;
      if (excludeRects.length && isExcluded(sx, sy)) continue;

      const idx = (sy * width + sx) * 4;
      let r = data[idx];
      let g = data[idx + 1];
      let b = data[idx + 2];

      // 1) Luminance-only 3x3 Gaussian unsharp mask (prevents color fringing & preserves smooth skin via threshold).
      if (sharpAmount > 0) {
        const cLt = col > 0 ? col - 1 : 0;
        const cRt = col + 1 < bw ? col + 1 : bw - 1;
        const centerY = luma[rowOff + col];
        const blurY = (
          luma[upOff + cLt] + luma[upOff + col] * 2 + luma[upOff + cRt] +
          luma[rowOff + cLt] * 2 + centerY * 4 + luma[rowOff + cRt] * 2 +
          luma[dnOff + cLt] + luma[dnOff + col] * 2 + luma[dnOff + cRt]
        ) * 0.0625;
        const diff = centerY - blurY;
        const absDiff = diff < 0 ? -diff : diff;
        if (absDiff > sharpThreshold) {
          const effective = (diff > 0 ? (absDiff - sharpThreshold) : -(absDiff - sharpThreshold)) * sharpAmount;
          const clampedDelta = effective > 32 ? 32 : effective < -32 ? -32 : effective;
          r += clampedDelta;
          g += clampedDelta;
          b += clampedDelta;
        }
      }

      // 2) Smooth shadow-toe pull (counteracts lifted blacks on reflective dye-sub paper without crushing deep shadows).
      if (blackPull > 0) {
        const yNorm = Math.max(0, Math.min(1, (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255));
        const toe = blackPull * (1 - yNorm) * (1 - yNorm);
        r -= toe;
        g -= toe;
        b -= toe;
      }

      // 3) Mild contrast & saturation boost around neutral mid-gray.
      if (contrast !== 1) {
        r = (r - 127.5) * contrast + 127.5;
        g = (g - 127.5) * contrast + 127.5;
        b = (b - 127.5) * contrast + 127.5;
      }
      if (saturation !== 1) {
        const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
        r = y + (r - y) * saturation;
        g = y + (g - y) * saturation;
        b = y + (b - y) * saturation;
      }

      data[idx] = clampByte(r);
      data[idx + 1] = clampByte(g);
      data[idx + 2] = clampByte(b);
    }
  }
  return true;
}

function sampleEdgeFill(img) {
  try {
    const sw = Math.min(img.naturalWidth || img.width || 0, 120);
    const sh = Math.min(img.naturalHeight || img.height || 0, 180);
    if (sw < 8 || sh < 8) return '#fff';
    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0, sw, sh);
    const pts = [[2, 2], [sw - 3, 2], [2, sh - 3], [sw - 3, sh - 3]];
    const samples = pts.map(([px, py]) => x.getImageData(px, py, 1, 1).data);
    c.width = c.height = 0;
    if (samples.some(d => d[3] < 245)) return '#fff';
    const base = samples[0];
    const uniform = samples.every(d =>
      Math.abs(d[0] - base[0]) <= 24 &&
      Math.abs(d[1] - base[1]) <= 24 &&
      Math.abs(d[2] - base[2]) <= 24
    );
    if (!uniform) return '#fff';
    const r = Math.round(samples.reduce((s, d) => s + d[0], 0) / samples.length);
    const g = Math.round(samples.reduce((s, d) => s + d[1], 0) / samples.length);
    const b = Math.round(samples.reduce((s, d) => s + d[2], 0) / samples.length);
    return `rgb(${r},${g},${b})`;
  } catch {
    return '#fff';
  }
}
function jobBlobBytes(r) {
  return (r?.jpeg?.size || 0) + (r?.thumb?.size || 0);
}
export function planStorageAdd(rows, job, { now = Date.now(), maxJobs = MAX_JOBS, maxBytes = MAX_BYTES, ttl = DAY } = {}) {
  if (rows.some(r => r.id === job.id)) return { duplicate: true, removeIds: [], evictIds: [] };
  const removeIds = [];
  const keep = [];
  for (const r of rows) {
    if (r.state === 'printing' || now - r.createdAt < ttl) keep.push(r);
    else removeIds.push(r.id);
  }
  const incomingBytes = jobBlobBytes(job);
  let jpegCount = keep.filter(r => r.jpeg).length;
  let totalBytes = keep.reduce((n, r) => n + jobBlobBytes(r), 0);
  const evictIds = [];
  if (jpegCount >= maxJobs || totalBytes + incomingBytes > maxBytes) {
    const candidates = keep
      .filter(r => (r.jpeg || r.thumb) && (r.state === 'done' || r.state === 'cancelled'))
      .sort((a, b) => (a.updatedAt || a.createdAt) - (b.updatedAt || b.createdAt));
    for (const c of candidates) {
      if (jpegCount < maxJobs && totalBytes + incomingBytes <= maxBytes) break;
      evictIds.push(c.id);
      if (c.jpeg) jpegCount--;
      totalBytes -= jobBlobBytes(c);
    }
  }
  if (jpegCount >= maxJobs || totalBytes + incomingBytes > maxBytes) {
    throw Error('인쇄 저장 한도 도달 · 대기·확인 필요 항목을 정리해 주세요.');
  }
  return { duplicate: false, removeIds, evictIds };
}

async function makeJpeg(source, layout, { enhance = 'subtle' } = {}) {
  const isCanvas = Boolean(source && typeof source.getContext === 'function' && source.width > 0 && source.height > 0);
  const url = isCanvas ? '' : URL.createObjectURL(source);
  const img = isCanvas ? source : new Image();
  const canvas = document.createElement('canvas');
  canvas.width = PRINT_CANVAS.width;
  canvas.height = PRINT_CANVAS.height;
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = THUMB_W;
  thumbCanvas.height = THUMB_H;
  try {
    if (!isCanvas) {
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(Error('완성 사진을 읽을 수 없어요.'));
        img.src = url;
      });
    }
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const p = placement(layout, srcW, srcH);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    const edgeFill = sampleEdgeFill(img);
    ctx.fillStyle = edgeFill;
    ctx.fillRect(0, 0, PRINT_CANVAS.width, PRINT_CANVAS.height);
    if (p.rotated) {
      ctx.save();
      ctx.translate(p.x + p.w, p.y);
      ctx.rotate(Math.PI / 2);
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, p.h, p.w);
      ctx.restore();
    } else {
      for (let i = 0; i < p.copies; i++) ctx.drawImage(img, p.x + i * p.w, p.y, p.w, p.h);
    }
    const presetId = normalizeEnhancePreset(enhance);
    if (presetId !== 'off') {
      const imgData = ctx.getImageData(0, 0, PRINT_CANVAS.width, PRINT_CANVAS.height);
      enhancePrintImageData(imgData, presetId, {
        bounds: { x: p.x, y: p.y, w: p.w * p.copies, h: p.h },
        excludeRects: qrExclusionRects(layout, p)
      });
      ctx.putImageData(imgData, 0, 0);
    }
    if (!p.rotated) drawStripCutGuide(ctx, p, edgeFill);
    const jpeg = await new Promise((resolve, reject) =>
      canvas.toBlob(b => (b ? resolve(b) : reject(Error('JPEG 변환 실패'))), 'image/jpeg', PRINT_JPEG_QUALITY)
    );
    let thumb = null;
    try {
      const tctx = thumbCanvas.getContext('2d');
      tctx.fillStyle = '#fff';
      tctx.fillRect(0, 0, THUMB_W, THUMB_H);
      tctx.drawImage(canvas, 0, 0, THUMB_W, THUMB_H);
      thumb = await new Promise(resolve => thumbCanvas.toBlob(b => resolve(b || null), 'image/jpeg', 0.72));
    } catch {
      thumb = null;
    }
    return { jpeg, thumb };
  } finally {
    if (url) URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
    thumbCanvas.width = thumbCanvas.height = 0;
  }
}

// Separate IndexedDB: upload queue and participant QR data are untouched.
function createStore() {
  let opening;
  function open() {
    return opening ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('four-shots-kodak-spool-v1', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('jobs', { keyPath: 'id' });
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); opening = null; };
        db.onclose = () => { opening = null; };
        resolve(db);
      };
      req.onerror = () => { opening = null; reject(req.error); };
      req.onblocked = () => { opening = null; reject(Error('인쇄 저장소가 다른 탭에서 사용 중이에요.')); };
    });
  }
  async function tx(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('jobs', mode), s = t.objectStore('jobs');
      let result, err;
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(err || t.error);
      t.onabort = () => reject(err || t.error || Error('저장 실패'));
      const get = s.getAll();
      get.onsuccess = () => {
        try { result = fn(s, get.result); }
        catch (e) { err = e; t.abort(); }
      };
    });
  }
  return {
    list: () => tx('readonly', (_, rows) => rows.sort((a, b) => a.createdAt - b.createdAt)),
    add: job => tx('readwrite', (s, rows) => {
      const plan = planStorageAdd(rows, job);
      if (plan.duplicate) return false;
      for (const id of plan.removeIds) s.delete(id);
      if (plan.evictIds.length) {
        const byId = new Map(rows.map(r => [r.id, r]));
        for (const id of plan.evictIds) {
          const r = byId.get(id);
          if (r) s.put({ ...r, jpeg: null, thumb: null });
        }
      }
      s.add(job);
      return true;
    }),
    change: (id, allowed, patch) => tx('readwrite', (s, rows) => {
      const r = rows.find(v => v.id === id);
      if (!r || !allowed.includes(r.state)) return false;
      s.put({ ...r, ...patch, updatedAt: Date.now() });
      return true;
    }),
    claim: auto => tx('readwrite', (s, rows) => {
      if (rows.some(r => r.state === 'printing' || r.state === 'uncertain')) return null;
      const r = rows
        .filter(r => r.state === 'pending' && (auto || r.manual) && Date.now() - r.createdAt < DAY)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!r) return null;
      const next = { ...r, state: 'printing', updatedAt: Date.now(), attempts: (r.attempts || 0) + 1 };
      s.put(next);
      return next;
    }),
    recover: () => tx('readwrite', (s, rows) => {
      for (const r of rows) {
        if (r.state === 'printing') s.put({ ...r, state: 'uncertain', message: '앱이 중단되어 실제 출력 여부 확인 필요' });
        else if (Date.now() - r.createdAt >= DAY) s.delete(r.id);
      }
    }),
    prune: () => tx('readwrite', (s, rows) => {
      for (const r of rows) if (r.state !== 'printing' && Date.now() - r.createdAt >= DAY) s.delete(r.id);
    }),
    clearFinished: () => tx('readwrite', (s, rows) => {
      for (const r of rows) {
        if (['done', 'cancelled'].includes(r.state) && (r.jpeg || r.thumb)) {
          s.put({ ...r, jpeg: null, thumb: null });
        }
      }
    })
  };
}

export function createKodakPrinter({
  onChange = () => {},
  onError = () => {},
  store = createStore(),
  encode = makeJpeg,
  delay = wait,
  now = () => Date.now(),
  transientFaultGraceMs = TRANSIENT_FAULT14_GRACE_MS,
  browser = globalThis.navigator,
  prefs
} = {}) {
  let auto = false, enhance = 'subtle', device = null, writer = null, reader = null;
  let working = false, connecting = false, checking = false, paused = false;
  let active = null, progress = 0, notice = '', rows = [], ready = false, init = null;
  let leaseRelease = null, leasePending = false, renderVersion = 0;
  let manualDisconnect = false, alertError = false;

  const supported = () => Boolean(browser?.bluetooth?.requestDevice);
  try {
    const storePrefs = prefs ?? globalThis.localStorage;
    auto = storePrefs?.getItem('four-shots-kodak-auto') === 'true';
    const savedEnhance = storePrefs?.getItem('four-shots-kodak-enhance');
    if (savedEnhance) enhance = normalizeEnhancePreset(savedEnhance);
  } catch {}
  const connected = () => Boolean(device?.gatt?.connected && writer && reader);
  const needsAttention = () => Boolean(
    alertError ||
    rows.some(r => r.state === 'failed' || r.state === 'uncertain') ||
    (auto && (!connected() || paused))
  );
  const snapshot = () => ({
    auto,
    enhance,
    connected: connected(),
    supported: supported(),
    working,
    connecting,
    paused,
    ready,
    active,
    progress,
    notice,
    rows,
    needsAttention: needsAttention()
  });

  function emit() { try { onChange(snapshot()); } catch {} }
  async function refresh() {
    const token = ++renderVersion;
    const next = await store.list();
    if (token === renderVersion) { rows = next; emit(); }
    return next;
  }
  function error(e, { flagAlert = true } = {}) {
    notice = e?.message || String(e);
    if (flagAlert && (auto || working || rows.some(r => ['pending', 'failed', 'uncertain'].includes(r.state)))) {
      alertError = true;
    }
    emit();
    try { onError(notice); } catch {}
  }

  function detachDevice() {
    const prev = device;
    device = null;
    writer = null;
    reader = null;
    if (prev && typeof prev.removeEventListener === 'function') {
      try { prev.removeEventListener('gattserverdisconnected', disconnected); } catch {}
    }
    return prev;
  }

  async function acquireLease() {
    if (leaseRelease) return;
    if (!browser?.locks?.request) return; // Bluefy builds without Web Locks: use only one booth tab.
    if (leasePending) throw Error('프린터 연결 중이에요.');
    leasePending = true;
    try {
      await new Promise((resolve, reject) => {
        browser.locks.request('four-shots-kodak-printer', { ifAvailable: true }, lock => {
          if (!lock) { reject(Error('다른 부스 탭이 프린터를 사용 중이에요.')); return; }
          return new Promise(done => { leaseRelease = done; resolve(); });
        }).catch(reject);
      });
    } finally {
      leasePending = false;
    }
  }
  function releaseLease() {
    if (leaseRelease) { leaseRelease(); leaseRelease = null; }
  }

  async function recoverIfIdleOnStartup() {
    if (!browser?.locks?.request) {
      await store.recover();
      return;
    }
    await browser.locks.request('four-shots-kodak-printer', { ifAvailable: true }, async lock => {
      if (lock) await store.recover();
    });
  }

  function initialize() {
    return init ||= (async () => {
      try {
        await recoverIfIdleOnStartup();
        await store.prune();
        await refresh();
        ready = true;
        emit();
      } catch (e) {
        error(e);
      }
    })();
  }

  async function status() {
    if (!connected()) throw Error('블루투스 연결 끊김');
    const d = await reader.readValue(), a = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    return decodeStatus(a);
  }

  function disconnected() {
    const wasManual = manualDisconnect;
    detachDevice();
    paused = true;
    if (wasManual) {
      notice = '연결 해제됨';
    } else {
      notice = '블루투스 연결 끊김 · 다시 연결 후 상태 확인';
      if (auto || working || rows.some(r => r.state === 'pending')) alertError = true;
    }
    if (!working) releaseLease();
    emit();
  }

  async function connect() {
    if (working || connecting || connected()) return;
    if (!supported()) { error(Error('이 브라우저는 BLE를 지원하지 않아요. Bluefy에서 열어 주세요.'), { flagAlert: false }); return; }
    connecting = true;
    emit();
    let selected = null;
    try {
      // Keep the picker directly in the user gesture. No await before requestDevice.
      selected = await browser.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [UUID('cb')] });
      await initialize();
      if (!ready) throw Error('인쇄 저장소를 열 수 없어요.');
      await acquireLease();
      await store.recover();
      await refresh();
      detachDevice();
      manualDisconnect = false;
      device = selected;
      device.addEventListener('gattserverdisconnected', disconnected);
      const server = await device.gatt.connect(), s = await server.getPrimaryService(UUID('cb'));
      writer = await s.getCharacteristic(UUID('cc'));
      reader = await s.getCharacteristic(UUID('cd'));
      if (!writer.properties.writeWithoutResponse || typeof writer.writeValueWithoutResponse !== 'function') throw Error('BLE 쓰기 기능 미지원');
      const identity = await s.getCharacteristic(UUID('ce')), value = await identity.readValue();
      const model = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (model.length < 199 || String.fromCharCode(...model.slice(183, 199)).split('\0')[0].trim() !== 'PD460') throw Error('PD460 모델만 지원해요.');
      const current = await status();
      paused = Boolean(current.fault || current.busy || rows.some(r => r.state === 'uncertain'));
      alertError = Boolean(current.fault);
      notice = current.fault
        ? faultMessage(current)
        : current.busy
          ? '프린터가 작동 중이에요. 완료 후 재개하세요.'
          : paused
            ? '이전 출력 여부를 확인해 주세요.'
            : 'PD460 연결 완료';
    } catch (e) {
      const prev = detachDevice() || selected;
      manualDisconnect = true;
      try { if (prev?.gatt?.connected) prev.gatt.disconnect(); } catch {}
      releaseLease();
      paused = true;
      const cancelledPicker = e?.name === 'NotFoundError';
      error(e, { flagAlert: !cancelledPicker });
    } finally {
      connecting = false;
      emit();
      kick();
    }
  }

  function disconnect(force = false) {
    if (!force && (working || connecting || checking)) return;
    const prev = detachDevice();
    manualDisconnect = true;
    try { if (prev?.gatt?.connected) prev.gatt.disconnect(); } catch {}
    releaseLease();
    paused = true;
    notice = '연결 해제됨';
    emit();
  }

  async function enqueue({ id, blob, layout, createdAt, sheets = 1 }) {
    if (!auto) return false;
    const sheetCount = Math.max(1, Math.min(4, Math.trunc(Number(sheets) || 1)));
    const jobIds = Array.from({ length: sheetCount }, (_, i) => (i === 0 ? id : `${id}#${i + 1}`));
    try {
      await initialize();
      if (!ready) throw Error('인쇄 저장소를 열 수 없어요.');
      const existing = await store.list();
      if (jobIds.some(jobId => existing.some(r => r.id === jobId))) return false;
      const encoded = await encode(blob, layout, { enhance });
      const jpeg = encoded && typeof encoded === 'object' && 'jpeg' in encoded ? encoded.jpeg : encoded;
      const thumb = encoded && typeof encoded === 'object' && 'thumb' in encoded ? encoded.thumb : null;
      const baseTime = createdAt || Date.now();
      let addedCount = 0;
      for (let i = 0; i < jobIds.length; i++) {
        const added = await store.add({
          id: jobIds[i],
          layout,
          sheetIndex: i + 1,
          sheetTotal: sheetCount,
          createdAt: baseTime + i,
          updatedAt: Date.now(),
          jpeg,
          thumb,
          state: 'pending',
          manual: false,
          attempts: 0,
          message: ''
        });
        if (added) addedCount++;
      }
      await refresh();
      kick();
      return addedCount > 0;
    } catch (e) {
      error(e);
      throw e;
    }
  }

  function setAuto(value) {
    auto = Boolean(value);
    if (!auto && !rows.some(r => r.state === 'failed' || r.state === 'uncertain')) alertError = false;
    try { (prefs ?? globalThis.localStorage)?.setItem('four-shots-kodak-auto', String(auto)); }
    catch { notice = '자동 인쇄 설정을 영구 저장하지 못했어요.'; }
    emit();
    if (auto) kick();
  }

  function setEnhance(value) {
    enhance = normalizeEnhancePreset(value);
    try { (prefs ?? globalThis.localStorage)?.setItem('four-shots-kodak-enhance', enhance); }
    catch { notice = '인쇄 보정 설정을 영구 저장하지 못했어요.'; }
    emit();
  }

  async function resume() {
    if (working || connecting || checking || !connected()) return;
    if (rows.some(r => r.state === 'uncertain')) {
      error(Error('출력 확인 필요 항목을 먼저 완료 처리하거나 재인쇄·취소해 주세요.'));
      return;
    }
    checking = true;
    emit();
    try {
      const s = await status();
      if (s.fault) throw Error(faultMessage(s));
      if (s.busy) throw Error('프린터가 아직 작동 중이에요.');
      paused = false;
      alertError = false;
      notice = '대기열 재개 가능';
    } catch (e) {
      paused = true;
      error(e);
    } finally {
      checking = false;
      emit();
      kick();
    }
  }

  async function performAction(id, kind) {
    if (active === id) return;
    const r = rows.find(v => v.id === id);
    if (!r) return;
    if (kind === 'retry') {
      if (!connected() || !r.jpeg) {
        error(Error('프린터를 연결하고 보관된 사진을 선택해 주세요.'));
        return;
      }
      await store.change(id, ['failed', 'uncertain', 'done', 'cancelled'], {
        state: 'pending',
        manual: true,
        message: '운영자 재인쇄 요청'
      });
    } else if (kind === 'done') {
      await store.change(id, ['uncertain'], {
        state: 'done',
        manual: false,
        message: '운영자 실물 확인'
      });
    } else if (kind === 'cancel') {
      await store.change(id, ['pending', 'failed', 'uncertain'], {
        state: 'cancelled',
        manual: false,
        message: '운영자 취소'
      });
    } else {
      return;
    }
    await refresh();
    const hasUncertain = rows.some(v => v.state === 'uncertain');
    const hasRunnablePending = rows.some(v => v.state === 'pending' && (auto || v.manual));
    if (!hasUncertain && !rows.some(v => v.state === 'failed')) alertError = false;
    if (paused) {
      if (connected()) {
        if (hasUncertain) {
          notice = '남은 출력 확인 필요 항목을 처리한 뒤 ‘상태 확인 · 대기열 재개’를 눌러 주세요.';
        } else if (hasRunnablePending) {
          notice = '대기열이 일시 정지되어 있어요. ‘상태 확인 · 대기열 재개’를 눌러 인쇄를 시작하세요.';
        } else {
          notice = '처리 완료 · 필요 시 ‘상태 확인 · 대기열 재개’로 프린터 상태를 확인하세요.';
        }
      } else if (kind === 'done' || kind === 'cancel') {
        notice = '처리 완료 · 프린터를 연결하면 대기열을 이어서 인쇄할 수 있어요.';
      }
      emit();
    }
    kick();
  }

  async function action(id, kind) {
    try { await performAction(id, kind); }
    catch (e) { error(e); }
  }

  async function printJob(job) {
    let started = false;
    try {
      const before = await status();
      if (before.fault) throw Error(faultMessage(before));
      if (before.busy) throw Error('프린터가 아직 작동 중이에요.');
      const b = new Uint8Array(await job.jpeg.arrayBuffer());
      if (!jpegValid(b)) throw Error('JPEG 데이터 오류');
      const send = async data => {
        if (!connected()) throw Error('전송 중 블루투스 연결 끊김');
        await writer.writeValueWithoutResponse(data);
      };
      started = true;
      await send(header(b.length));
      await delay(10);
      for (let off = 0; off < b.length; off += 200) {
        await send(packet(b, off));
        await delay(5);
        if (off % 10000 === 0 || off + 200 >= b.length) {
          progress = Math.min(100, Math.round((off + 200) / b.length * 100));
          notice = '사진 전송 중 ' + progress + '%';
          emit();
        }
      }
      notice = '사진 전송 완료 · 실제 인쇄 완료 확인 중';
      emit();
      let busySeen = false;
      let transientFault14Since = null;
      const deadline = now() + 180000;
      while (now() < deadline) {
        const s = await status();
        if (s.busy) busySeen = true;
        if (s.fault) {
          if (isTransientPostSendFault(s)) {
            if (transientFault14Since === null) transientFault14Since = now();
            if (now() - transientFault14Since > transientFaultGraceMs) {
              throw Error(faultMessage(s));
            }
          } else {
            throw Error(faultMessage(s));
          }
        } else {
          transientFault14Since = null;
        }
        if (completed(before.raw, s.raw, busySeen)) {
          await store.change(job.id, ['printing'], { state: 'done', manual: false, message: '프린터 완료 상태 확인' });
          alertError = false;
          notice = '인쇄 완료';
          return;
        }
        await delay(600);
      }
      throw Error('인쇄 완료를 확인하지 못했어요.');
    } catch (e) {
      paused = true;
      const message = (e?.message || String(e)) + (started ? ' · 실제 출력 확인 후에만 재인쇄하세요.' : ' · 이미지 미전송');
      await store.change(job.id, ['printing'], { state: started ? 'uncertain' : 'failed', manual: false, message });
      error(Error(message));
    }
  }

  async function drain() {
    if (working || connecting || checking || paused || !ready || !connected()) return;
    working = true;
    emit();
    try {
      await store.prune();
      while (connected() && !paused) {
        const job = await store.claim(auto);
        if (!job) break;
        active = job.id;
        progress = 0;
        await refresh();
        await printJob(job);
        active = null;
        progress = 0;
        await refresh();
      }
    } catch (e) {
      paused = true;
      error(e);
    } finally {
      active = null;
      working = false;
      progress = 0;
      if (!connected()) releaseLease();
      emit();
    }
  }

  function kick() {
    if (!rows.some(r => r.state === 'uncertain') && rows.some(r => r.state === 'pending' && (auto || r.manual))) {
      void drain();
    }
  }

  // Idle status reads never overlap with the write loop.
  async function idleCheck() {
    if (!connected() || working || checking || connecting) return;
    checking = true;
    try {
      const s = await status();
      if (s.fault) {
        paused = true;
        alertError = true;
        notice = faultMessage(s);
        emit();
      } else if (s.busy) {
        paused = true;
        notice = '프린터 작동 중 · 완료 후 재개';
        emit();
      }
    } catch (e) {
      paused = true;
      error(e);
    } finally {
      checking = false;
      kick();
    }
  }

  const interval = setInterval(() => {
    if (connected() && (auto || rows.some(r => r.state === 'pending'))) void idleCheck();
  }, 10000);
  const expiryInterval = setInterval(() => {
    if (!working) void store.prune().then(refresh).catch(error);
  }, 60000);

  // No device picker, print, or server request on startup.
  void initialize();
  return {
    snapshot,
    connect,
    disconnect: () => disconnect(false),
    setAuto,
    setEnhance,
    enqueue,
    resume,
    action,
    refresh,
    clearFinished: async () => { await store.clearFinished(); await refresh(); },
    dispose: () => {
      clearInterval(interval);
      clearInterval(expiryInterval);
      disconnect(true);
    }
  };
}

// Mount only inside the existing operator dialog.
export function mountKodakPrinter(panel, { onError = () => {}, onStateChange = () => {} } = {}) {
  if (!panel) return null;
  const $ = id => panel.querySelector('#' + id);
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };

  const settingsOpen = document.querySelector('#settings-open');
  let alertDot = settingsOpen?.querySelector('.printer-alert-dot') || null;
  if (!alertDot && settingsOpen) {
    alertDot = document.createElement('span');
    alertDot.className = 'printer-alert-dot';
    alertDot.setAttribute('aria-hidden', 'true');
    alertDot.hidden = true;
    settingsOpen.append(alertDot);
  }

  let urls = [], lastRows = null, lastConnected = null, lastActive = null, lastConfirmKey = null;
  let confirmKey = null;

  function revokePreviewUrls() {
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
  }
  function button(text, fn, extraCls = '') {
    const b = el('button', text, 'button secondary' + (extraCls ? ' ' + extraCls : ''));
    b.type = 'button';
    b.addEventListener('click', () => { Promise.resolve().then(fn).catch(onError); });
    return b;
  }
  function updateClearButton() {
    const btn = $('kodak-clear');
    if (!btn) return;
    const confirming = confirmKey === 'clear';
    btn.textContent = confirming ? '다시 눌러 사진 지우기 확정' : '완료·취소 사진 지우기';
    btn.classList.toggle('danger-confirm', confirming);
  }

  function render(s) {
    try { onStateChange(s); } catch {}
    if (alertDot) alertDot.hidden = !s.needsAttention;
    $('kodak-auto').checked = s.auto;
    const enhanceSel = $('kodak-enhance');
    if (enhanceSel) enhanceSel.value = s.enhance || 'subtle';
    $('kodak-connect').disabled = !s.supported || !s.ready || s.connecting || s.working || s.connected;
    $('kodak-disconnect').disabled = !s.connected || s.working || s.connecting;
    $('kodak-resume').disabled = !s.connected || s.working || s.connecting;
    const resumeAttention = Boolean(
      s.connected && s.paused && !s.working && !s.connecting &&
      !s.rows.some(r => r.state === 'uncertain') &&
      s.rows.some(r => r.state === 'pending' && (s.auto || r.manual))
    );
    $('kodak-resume').dataset.attention = String(resumeAttention);
    $('kodak-status').textContent = !s.supported
      ? 'Bluefy에서 열어 주세요.'
      : s.connecting
        ? '연결 중'
        : s.connected
          ? 'PD460 연결됨' + (s.paused ? ' · 일시 정지' : '')
          : '프린터 연결 안 됨';
    $('kodak-notice').textContent = s.notice || '자동 인쇄는 기본 꺼짐입니다.';
    $('kodak-progress').hidden = !s.working || !s.active;
    $('kodak-progress').value = s.progress;
    $('kodak-count').textContent =
      '대기 ' + s.rows.filter(r => r.state === 'pending').length + '건 · 완료 ' +
      s.rows.filter(r => r.state === 'done').length + '장 · 확인 필요 ' +
      s.rows.filter(r => ['failed', 'uncertain'].includes(r.state)).length + '건';
    updateClearButton();

    if (panel.hidden || !panel.closest('dialog')?.open) {
      confirmKey = null;
      lastRows = null;
      lastConfirmKey = null;
      updateClearButton();
      revokePreviewUrls();
      $('kodak-jobs').replaceChildren();
      return;
    }
    if (lastRows === s.rows && lastConnected === s.connected && lastActive === s.active && lastConfirmKey === confirmKey) return;
    lastRows = s.rows;
    lastConnected = s.connected;
    lastActive = s.active;
    lastConfirmKey = confirmKey;

    revokePreviewUrls();
    const list = $('kodak-jobs');
    list.replaceChildren();
    const visibleRows = [...s.rows].reverse().filter(r => r.jpeg || !['done', 'cancelled'].includes(r.state));
    const hiddenClearedCount = s.rows.length - visibleRows.length;

    for (const r of visibleRows) {
      const row = el('div', '', 'kodak-job'), meta = el('div', '', 'kodak-meta');
      const previewBlob = r.thumb || r.jpeg;
      if (previewBlob) {
        const img = el('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        const url = URL.createObjectURL(previewBlob);
        urls.push(url);
        img.src = url;
        img.alt = '인쇄용 사진 미리보기';
        row.append(img);
      }
      const sheetTag = r.sheetTotal > 1 ? ` (${r.sheetIndex || 1}/${r.sheetTotal}매)` : '';
      meta.append(
        el('strong', (LABEL[r.state] || r.state) + sheetTag),
        el('span', new Date(r.createdAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) + ' · ' + r.id.slice(0, 8), 'small-note')
      );
      if (r.message) meta.append(el('span', r.message, 'small-note'));
      row.append(meta);

      const actions = el('div', '', 'kodak-actions');
      const addConfirmableAction = ({ kind, label, confirmLabel, confirmCls, disabled = false }) => {
        const key = r.id + ':' + kind;
        if (confirmKey === key) {
          const okBtn = button(confirmLabel, () => {
            confirmKey = null;
            return api.action(r.id, kind);
          }, confirmCls);
          okBtn.disabled = disabled;
          const backBtn = button('닫기', () => {
            confirmKey = null;
            render(api.snapshot());
          });
          actions.append(okBtn, backBtn);
        } else {
          const b = button(label, () => {
            confirmKey = key;
            render(api.snapshot());
          });
          b.disabled = disabled;
          actions.append(b);
        }
      };

      if (r.jpeg && ['done', 'failed', 'uncertain', 'cancelled'].includes(r.state)) {
        addConfirmableAction({
          kind: 'retry',
          label: '재인쇄',
          confirmLabel: '재인쇄 확정 (중복 주의)',
          confirmCls: 'danger-confirm',
          disabled: !s.connected || r.id === s.active
        });
      }
      if (r.state === 'uncertain') {
        addConfirmableAction({
          kind: 'done',
          label: '출력 확인 완료',
          confirmLabel: '실물 출력 확인 완료',
          confirmCls: 'primary-confirm',
          disabled: r.id === s.active
        });
      }
      if (['pending', 'failed', 'uncertain'].includes(r.state)) {
        addConfirmableAction({
          kind: 'cancel',
          label: '취소',
          confirmLabel: '인쇄 취소 확정',
          confirmCls: 'danger-confirm',
          disabled: r.id === s.active
        });
      }
      row.append(actions);
      list.append(row);
    }

    if (!visibleRows.length) {
      const emptyMsg = hiddenClearedCount > 0
        ? '표시할 인쇄 작업이 없어요. (정리된 완료·취소 ' + hiddenClearedCount + '건은 중복 방지를 위해 24시간 유지돼요.)'
        : '아직 인쇄 작업이 없어요.';
      list.append(el('p', emptyMsg, 'small-note'));
    }
  }

  const api = createKodakPrinter({ onChange: render, onError });
  const onBeforeUnload = event => {
    if (api.snapshot().working) {
      event.preventDefault();
      event.returnValue = '';
    }
  };
  const onPageHide = () => {
    disposeAll();
  };
  function disposeAll() {
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('pagehide', onPageHide);
    revokePreviewUrls();
    api.dispose();
  }
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('pagehide', onPageHide);

  $('kodak-auto').addEventListener('change', e => api.setAuto(e.target.checked));
  $('kodak-enhance')?.addEventListener('change', e => api.setEnhance(e.target.value));
  $('kodak-connect').addEventListener('click', () => { confirmKey = null; void api.connect(); });
  $('kodak-disconnect').addEventListener('click', () => { confirmKey = null; api.disconnect(); });
  $('kodak-resume').addEventListener('click', () => { confirmKey = null; void api.resume(); });
  $('kodak-clear').addEventListener('click', () => {
    if (confirmKey === 'clear') {
      confirmKey = null;
      updateClearButton();
      void api.clearFinished().catch(onError);
    } else {
      confirmKey = 'clear';
      render(api.snapshot());
    }
  });
  panel.closest('dialog')?.addEventListener('close', () => {
    confirmKey = null;
    render(api.snapshot());
  });
  render(api.snapshot());
  return { ...api, dispose: disposeAll, render: () => render(api.snapshot()) };
}
