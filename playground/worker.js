import { HEADER, MAGIC } from '../runtime/wire.ts';
import { width, height, tw, th, bytes, position } from './scene.js';

const palette = [[9,15,30], [16,46,69], [19,108,122], [92,183,170], [248,234,188],
                 [255,177,94], [223,76,27], [103,35,40], [9,15,30]];
function pixel(x, y, limit) {
  const a = -0.743643887037151 + (x - width/2) * 0.008 / width;
  const b = 0.13182590420533 + (y - height/2) * 0.008 / width;
  let u = 0, v = 0, uu = 0, vv = 0;
  for (let i=0; i<limit; i++) {
    v = 2*u*v + b;
    u = uu - vv + a;
    uu = u*u;
    vv = v*v;
    if (uu+vv > 256) {
      const t = (i + 2 - Math.log2(Math.log(uu+vv)/2)) * 0.115;
      const j = Math.floor(t), l = palette[j % 8], h = palette[j % 8 + 1], f = t-j;
      return [l[0]+(h[0]-l[0])*f, l[1]+(h[1]-l[1])*f, l[2]+(h[2]-l[2])*f];
    }
  }
  return palette[0];
}

function paint(out, x0, y0, w, h, step, samples, limit) {
  let p=0;
  const n = samples*samples;
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    let r=0,g=0,b=0;
    for (let j=0; j<samples; j++) for (let i=0; i<samples; i++) {
      const color = pixel(x0+(x+(i+.5)/samples)*step, y0+(y+(j+.5)/samples)*step, limit);
      r+=color[0]; g+=color[1]; b+=color[2];
    }
    out[p++]=r/n; out[p++]=g/n; out[p++]=b/n; out[p++]=255;
  }
}
onmessage = ({data}) => {
  if (data === 'preview') {
    const out = new Uint8ClampedArray(width*height/9);
    paint(out, 0, 0, width/6, height/6, 6, 1, 300);
    postMessage(out, [out.buffer]);
    return;
  }
  const {run, task, lease, count=1} = data;
  const begin = performance.now();
  const buffer = new ArrayBuffer(HEADER + bytes*count);
  for (let i=0; i<count; i++) {
    paint(new Uint8ClampedArray(buffer, HEADER+i*bytes, bytes), ...position(task+i), tw, th, 1, 3, 1500);
  }
  const view = new DataView(buffer);
  [MAGIC,run,task,lease,Math.floor((performance.now()-begin)*1000)]
    .forEach((n,i) => view.setUint32(i*4,n,true));
  postMessage(buffer,[buffer]);
};
