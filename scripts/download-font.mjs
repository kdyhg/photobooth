import { mkdir, writeFile } from 'node:fs/promises';
const source = 'https://fonts.googleapis.com/css2?family=Noto+Serif+KR:wght@400..600&display=swap';
const agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const response = await fetch(source,{headers:{'User-Agent':agent}});
if (!response.ok) throw new Error('Font stylesheet download failed');
const upstream = await response.text();
const supported = [[0,0x24f],[0x1100,0x11ff],[0x2000,0x206f],[0x3130,0x318f],[0xa960,0xa97f],[0xac00,0xd7ff]];
function relevant(block) {
  const ranges = block.match(/unicode-range:\s*([^;]+);/)?.[1];
  if (!ranges) return true;
  return ranges.split(',').some(range => {
    const [from,to = from] = range.trim().replace(/^U\+/,'').split('-').map(value => parseInt(value,16));
    return supported.some(([min,max]) => from <= max && to >= min);
  });
}
const blocks = [...upstream.matchAll(/@font-face\s*\{[^}]+\}/g)].map(match => match[0]).filter(relevant);
const urls = [...new Set(blocks.flatMap(block => [...block.matchAll(/url\((https:[^)]+)\)/g)].map(match => match[1])))];
await mkdir('public/fonts',{recursive:true});
const paths = urls.map((_,i) => `/fonts/noto-serif-kr-${i}.woff2`);
let cursor = 0, bytes = 0;
await Promise.all(Array.from({length:6},async () => {
  while (cursor < urls.length) {
    const i = cursor++, download = await fetch(urls[i]);
    if (!download.ok) throw new Error(`Font subset ${i} download failed`);
    const file = Buffer.from(await download.arrayBuffer()); bytes += file.length;
    await writeFile(`public${paths[i]}`,file);
  }
}));
let css = blocks.join('\n\n'); urls.forEach((url,i) => { css = css.split(url).join(paths[i]); });
await writeFile('public/fonts/noto-serif-kr.css',`/* Noto Serif KR, SIL OFL 1.1. Local Korean, Latin and punctuation subsets. */\n${css}\n`);
await writeFile('public/fonts/manifest.json',JSON.stringify(paths));
const license = await fetch('https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifkr/OFL.txt');
if (!license.ok) throw new Error('Font license download failed');
await writeFile('public/fonts/OFL.txt',await license.text());
console.log(`Bundled ${urls.length} local font subsets (${Math.round(bytes/1024)} KiB) and OFL license.`);
