import { HEADER, MAGIC } from '../../runtime/wire.ts';
import type { Job, Unit } from '../../runtime/protocol.ts';

type Kernel = (
  params: Job['params'],
  index: number,
  progress: (step: number) => void,
) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>;

type Request = { type: 'init'; kinds: string[] } | { type: 'run'; run: number; job: Job; unit: Unit };

let kinds = new Set<string>();
const kernels = new Map<string, Promise<Kernel>>();

function loadKernel(kind: string) {
  const cached = kernels.get(kind);
  if (cached) return cached;
  if (!kinds.has(kind)) throw new Error('No browser kernel registered for ' + kind);
  const loaded = import('/sdk/kernel/' + encodeURIComponent(kind) + '.js').then((module) => {
    if (typeof module.default !== 'function')
      throw new Error(kind + ' must export a default kernel function');
    return module.default as Kernel;
  });
  kernels.set(kind, loaded);
  return loaded;
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'init') {
      kinds = new Set(data.kinds);
      self.postMessage({ type: 'ready', kinds: [...kinds] });
      return;
    }
    const kernel = await loadKernel(data.job.kind);
    const start = performance.now();
    let lastProgress = start - 150;
    const result = await kernel(data.job.params, data.unit.task, (step) => {
      if (!Number.isSafeInteger(step) || step < 0)
        throw new Error('Kernel progress must be a nonnegative integer');
      const now = performance.now();
      if (now - lastProgress >= 150) {
        self.postMessage({ type: 'progress', row: step });
        lastProgress = now;
      }
    });
    const elapsed = performance.now() - start;
    const payload = result instanceof ArrayBuffer ? new Uint8Array(result) : result;
    if (!(payload instanceof Uint8Array) || payload.byteLength > 64 * 1024 - HEADER) {
      throw new Error(
        'The kernel must return an ArrayBuffer or Uint8Array of at most ' +
          (64 * 1024 - HEADER) +
          ' bytes',
      );
    }
    const packet = new ArrayBuffer(HEADER + payload.byteLength);
    const header = new DataView(packet);
    header.setUint32(0, MAGIC, true);
    header.setUint32(4, data.run, true);
    header.setUint32(8, data.unit.task, true);
    header.setUint32(12, data.unit.lease, true);
    header.setUint32(16, Math.min(0xffffffff, Math.max(1, Math.round(elapsed * 1000))), true);
    new Uint8Array(packet, HEADER).set(payload);
    self.postMessage({ type: 'result', packet }, { transfer: [packet] });
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
