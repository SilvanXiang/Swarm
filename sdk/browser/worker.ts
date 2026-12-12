import { HEADER, MAGIC, MAX_PAYLOAD, RESULT_GPU_FLAG, RESULT_TIME_MASK } from '../../runtime/wire.ts';
import type { ComputeMode, Job, Unit, WorkerExecutor } from '../../runtime/protocol.ts';

type Kernel = (
  params: Job['params'],
  index: number,
  progress: (step: number) => void,
  count: number,
  input?: string,
) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>;

type Request =
  | { type: 'init'; kinds: string[]; gpuKinds: string[]; compute: ComputeMode }
  | { type: 'run'; run: number; job: Job; unit: Unit };

let kinds = new Set<string>();
let gpu: GPUDevice | undefined;
const kernels = new Map<string, Promise<Kernel>>();

function reportError(error: unknown) {
  self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
}

function loadKernel(kind: string) {
  const cached = kernels.get(kind);
  if (cached) return cached;
  if (!kinds.has(kind)) throw new Error('No browser kernel registered for ' + kind);
  const directory = gpu ? '/sdk/gpu-kernel/' : '/sdk/kernel/';
  const loaded = import(directory + encodeURIComponent(kind) + '.js').then(async (module) => {
    if (typeof module.default !== 'function') throw new Error(kind + ' must export a default function');
    const kernel = gpu ? await module.default(gpu) : module.default;
    if (typeof kernel !== 'function') throw new Error(kind + ' GPU factory must return a kernel function');
    return kernel as Kernel;
  });
  kernels.set(kind, loaded);
  return loaded;
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'init') {
      let executor: WorkerExecutor = { kind: 'cpu' };
      if (data.compute !== 'cpu') {
        if (!isSecureContext) throw new Error('WebGPU requires HTTPS or a loopback origin');
        if (!navigator.gpu) throw new Error('WebGPU is unavailable in this browser');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter || adapter.info.isFallbackAdapter) throw new Error('A hardware WebGPU adapter is unavailable');
        gpu = await adapter.requestDevice();
        void gpu.lost.then(({ message }) => reportError('WebGPU device lost: ' + message));
        const { vendor, architecture, device } = adapter.info;
        executor = {
          kind: 'webgpu',
          adapter: [vendor, architecture, device].filter(Boolean).join(' ') || 'WebGPU',
          software: false,
        };
      }
      kinds = new Set(gpu ? data.gpuKinds : data.kinds);
      // A single registered GPU kernel can compile before its first lease starts.
      // Multi-kernel pools retain lazy loading to avoid allocating unused pipelines.
      if (gpu && data.gpuKinds.length === 1) await loadKernel(data.gpuKinds[0]);
      self.postMessage({ type: 'ready', kinds: [...kinds], executor });
      return;
    }
    const kernel = await loadKernel(data.job.kind);
    const start = performance.now();
    let lastProgress = start - 150;
    const args: Parameters<Kernel> = [
      data.job.params,
      data.unit.task,
      (step) => {
        if (!Number.isSafeInteger(step) || step < 0)
          throw new Error('Kernel progress must be a nonnegative integer');
        const now = performance.now();
        if (now - lastProgress >= 150) {
          self.postMessage({ type: 'progress', row: step });
          lastProgress = now;
        }
      },
      data.unit.count ?? 1,
    ];
    if (data.unit.input !== undefined) args.push(data.unit.input);
    const result = await kernel(...args);
    const elapsed = performance.now() - start;
    const payload = result instanceof ArrayBuffer ? new Uint8Array(result) : result;
    if (!(payload instanceof Uint8Array) || payload.byteLength > MAX_PAYLOAD) {
      throw new Error(
        'The kernel must return an ArrayBuffer or Uint8Array of at most ' + MAX_PAYLOAD + ' bytes',
      );
    }
    const packet = new ArrayBuffer(HEADER + payload.byteLength);
    const header = new DataView(packet);
    header.setUint32(0, MAGIC, true);
    header.setUint32(4, data.run, true);
    header.setUint32(8, data.unit.task, true);
    header.setUint32(12, data.unit.lease, true);
    const timing = Math.min(RESULT_TIME_MASK, Math.max(1, Math.round(elapsed * 1000)));
    header.setUint32(16, timing | (gpu ? RESULT_GPU_FLAG : 0), true);
    new Uint8Array(packet, HEADER).set(payload);
    self.postMessage({ type: 'result', packet }, { transfer: [packet] });
  } catch (error) {
    reportError(error);
  }
};
