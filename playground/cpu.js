import { width, height, scenes, jitter } from './scene.js';
import { trace } from './studio.js';
const palette = [
  [5, 12, 28],
  [11, 43, 73],
  [18, 107, 133],
  [82, 192, 185],
  [255, 237, 178],
  [255, 147, 70],
  [228, 61, 13],
  [89, 20, 37],
  [5, 12, 28],
];
function fractal(x, y) {
  const a = -0.743643887037151 + ((x - width / 2) * 0.008) / width;
  const b = 0.13182590420533 + ((y - height / 2) * 0.008) / width;
  let u = 0,
    v = 0,
    uu = 0,
    vv = 0;
  for (let i = 0; i < 1500; i++) {
    v = 2 * u * v + b;
    u = uu - vv + a;
    uu = u * u;
    vv = v * v;
    if (uu + vv > 256) {
      const t = (i + 2 - Math.log2(Math.log(uu + vv) / 2)) * 0.115;
      const j = Math.floor(t),
        l = palette[j % 8],
        h = palette[(j % 8) + 1],
        f = t - j;
      return [l[0] + (h[0] - l[0]) * f, l[1] + (h[1] - l[1]) * f, l[2] + (h[2] - l[2]) * f];
    }
  }
  return palette[0];
}

export function paint(out, x0, y0, w, h, step, scene, level, pass = 0) {
  const [dx, dy] = jitter(pass);
  const n = scenes[scene].levels[level],
    side = Math.sqrt(n);
  const sample = scene === 'studio' ? trace : fractal;
  let p = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let j = 0; j < side; j++)
        for (let i = 0; i < side; i++) {
          const color = sample(
            x0 + (x + (i + dx) / side) * step,
            y0 + (y + (j + dy) / side) * step,
            pass * n + i + j * side,
          );
          r += color[0];
          g += color[1];
          b += color[2];
        }
      out[p++] = r / n;
      out[p++] = g / n;
      out[p++] = b / n;
      out[p++] = 255;
    }
}
