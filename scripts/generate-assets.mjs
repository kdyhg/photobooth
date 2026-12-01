import { mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { geometry } from '../public/js/compositor.js';

const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function chunk(type, bytes) {
  const name = Buffer.from(type); const data = Buffer.concat([name, bytes]);
  let crc = 0xffffffff; for (const b of data) crc = table[(crc ^ b) & 255] ^ (crc >>> 8);
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, data, checksum]);
}
export function png(width, height, pixel) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const rgba = pixel(x, y); const offset = y * (width * 4 + 1) + 1 + x * 4;
    raw[offset] = rgba[0]; raw[offset + 1] = rgba[1]; raw[offset + 2] = rgba[2]; raw[offset + 3] = rgba[3] ?? 255;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
await mkdir('public/icons', { recursive: true });
await mkdir('public/templates', { recursive: true });
for (const [filename, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['maskable-512.png', 512], ['apple-touch-icon.png', 180]]) {
  const image = png(size, size, (x, y) => {
    const nx = x / size, ny = y / size;
    const square = (left, top) => nx >= left && nx < left + .18 && ny >= top && ny < top + .22;
    return square(.29, .25) || square(.53, .25) || square(.29, .53) || square(.53, .53) ? [244, 243, 236] : [23, 23, 23];
  });
  await writeFile(`public/icons/${filename}`, image);
}
await writeFile('public/icons/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#171717"/><g fill="#f4f3ec"><path d="M27 23h20v24H27zM53 23h20v24H53zM27 53h20v24H27zM53 53h20v24H53z"/></g></svg>');
for (const layout of ['strip', 'grid', 'zigzag', 'poster', 'postcard']) {
  const g = geometry(layout);
  let slots = '';
  for (let i = 0; i < 4; i++) {
    const {x,y} = g.slots[i];
    slots += `<rect x="${x}" y="${y}" width="${g.photoWidth}" height="${g.photoHeight}" fill="#ddd" stroke="#777" stroke-dasharray="10 8"/><text x="${x + g.photoWidth / 2}" y="${y + g.photoHeight / 2}" text-anchor="middle" font-size="32">PHOTO ${i + 1} · TRANSPARENT</text>`;
  }
  const guide = `<svg xmlns="http://www.w3.org/2000/svg" width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}"><rect width="100%" height="100%" fill="#f7f6f1"/>${slots}<rect x="${g.margin}" y="${g.footerTop+4}" width="${g.width - g.margin * 2}" height="${g.height-g.footerTop-g.margin-4}" fill="#e1e9d4" stroke="#777" stroke-dasharray="10 8"/><g text-anchor="middle" font-family="sans-serif" fill="#333"><text x="${g.width/2}" y="${g.footer.logoY}" font-size="22">SCHOOL LOGO</text><text x="${g.width/2}" y="${g.footer.messageY}" font-size="26">CUSTOM MESSAGE</text><text x="${g.width/2}" y="${g.footer.schoolY}" font-size="18">SCHOOL / EVENT</text><text x="${g.footer.dateX}" y="${g.footer.dateY}" text-anchor="end" font-size="16">YYYY.MM.DD</text></g></svg>`;
  await writeFile(`public/templates/${layout}-frame.svg`, guide);
  // An actual transparent overlay, distinct from the annotated design guide.
  await writeFile(`public/templates/${layout}-overlay.png`, png(g.width, g.height, (x, y) => {
    const edge = x < 10 || x >= g.width - 10 || y < 10 || y >= g.height - 10;
    return edge ? [178, 193, 157, 255] : [0, 0, 0, 0];
  }));
}
console.log('Generated app icons, frame guides and transparent overlay examples.');
