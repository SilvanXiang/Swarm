import { PROBE_BYTES, PROBE_MAGIC, PROTOCOL } from '../../runtime/wire.ts';
import type {
  ExecutorInfo,
  ExecutorKind,
  ServerMessage,
  State,
  SlotProgress,
  Unit,
  Job,
  WorkerExecutor,
  ComputeMode,
} from '../../runtime/protocol.ts';

interface Setup {
  token: string;
  invites: { name: string; url: string }[];
  version: string;
}

export type { ComputeMode };

interface BrowserOptions {
  createWorker: () => Worker;
  loadWorkerInit: () => Promise<object>;
  compute?: ComputeMode;
  computeModes?: ComputeMode[];
}

type Status = 'connecting' | 'online' | 'reconnecting' | 'left' | 'error';
interface View {
  status: Status;
  message: string;
  id: number;
  setup: Setup | null;
  state: State;
  computeMode: ComputeMode;
  computeError?: string;
}
interface Slot {
  kind: ExecutorKind;
  worker: Worker;
  current: (SlotProgress & { run: number }) | null;
  kinds?: string[];
  executor?: WorkerExecutor;
  draining: boolean;
}
const empty: State = { devices: [], run: null };
const query = new URLSearchParams(location.search);
const identity = () => {
  const key = 'swarm.identity.v1';
  let value = sessionStorage.getItem(key);
  if (!value) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
      x.toString(16).padStart(2, '0'),
    ).join('');
    sessionStorage.setItem(key, value);
  }
  return value;
};
function deviceName() {
  if (
    /iPad|Tablet/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  )
    return 'Tablet';
  if (/Mobile|iPhone|Android/i.test(navigator.userAgent)) return 'Phone';
  return 'Computer';
}
export class BrowserClient {
  readonly host = !location.pathname.startsWith('/join');
  readonly threads = Math.min(
    4,
    Math.max(1, (navigator.hardwareConcurrency || 2) - 1),
    Math.max(1, Number.parseInt(query.get('threads') ?? '4', 10) || 4),
  );
  private view: View = {
    status: 'connecting',
    message: 'Loading compute engine…',
    id: 0,
    setup: null,
    state: empty,
    computeMode: 'cpu',
  };
  private listeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private slots: Slot[] = [];
  private failures = { cpu: 0, webgpu: 0 };
  private queue: { run: number; job: Job; unit: Unit }[] = [];
  private resources?: object;
  private firstWorker?: () => void;
  private cached?: Promise<object>;
  private epoch = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private readonly options: BrowserOptions;
  constructor(options: BrowserOptions) {
    this.options = options;
    this.view.computeMode = options.compute ?? 'cpu';
  }
  get = () => this.view;
  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  };
  private patch(change: Partial<View>) {
    this.view = { ...this.view, ...change };
    for (const f of this.listeners) f();
  }
  private stopWorkers() {
    this.queue = [];
    for (const s of this.slots) s.worker.terminate();
    this.slots = [];
    this.resources = undefined;
    this.firstWorker?.();
    this.firstWorker = undefined;
  }
  private release(run: number, { task, lease }: Unit) {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ type: 'release', run, task, lease }));
  }
  private pump() {
    const available = this.slots.filter((slot) => !slot.draining);
    this.queue = this.queue.filter((work) => {
      if (available.some((slot) => work.unit.executor
        ? slot.kind === work.unit.executor && slot.kinds?.includes(work.job.kind)
        : !slot.kinds || slot.kinds.includes(work.job.kind))) return true;
      this.release(work.run, work.unit);
      return false;
    });
    for (const slot of available) {
      if (!slot.kinds || slot.current) continue;
      const index = this.queue.findIndex((work) =>
        (!work.unit.executor || work.unit.executor === slot.kind) && slot.kinds!.includes(work.job.kind));
      if (index < 0) continue;
      const [work] = this.queue.splice(index, 1);
      slot.current = { ...work.unit, run: work.run, row: 0 };
      slot.worker.postMessage({ type: 'run', ...work });
    }
  }
  private computeStatus() {
    const ready = this.slots.filter((slot) => slot.kinds && !slot.draining);
    const gpuSlot = ready.find((slot) => slot.executor?.kind === 'webgpu');
    const gpu = gpuSlot?.executor;
    const kernels = [...new Set(ready.flatMap((slot) => slot.kinds!))];
    const executor: ExecutorInfo | undefined = gpu?.kind === 'webgpu'
      ? ready.length > 1 ? { ...gpu, kind: 'hybrid' } : gpu
      : ready[0]?.executor;
    return {
      threads: ready.length,
      kernels,
      gpuMask: kernels.reduce((mask, kind, i) => gpuSlot?.kinds?.includes(kind) ? mask | (1 << i) : mask, 0),
      executor,
      computeMode: this.view.computeMode,
      computeError: this.view.computeError?.slice(0, 240),
    };
  }
  private announceCompute() {
    const status = this.computeStatus();
    if (status.threads || !this.slots.some((slot) => !slot.draining)) {
      this.firstWorker?.();
      this.firstWorker = undefined;
    }
    if (this.view.status === 'online' && this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ type: 'executor', ...status }));
  }
  private removeSlot(slot: Slot) {
    slot.worker.terminate();
    this.slots.splice(this.slots.indexOf(slot), 1);
  }
  private createWorker(kind: ExecutorKind, resources: object) {
    const worker = this.options.createWorker();
    const slot: Slot = { kind, worker, current: null, draining: false };
    this.slots.push(slot);
    const failed = (reason: string) => {
      if (!this.slots.includes(slot)) return;
      this.removeSlot(slot);
      if (!slot.draining) this.failures[kind]++;
      this.patch({ computeError: reason });
      this.reconcileWorkers();
      if (slot.current) this.release(slot.current.run, slot.current);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      failed(event.message);
    };
    worker.onmessageerror = () => failed('Could not read the compute worker message.');
    worker.onmessage = ({ data }) => {
      if (!this.slots.includes(slot)) return;
      if (data.type === 'ready') {
        slot.kinds = data.kinds;
        slot.executor = data.executor;
        this.announceCompute();
        this.pump();
      } else if (data.type === 'error') {
        failed(data.message);
      } else if (data.type === 'progress' && slot.current) {
        slot.current.row = data.row;
      } else if (data.type === 'result') {
        slot.current = null;
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(data.packet);
        if (slot.draining) this.removeSlot(slot);
        this.pump();
      }
    };
    const compute = kind === 'webgpu' && this.view.computeMode === 'device' ? 'device' : kind;
    worker.postMessage({ type: 'init', ...resources, compute });
  }
  private reconcileWorkers() {
    if (!this.resources) return;
    const mode = this.view.computeMode;
    const webgpu = Number(mode !== 'cpu' && !this.failures.webgpu);
    const wanted = {
      webgpu,
      cpu: mode === 'webgpu' ? 0 : Math.max(0, Math.min(this.threads, 4 - webgpu) - this.failures.cpu),
    };
    for (const slot of [...this.slots]) {
      slot.draining = wanted[slot.kind] <= 0;
      if (!slot.draining) wanted[slot.kind]--;
      else if (!slot.current) this.removeSlot(slot);
    }
    for (const kind of ['cpu', 'webgpu'] as const)
      for (let i = 0; i < wanted[kind]; i++) this.createWorker(kind, this.resources);
    this.announceCompute();
    this.pump();
  }
  setComputeMode(mode: ComputeMode) {
    if (!(this.options.computeModes ?? ['cpu']).includes(mode)) return;
    this.failures = { cpu: 0, webgpu: 0 };
    this.patch({ computeMode: mode, computeError: undefined });
    this.reconcileWorkers();
  }
  async connect() {
    clearTimeout(this.retry);
    clearTimeout(this.watchdog);
    const epoch = ++this.epoch;
    if (!this.attempts) this.stopWorkers();
    // The old socket has no pending queue. Retain workers that drained during
    // backoff, and terminate any old lease still running before opening a socket.
    else for (const slot of [...this.slots]) if (slot.current) this.removeSlot(slot);
    this.socket?.close();
    this.socket = null;
    this.failures = { cpu: 0, webgpu: 0 };
    this.patch({
      status: this.attempts ? 'reconnecting' : 'connecting',
      message: this.attempts ? 'Connection lost. Rejoining…' : 'Loading compute engine…',
      computeError: undefined,
    });
    try {
      const setup = this.host
        ? await fetch('/api/setup').then(async (r) => {
            const body = await r.json();
            if (!r.ok) throw new Error(body.error);
            return body as Setup;
          })
        : null;
      if (epoch !== this.epoch) return;
      if (setup && this.view.setup && setup.token !== this.view.setup.token) {
        this.stopWorkers();
        this.cached = undefined;
      }
      this.cached ??= this.options.loadWorkerInit().catch((e) => {
        this.cached = undefined;
        throw e;
      });
      const resources = await this.cached;
      if (epoch !== this.epoch) return;
      if (setup) {
        this.patch({
          setup,
          computeMode: this.options.computeModes?.includes(this.view.computeMode) ? this.view.computeMode : 'cpu',
          state: this.view.setup?.token === setup.token ? this.view.state : empty,
        });
      }
      const token = setup?.token ?? location.hash.slice(1);
      if (!token) throw new Error('Scan the invitation on the host console.');
      this.resources = resources;
      const firstWorker = new Promise<void>((resolve) => { this.firstWorker = resolve; });
      this.reconcileWorkers();
      await firstWorker;
      if (epoch !== this.epoch) return;
      if (!this.attempts) this.patch({ message: 'Connecting to coordinator…' });
      const ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/socket',
      );
      this.socket = ws;
      const expectTraffic = () => {
        clearTimeout(this.watchdog);
        this.watchdog = setTimeout(() => {
          if (epoch !== this.epoch) return;
          ++this.epoch;
          ws.close();
          this.socket = null;
          this.reconnect();
        }, 12000);
      };
      expectTraffic();
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: PROTOCOL,
            token,
            identity: identity(),
            name: (query.get('name') || (this.host ? 'Host' : deviceName())).slice(0, 64),
            ...this.computeStatus(),
            computeModes: this.options.computeModes ?? ['cpu'],
            agent: navigator.userAgent.slice(0, 500),
          }),
        );
      ws.onmessage = ({ data }) => {
        if (epoch !== this.epoch) return;
        expectTraffic();
        const m = JSON.parse(data) as ServerMessage;
        switch (m.type) {
          case 'welcome':
            this.attempts = 0;
            this.patch({ id: m.id, status: 'online', message: '' });
            this.announceCompute();
            break;
          case 'compute-mode':
            this.setComputeMode(m.mode);
            break;
          case 'work':
            for (const unit of m.units) this.queue.push({ run: m.run, job: m.job, unit });
            this.pump();
            break;
          case 'cancel': {
            this.stopWorkers();
            this.resources = resources;
            this.reconcileWorkers();
            break;
          }
          case 'state':
            this.patch({ state: m.state });
            break;
          case 'ping':
            ws.send(
              JSON.stringify({
                type: 'pong',
                at: m.at,
                slots: this.slots.flatMap((s) => (s.current ? [s.current] : [])),
              }),
            );
            break;
          case 'probe': {
            const probe = new ArrayBuffer(PROBE_BYTES);
            new DataView(probe).setUint32(0, PROBE_MAGIC, true);
            ws.send(probe);
            break;
          }
        }
      };
      ws.onclose = (e) => {
        if (epoch !== this.epoch) return;
        clearTimeout(this.watchdog);
        this.socket = null;
        if ([4003, 4009, 1000].includes(e.code)) {
          this.stopWorkers();
          this.patch({ status: 'left', message: e.reason || 'Left cluster' });
          return;
        }
        if (e.code === 4002) this.stopWorkers();
        this.reconnect();
      };
    } catch (e) {
      if (epoch !== this.epoch) return;
      if (e instanceof TypeError && this.attempts) {
        this.reconnect();
        return;
      }
      this.stopWorkers();
      this.patch({ status: 'error', message: (e as Error).message });
    }
  }
  private reconnect() {
    this.queue = [];
    this.resources = undefined;
    if (this.attempts >= 5) this.stopWorkers();
    const delay = Math.min(8000, 500 * 2 ** Math.min(4, this.attempts++));
    this.patch({ status: 'reconnecting', message: 'Connection lost. Rejoining…' });
    this.retry = setTimeout(() => void this.connect(), delay);
  }
  leave() {
    ++this.epoch;
    clearTimeout(this.retry);
    clearTimeout(this.watchdog);
    this.attempts = 0;
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'leave' }));
    this.socket?.close(1000, 'Left cluster');
    this.socket = null;
    this.stopWorkers();
    this.patch({ status: 'left', message: 'You left the swarm.' });
  }
  async api(path: string, init: RequestInit = {}) {
    const r = await fetch(path, {
      ...init,
      headers: { ...init.headers, authorization: 'Bearer ' + this.view.setup!.token },
    });
    if (!r.ok) {
      const error = r.headers.get('content-type')?.includes('application/json')
        ? (await r.json()).error
        : null;
      throw new Error(error || r.statusText);
    }
    return r;
  }
  async start(opts: object) {
    await this.api('/api/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts),
    });
  }
  async stop(run: number) {
    await this.api('/api/stop?run=' + run, { method: 'POST' });
  }
}
