export const DEFAULT_MESSAGE = '';
export const THEMES = [
  { id: 'white', name: '클래식 화이트', bg: '#f7f6f1', ink: '#252522', photo: '#d8d8d2', accent: '#7a7f71' },
  { id: 'black', name: '클래식 블랙', bg: '#050505', ink: '#f9f8f2', photo: '#484946', accent: '#bfc6b0' },
  { id: 'sage', name: '그린 데이', bg: '#dce3cf', ink: '#334232', photo: '#b7c3ad', accent: '#4c6142' },
  { id: 'rose', name: '핑크 메모리', bg: '#f0dce0', ink: '#6b3e4a', photo: '#d9bfc6', accent: '#aa667d' },
  { id: 'sky', name: '스카이 블루', bg: '#dbe8f4', ink: '#293f55', photo: '#b7cddd', accent: '#587a98' },
  { id: 'cream', name: '크림 버터', bg: '#f6eedb', ink: '#53472e', photo: '#ddd1b2', accent: '#88734d' }
];
export const BUILTIN_OVERLAYS = [{id:'none',name:'없음 · 심플'},{id:'comic',name:'코믹 컷'},{id:'film',name:'아날로그 필름'},{id:'doodle',name:'손그림 낙서'},{id:'festive',name:'스노우 파티'}];
export const LAYOUTS = [{id:'strip',name:'세로 네컷',aspect:'1:3'},{id:'grid',name:'모아 네컷',aspect:'2:3'},{id:'zigzag',name:'지그재그 네컷',aspect:'2:3'},{id:'poster',name:'포스터 네컷',aspect:'2:3'},{id:'postcard',name:'가로 엽서형',aspect:'3:2'}];
export const CAPTION_FONTS = { gothic:'"Apple SD Gothic Neo", "Malgun Gothic", sans-serif', serif:'"Noto Serif KR", "AppleMyungjo", Georgia, serif', mono:'"JetBrains Mono", "SF Mono", Menlo, monospace' };

export function geometry(layout) {
  const definitions = {
    strip: {
      width: 600, height: 1800, margin: 32, gap: 18, footerTop: 1480,
      photoWidth: 536, photoHeight: 348,
      slots: [[32, 32], [32, 398], [32, 764], [32, 1130]],
      footer: {
        logoY: 1516, logoH: 38, messageY: 1564, schoolY: 1606, emptySchoolY: 1572,
        dateX: 568, dateY: 1768,
        qr: { x: 32, y: 1632, size: 136 }
      }
    },
    grid: {
      width: 1200, height: 1800, margin: 52, gap: 26, footerTop: 1480,
      photoWidth: 535, photoHeight: 701,
      slots: [[52, 52], [613, 52], [52, 779], [613, 779]],
      footer: {
        logoY: 1520, logoH: 44, messageY: 1574, schoolY: 1618, emptySchoolY: 1582,
        dateX: 1148, dateY: 1768,
        qr: { x: 52, y: 1634, size: 134 }
      }
    },
    zigzag: {
      width: 1200, height: 1800, margin: 52, gap: 28, footerTop: 1520,
      photoWidth: 534, photoHeight: 640,
      slots: [[52, 72], [614, 212], [52, 740], [614, 880]],
      footer: {
        logoY: 1546, logoH: 36, messageY: 1590, schoolY: 1628, emptySchoolY: 1596,
        dateX: 1148, dateY: 1768,
        qr: { x: 52, y: 1642, size: 126 }
      }
    },
    poster: {
      width: 1200, height: 1800, margin: 52, gap: 26, headerHeight: 130, footerTop: 1520,
      photoWidth: 535, photoHeight: 682,
      slots: [[52, 130], [613, 130], [52, 838], [613, 838]],
      footer: {
        logoY: 1546, logoH: 36, messageY: 1590, schoolY: 1628, emptySchoolY: 1596,
        dateX: 1148, dateY: 1768,
        qr: { x: 52, y: 1642, size: 126 }
      }
    },
    postcard: {
      width: 1800, height: 1200, margin: 64, marginX: 64, marginTop: 44, gap: 24, footerTop: 1000,
      photoWidth: 824, photoHeight: 466,
      slots: [[64, 44], [912, 44], [64, 534], [912, 534]],
      footer: {
        logoY: 1042, logoH: 40, messageY: 1094, schoolY: 1138, emptySchoolY: 1096,
        dateX: 1736, dateY: 1168,
        qr: { x: 64, y: 1036, size: 132 }
      }
    }
  };
  const g = definitions[layout] || definitions.strip;
  return { ...g, slots: g.slots.map(([x, y]) => ({ x, y })), ratio: g.photoWidth / g.photoHeight };
}

const imageCache = new Map();
export function loadImage(src) {
  if (imageCache.has(src)) {
    const image = imageCache.get(src); imageCache.delete(src); imageCache.set(src, image); return image;
  }
  const pending = new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('이미지를 읽지 못했어요. PNG·JPG·WebP 파일인지 확인해 주세요.'));
    image.src = src;
  });
  imageCache.set(src, pending);
  if (imageCache.size > 20) imageCache.delete(imageCache.keys().next().value);
  pending.catch(() => { if (imageCache.get(src) === pending) imageCache.delete(src); });
  return pending;
}
export function printOutputWidth(layout) {
  const g = geometry(layout);
  return g.width * 2;
}
export function cover(ctx, image, x, y, width, height) {
  const iw = image.videoWidth || image.naturalWidth || image.width;
  const ih = image.videoHeight || image.naturalHeight || image.height;
  const scale = Math.max(width / iw, height / ih);
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, (iw - width / scale) / 2, (ih - height / scale) / 2, width / scale, height / scale, x, y, width, height);
}
function fitText(ctx, text, maxWidth, maxSize, minSize, font = 'gothic') {
  let size = maxSize;
  do { ctx.font = `500 ${size}px ${CAPTION_FONTS[font] || CAPTION_FONTS.gothic}`; if (ctx.measureText(text).width <= maxWidth) break; size -= 1; } while (size > minSize);
  return size;
}
export function formatCaptureDate(value = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('.');
}
// Capture date is always fixed at bottom-right so it stays consistent across prints and saved files.
export function drawCaptureDate(ctx, { layout, capturedAt = Date.now(), includeDate = true }, scale = 1, { sampleCtx = ctx, fillStyle = null } = {}) {
  if (!includeDate) return;
  const g = geometry(layout), size = layout === 'strip' ? 18 : 22;
  const x = g.footer.dateX, y = g.footer.dateY, text = formatCaptureDate(capturedAt);
  ctx.save();
  ctx.font = `400 ${size}px 'JetBrains Mono', 'SF Mono', Menlo, 'Courier New', monospace`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  if (fillStyle) {
    ctx.fillStyle = fillStyle;
  } else {
    // Sample the actual footer, including an uploaded custom frame.
    const textWidth = ctx.measureText(text).width, centerX = x - textWidth / 2, centerY = y - size / 2;
    const luminance = [[0, 0], [-textWidth * .3, 0], [textWidth * .3, 0], [0, -size * .3], [0, size * .3]].reduce((sum, [dx, dy]) => {
      const sx = Math.max(0, Math.min(sampleCtx.canvas.width - 1, Math.floor((centerX + dx) * scale)));
      const sy = Math.max(0, Math.min(sampleCtx.canvas.height - 1, Math.floor((centerY + dy) * scale)));
      const pixel = sampleCtx.getImageData(sx, sy, 1, 1).data;
      return sum + pixel[0] * .2126 + pixel[1] * .7152 + pixel[2] * .0722;
    }, 0) / 5;
    ctx.fillStyle = luminance < 128 ? '#ffffff' : '#000000';
  }
  ctx.globalAlpha = .65; ctx.fillText(text, x, y); ctx.restore();
}

// Embed scannable pickup QR in the bottom-left footer of final photos (saved PNG & printed JPEG).
export async function drawPhotoQr(ctx, { layout, qrDataUrl = '' }) {
  if (!qrDataUrl || typeof qrDataUrl !== 'string') return;
  const g = geometry(layout);
  const qr = g.footer?.qr;
  if (!qr) return;
  try {
    const img = await loadImage(qrDataUrl);
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(qr.x, qr.y, qr.size, qr.size);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, qr.x, qr.y, qr.size, qr.size);
    ctx.restore();
  } catch {
    /* Never fail photo composition if QR image decode fails. */
  }
}

const themeFor = config => THEMES.find(item => item.id === config.themeId) || THEMES[0];
export function drawBackground(ctx, config, shots = config.shots || []) {
  const g = geometry(config.layout), theme = themeFor(config);
  ctx.fillStyle = theme.bg; ctx.fillRect(0, 0, g.width, g.height);
  g.slots.forEach(({ x, y }, i) => {
    if (shots[i]) cover(ctx, shots[i], x, y, g.photoWidth, g.photoHeight);
    else {
      ctx.fillStyle = theme.photo; ctx.fillRect(x, y, g.photoWidth, g.photoHeight);
      ctx.fillStyle = theme.accent; ctx.font = `400 ${config.layout === 'strip' ? 68 : 92}px Georgia, serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(`0${i + 1}`, x + g.photoWidth / 2, y + g.photoHeight / 2);
    }
  });
}
// All decorations are local vectors; these same layers are used by the video encoder.
export async function drawOverlay(ctx, config) {
  const g = geometry(config.layout), theme = themeFor(config), id = config.overlayId || 'none';
  ctx.save(); ctx.strokeStyle = theme.ink; ctx.fillStyle = theme.ink; ctx.lineWidth = 3; ctx.lineCap = 'round';
  const line = (x, y, x2, y2) => { ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x2, y2); ctx.stroke(); };
  if (id === 'comic') {
    ctx.strokeStyle = '#151515'; ctx.fillStyle = '#151515';
    // Clip the dramatic rays to the outer margins, keeping portraits readable.
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, g.width, g.footerTop);
    g.slots.forEach(({ x, y }) => ctx.rect(x, y, g.photoWidth, g.photoHeight)); ctx.clip('evenodd');
    for (let i = 0; i < 60; i++) { const a = i * Math.PI / 30; line(g.width / 2 + Math.cos(a) * g.width * .38, g.height / 2 + Math.sin(a) * g.height * .38, g.width / 2 + Math.cos(a) * g.width * 1.5, g.height / 2 + Math.sin(a) * g.height * 1.5); } ctx.restore();
    g.slots.forEach(({ x, y }) => { ctx.lineWidth = 6; ctx.strokeRect(x, y, g.photoWidth, g.photoHeight); });
    const bubbleX = g.width * (config.layout === 'postcard' ? .82 : .76), bubbleW = g.width * (config.layout === 'postcard' ? .14 : .18);
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#151515'; ctx.lineWidth = 3; ctx.beginPath(); ctx.ellipse(bubbleX, g.footerTop + 27, bubbleW, 25, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#151515'; ctx.font = `700 ${g.width === 600 ? 16 : 23}px sans-serif`; ctx.textAlign = 'center'; ctx.fillText('이건 반칙이야!!', bubbleX, g.footerTop + 35);
    ctx.font = '900 24px sans-serif'; ctx.fillText('두', g.margin / 2, g.height * .35); ctx.fillText('둥', g.width - g.margin / 2, g.height * .63);
  } else if (id === 'film') {
    const horizontal = config.layout === 'postcard', length = horizontal ? g.width : g.height, edge = horizontal ? g.height : g.width;
    ctx.globalAlpha = .7;
    for (let p = 12; p < length - 12; p += 40) for (const q of [8, edge - 20]) ctx.fillRect(horizontal ? p : q, horizontal ? q : p, horizontal ? 24 : 12, horizontal ? 12 : 24);
    ctx.font = '16px monospace'; ctx.textAlign = 'left'; g.slots.forEach(({ x, y }, i) => ctx.fillText(`0${i + 1}A`, x + 5, y - 7));
    ctx.font = '13px monospace'; ctx.fillText('KODAK-STYLE 400', g.margin, g.footerTop + 22);
  } else if (id === 'doodle') {
    g.slots.forEach(({ x, y }, i) => {
      ctx.save(); ctx.translate(x + g.photoWidth - 7, y + 14); ctx.rotate(i * .35 - .5); ctx.lineWidth = 4;
      ctx.beginPath(); ctx.moveTo(0, 14); ctx.bezierCurveTo(-42, -10, -23, -37, 0, -16); ctx.bezierCurveTo(23, -37, 42, -10, 0, 14); ctx.stroke();
      ctx.beginPath(); ctx.arc(-g.photoWidth + 28, 35, 14, 0, Math.PI * 2); ctx.stroke(); ctx.beginPath(); ctx.arc(-g.photoWidth + 28, 35, 7, 0, Math.PI); ctx.stroke(); ctx.restore();
      ctx.beginPath(); ctx.moveTo(x + 12, y + g.photoHeight - 28); ctx.lineTo(x + 18, y + g.photoHeight - 10); ctx.lineTo(x + 36, y + g.photoHeight - 4); ctx.lineTo(x + 18, y + g.photoHeight + 2); ctx.lineTo(x + 12, y + g.photoHeight + 20); ctx.lineTo(x + 6, y + g.photoHeight + 2); ctx.lineTo(x - 12, y + g.photoHeight - 4); ctx.lineTo(x + 6, y + g.photoHeight - 10); ctx.closePath(); ctx.stroke();
    });
    ctx.font = 'italic 24px cursive'; ctx.fillText('LOVE', g.margin, g.footerTop + 34); ctx.textAlign = 'right'; ctx.fillText('XOXO', g.width - g.margin, g.footerTop + 34);
  } else if (id === 'festive') {
    // Fixed deterministic points prevent flicker in the encoded video.
    for (let i = 0; i < 64; i++) {
      const x = (i * 179 + 11) % g.width, y = (i * 283 + 9) % g.height;
      if (g.slots.some(s => x > s.x + 8 && x < s.x + g.photoWidth - 8 && y > s.y + 8 && y < s.y + g.photoHeight - 8)) continue;
      const r = i % 4 === 0 ? 10 : 3; ctx.globalAlpha = .35 + (i % 3) * .2;
      for (let a = 0; a < 3; a++) { const t = a * Math.PI / 3; line(x - Math.cos(t) * r, y - Math.sin(t) * r, x + Math.cos(t) * r, y + Math.sin(t) * r); }
    }
    ctx.globalAlpha = .8; ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(g.width * .48, 18); ctx.bezierCurveTo(g.width * .36, -5, g.width * .41, 50, g.width * .5, 24); ctx.bezierCurveTo(g.width * .59, -5, g.width * .64, 50, g.width * .5, 24); ctx.stroke();
  }
  ctx.restore();
  if (config.customFrame) { const src = config.customFrame.data || await (await import('./storage.js')).frameSource(config.customFrame.id); const image = await loadImage(src); ctx.drawImage(image, 0, 0, g.width, g.height); }
}
export async function drawFooter(ctx, { layout, themeId, message = '', school = '', logo, customFrame, captionFont = 'gothic' }) {
  if (customFrame?.showCaption === false) return;
  const g = geometry(layout), theme = themeFor({ themeId }); ctx.save();
  ctx.fillStyle = theme.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const center = g.width / 2;
  const textMaxW = layout === 'postcard' ? g.width - 420 : g.width - g.margin * 2 - 16;
  if (logo) {
    const image = await loadImage(logo);
    const maxWidth = g.width * .22, maxHeight = g.footer.logoH;
    const scale = Math.min(maxWidth / image.naturalWidth, maxHeight / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    ctx.drawImage(image, center - w / 2, g.footer.logoY - h / 2, w, h);
  }
  const text = message.trim();
  if (text) {
    fitText(ctx, text, textMaxW, layout === 'strip' ? 34 : 44, 18, captionFont);
    ctx.fillText(text, center, g.footer.messageY, textMaxW);
  }
  if (school.trim()) {
    ctx.save(); ctx.globalAlpha = .68;
    fitText(ctx, school.trim(), textMaxW, layout === 'strip' ? 21 : 27, 14, captionFont);
    ctx.fillText(school.trim(), center, text ? g.footer.schoolY : g.footer.emptySchoolY, textMaxW);
    ctx.restore();
  }
  ctx.restore();
}
export function drawCaptionGuide(ctx, { layout, themeId, customFrame, showCaptionGuide = false }) {
  if (!showCaptionGuide || customFrame?.showCaption === false) return;
  const g = geometry(layout), theme = themeFor({ themeId });
  const boxW = layout === 'postcard' ? g.width - 420 : g.width - g.margin * 2 - 8;
  const boxH = layout === 'strip' ? 50 : 62;
  const x = (g.width - boxW) / 2;
  const y = g.footer.messageY - boxH / 2;
  const r = 10;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + boxW - r, y);
  ctx.quadraticCurveTo(x + boxW, y, x + boxW, y + r);
  ctx.lineTo(x + boxW, y + boxH - r);
  ctx.quadraticCurveTo(x + boxW, y + boxH, x + boxW - r, y + boxH);
  ctx.lineTo(x + r, y + boxH);
  ctx.quadraticCurveTo(x, y + boxH, x, y + boxH - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
  ctx.fillStyle = theme.id === 'black' ? 'rgba(255,255,255,0.10)' : 'rgba(37,37,34,0.06)';
  ctx.fill();
  ctx.strokeStyle = theme.id === 'black' ? 'rgba(255,255,255,0.72)' : 'rgba(37,37,34,0.58)';
  ctx.lineWidth = 2.5;
  ctx.setLineDash([10, 7]);
  ctx.stroke();
  ctx.restore();
}
export async function compose(config, canvas, outputWidth) {
  const g = geometry(config.layout), scale = outputWidth ? outputWidth / g.width : 1;
  canvas.width = Math.round(g.width * scale); canvas.height = Math.round(g.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  ctx.scale(scale, scale); drawBackground(ctx, config);
  await drawOverlay(ctx, config); drawCaptionGuide(ctx, config); await drawFooter(ctx, config); drawCaptureDate(ctx, config, scale);
  await drawPhotoQr(ctx, config);
  return canvas;
}
export function toBlob(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('사진 파일을 만들지 못했어요. 다시 시도해 주세요.')), 'image/png'));
}
export function characterCount(value) { return Array.from(value).length; }
export function truncate(value, count) { return Array.from(value).slice(0, count).join(''); }
