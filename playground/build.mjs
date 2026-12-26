import { build } from 'esbuild';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';

const out = 'dist-pages/try';
cpSync('site/try', out, { recursive: true });
await build({
  entryPoints: ['playground/app.js', 'playground/worker.js'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  outdir: out,
  // The SDK yields between dispatches and checks the UTF-8 length of optional inputs.
  inject: ['playground/browser.js'],
});
const notices = [
  'LICENSE',
  'playground/node_modules/@fontsource-variable/inter/LICENSE',
  'node_modules/qrcode/license',
  'node_modules/dijkstrajs/LICENSE.md',
  ...[
    'peerjs/LICENSE',
    'eventemitter3/LICENSE',
    'webrtc-adapter/LICENSE.md',
    'sdp/LICENSE',
    'peerjs-js-binarypack/LICENSE',
    '@msgpack/msgpack/LICENSE',
  ].map((path) => 'playground/node_modules/' + path),
];
writeFileSync(
  out + '/licenses.txt',
  notices.map((path) => path + '\n' + readFileSync(path, 'utf8')).join('\n\n'),
);
const fonts = 'playground/node_modules/@fontsource-variable/inter/';
cpSync(fonts + 'files/inter-latin-wght-normal.woff2', out + '/inter.woff2');
await import('./previews.mjs');
