export const DEFAULT_MESSAGE = '';
export const THEMES = [
  { id: 'white', name: '클래식 화이트', bg: '#f7f6f1', ink: '#252522', photo: '#d8d8d2', accent: '#7a7f71' },
  { id: 'black', name: '클래식 블랙', bg: '#050505', ink: '#f9f8f2', photo: '#484946', accent: '#bfc6b0' },
  { id: 'sage', name: '그린 데이', bg: '#dce3cf', ink: '#334232', photo: '#b7c3ad', accent: '#4c6142' },
  { id: 'rose', name: '핑크 메모리', bg: '#f0dce0', ink: '#6b3e4a', photo: '#d9bfc6', accent: '#aa667d' }
];
export function geometry(layout) {
  const width = layout === 'strip' ? 600 : 1200;
  const height = 1800;
  const margin = layout === 'strip' ? 32 : 52;
  const gap = layout === 'strip' ? 18 : 26;
  const footerTop = 1480;
  const columns = layout === 'strip' ? 1 : 2;
  const rows = 4 / columns;
  const photoWidth = (width - margin * 2 - gap * (columns - 1)) / columns;
  const photoHeight = (footerTop - margin - gap * (rows - 1)) / rows;
  return { width, height, footerTop, margin, gap, photoWidth, photoHeight, ratio: photoWidth / photoHeight, columns, rows };
}
const imageCache = new Map();
export function loadImage(src) {
  if (imageCache.has(src)) {
    const image = imageCache.get(src); imageCache.delete(src); imageCache.set(src,image); return image;
  }
  const pending = new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('이미지를 읽지 못했어요. PNG·JPG·WebP 파일인지 확인해 주세요.'));
    image.src = src;
  });
  imageCache.set(src,pending);
  if (imageCache.size > 20) imageCache.delete(imageCache.keys().next().value);
  pending.catch(() => { if (imageCache.get(src) === pending) imageCache.delete(src); });
  return pending;
}
function cover(ctx, image, x, y, width, height) {
  const iw = image.videoWidth || image.naturalWidth || image.width;
  const ih = image.videoHeight || image.naturalHeight || image.height;
  const scale = Math.max(width / iw, height / ih);
  ctx.drawImage(image, (iw - width / scale) / 2, (ih - height / scale) / 2, width / scale, height / scale, x, y, width, height);
}
function fitText(ctx, text, maxWidth, maxSize, minSize) {
  let size = maxSize;
  do { ctx.font = `500 ${size}px "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`; if (ctx.measureText(text).width <= maxWidth) break; size -= 1; } while (size > minSize);
  return size;
}
export function formatCaptureDate(value = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  return ['year','month','day'].map(type => parts.find(part => part.type === type).value).join('.');
}
export function drawCaptureDate(ctx, { layout, capturedAt = Date.now() }, scale = 1) {
  const g = geometry(layout), size = layout === 'strip' ? 18 : 22;
  const x = g.width - g.margin, y = g.height - g.margin, text = formatCaptureDate(capturedAt);
  ctx.save();
  ctx.font = `400 ${size}px 'JetBrains Mono', 'SF Mono', Menlo, 'Courier New', monospace`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  // Sample the actual footer, including an uploaded custom frame.
  const textWidth = ctx.measureText(text).width, centerX = x - textWidth/2, centerY = y-size/2;
  const luminance = [[0,0],[-textWidth*.3,0],[textWidth*.3,0],[0,-size*.3],[0,size*.3]].reduce((sum,[dx,dy]) => {
    const sx = Math.max(0,Math.min(ctx.canvas.width-1,Math.floor((centerX+dx)*scale)));
    const sy = Math.max(0,Math.min(ctx.canvas.height-1,Math.floor((centerY+dy)*scale)));
    const pixel = ctx.getImageData(sx,sy,1,1).data;
    return sum + pixel[0]*.2126 + pixel[1]*.7152 + pixel[2]*.0722;
  },0)/5;
  ctx.fillStyle = luminance < 128 ? '#ffffff' : '#000000';
  ctx.globalAlpha = .65; ctx.fillText(text, x, y); ctx.restore();
}
export async function compose({ layout, themeId, customFrame, message = '', school = '', logo, shots = [], capturedAt = Date.now(), includeDate = true }, canvas) {
  const g = geometry(layout);
  const theme = THEMES.find(item => item.id === themeId) || THEMES[0];
  canvas.width = g.width; canvas.height = g.height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = theme.bg; ctx.fillRect(0, 0, g.width, g.height);
  for (let i = 0; i < 4; i++) {
    const x = g.margin + (i % g.columns) * (g.photoWidth + g.gap);
    const y = g.margin + Math.floor(i / g.columns) * (g.photoHeight + g.gap);
    if (shots[i]) cover(ctx, shots[i], x, y, g.photoWidth, g.photoHeight);
    else {
      ctx.fillStyle = theme.photo; ctx.fillRect(x, y, g.photoWidth, g.photoHeight);
      ctx.fillStyle = theme.accent; ctx.font = `400 ${layout === 'strip' ? 68 : 92}px Georgia, serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(`0${i + 1}`, x + g.photoWidth / 2, y + g.photoHeight / 2);
    }
  }
  ctx.fillStyle = theme.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const center = g.width / 2;
  if (logo) {
    const image = await loadImage(logo);
    const maxWidth = g.width * .22, maxHeight = 62;
    const scale = Math.min(maxWidth / image.naturalWidth, maxHeight / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    ctx.drawImage(image, center - w / 2, 1562 - h / 2, w, h);
  }
  const text = message.trim();
  if (text) {
    fitText(ctx, text, g.width - g.margin * 2 - 16, layout === 'strip' ? 34 : 44, 18);
    ctx.fillText(text, center, 1628, g.width - g.margin * 2);
  }
  if (school.trim()) {
    ctx.save(); ctx.globalAlpha = .68;
    fitText(ctx, school.trim(), g.width - g.margin * 2 - 16, layout === 'strip' ? 21 : 27, 14);
    ctx.fillText(school.trim(), center, text ? 1684 : 1640, g.width - g.margin * 2);
    ctx.restore();
  }
  if (customFrame) {
    const overlay = await loadImage(customFrame.data);
    ctx.drawImage(overlay, 0, 0, g.width, g.height);
  }
  if (includeDate) drawCaptureDate(ctx, { layout, capturedAt });
  return canvas;
}
export function toBlob(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('사진 파일을 만들지 못했어요. 다시 시도해 주세요.')), 'image/png'));
}
export function characterCount(value) { return Array.from(value).length; }
export function truncate(value, count) { return Array.from(value).slice(0, count).join(''); }
