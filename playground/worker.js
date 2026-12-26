import { HEADER, MAGIC, RESULT_GPU_FLAG } from '../runtime/wire.ts';
import { tw, th, bytes, position, scenes } from './scene.js';
import { paint } from './cpu.js';
import { initGpu } from './gpu.js';

let gpu,
  queue = Promise.resolve();
async function render({ run, task, lease, count, scene, level, cpuOnly, pass = 0 }) {
  let begin = performance.now();
  const buffer = new ArrayBuffer(HEADER + bytes * count);
  let usedGpu = false;
  if (scene === 'studio' && !cpuOnly) {
    try {
      if (gpu === undefined) {
        gpu = await initGpu();
        if (gpu) postMessage('setup:' + Math.round(performance.now() - begin));
        begin = performance.now();
      }
      if (gpu) {
        await gpu(new Uint8Array(buffer, HEADER), task, count, scenes.studio.levels[level], pass);
        usedGpu = true;
      }
    } catch (error) {
      console.warn('WebGPU unavailable. Retrying on CPU.', error);
      gpu = null;
    }
  }
  if (!usedGpu)
    for (let i = 0; i < count; i++) {
      paint(
        new Uint8ClampedArray(buffer, HEADER + i * bytes, bytes),
        ...position(task + i),
        tw,
        th,
        1,
        scene,
        level,
        pass,
      );
    }
  const view = new DataView(buffer);
  const elapsed = Math.floor((performance.now() - begin) * 1000);
  [MAGIC, run, task, lease, elapsed | (usedGpu ? RESULT_GPU_FLAG : 0)].forEach((n, i) =>
    view.setUint32(i * 4, n, true),
  );
  postMessage(buffer, [buffer]);
}
// The two staging buffers belong to a single in-flight dispatch.
onmessage = ({ data }) => {
  queue = queue.then(() => render(data)).catch((error) => self.reportError(error));
};
postMessage('ready');
