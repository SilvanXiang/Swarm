import { paint } from './cpu.js';
import { scenes } from './scene.js';
import { PNG } from 'pngjs';
import { writeFileSync } from 'node:fs';
for (const scene of Object.keys(scenes)) {
  const image = new PNG({ width: 640, height: 360 });
  paint(
    new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.length),
    0,
    0,
    640,
    360,
    3,
    scene,
    0,
  );
  writeFileSync('dist-pages/try/' + scene + '.png', PNG.sync.write(image));
}
