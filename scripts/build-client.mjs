import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

await build({ entryPoints: ['scripts/blob-upload-entry.js'], outfile: 'public/js/blob-upload.js', bundle: true, format: 'esm', platform: 'browser', minify: true, legalComments: 'eof', target: ['safari16', 'chrome110'] });
await build({ entryPoints: ['scripts/three-entry.js'], outfile: 'public/js/vendor/three.js', bundle: true, format: 'esm', platform: 'browser', minify: true, legalComments: 'eof', target: ['safari16', 'chrome110'] });

// Copy pinned @mediapipe/tasks-vision Classic Worker runtime + SIMD WASM + license notices.
const mpSrc = path.resolve('node_modules/@mediapipe/tasks-vision');
const mpDest = path.resolve('public/vendor/mediapipe');
await mkdir(path.join(mpDest, 'wasm'), { recursive: true });
await mkdir(path.join(mpDest, 'models'), { recursive: true });

const bundleJs = (await readFile(path.join(mpSrc, 'vision_bundle.js'), 'utf8')).replace(/\r?\n\/\/# sourceMappingURL=.*$/m, '\n');
await writeFile(path.join(mpDest, 'vision_bundle.js'), bundleJs, 'utf8');
await copyFile(path.join(mpSrc, 'wasm/vision_wasm_internal.js'), path.join(mpDest, 'wasm/vision_wasm_internal.js'));
await copyFile(path.join(mpSrc, 'wasm/vision_wasm_internal.wasm'), path.join(mpDest, 'wasm/vision_wasm_internal.wasm'));
await copyFile(path.join(mpSrc, 'LICENSE'), path.join(mpDest, 'LICENSE'));
await copyFile(path.join(mpSrc, 'NOTICE'), path.join(mpDest, 'NOTICE'));
