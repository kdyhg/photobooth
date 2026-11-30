import { build } from 'esbuild';
await build({ entryPoints: ['scripts/blob-upload-entry.js'], outfile: 'public/js/blob-upload.js', bundle: true, format: 'esm', platform: 'browser', minify: true, legalComments: 'eof', target: ['safari16', 'chrome110'] });
await build({ entryPoints: ['scripts/three-entry.js'], outfile: 'public/js/vendor/three.js', bundle: true, format: 'esm', platform: 'browser', minify: true, legalComments: 'eof', target: ['safari16', 'chrome110'] });
