import { PROBE_BYTES, PROBE_MAGIC, PROTOCOL } from '../../runtime/wire.ts';
import type { ServerMessage, State, SlotProgress, Unit, Job } from '../../runtime/protocol.ts';

interface Setup {
  token: string;
  invites: { name: string; url: string }[];
  version: string;
}

interface BrowserOptions {
  createWorker: () => Worker;
  loadWorkerInit: () => Promise<object>;
}

type Status = 'connecting' | 'online' | 'reconnecting' | 'left' | 'error';
interface View {
  status: Status;
  message: string;
  id: number;
  setup: Setup | null;
  state: State;
}
interface Slot {
  worker: Worker;
  current: SlotProgress | null;
  ready: boolean;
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
  };
  private listeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private slots: Slot[] = [];
  private queue: { run: number; job: Job; unit: Unit }[] = [];
  private cached?: Promise<object>;
  private epoch = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private readonly options: BrowserOptions;
  constructor(options: BrowserOptions) {
    this.options = options;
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
  }
  private pump() {
    for (const s of this.slots)
      if (s.ready && !s.current && this.queue.length) {
        const job = this.queue.shift()!;
        s.current = { ...job.unit, row: 0 };
        s.worker.postMessage({ type: 'run', ...job });
      }
  }
  private createWorkers(resources: object, epoch: number) {
    return Promise.all(
      Array.from(
        { length: this.threads },
        () =>
          new Promise<string[]>((resolve, reject) => {
            const worker = this.options.createWorker();
            const slot: Slot = { worker, current: null, ready: false };
            this.slots.push(slot);
            worker.onerror = (e) => {
              if (epoch !== this.epoch || !this.slots.includes(slot)) return;
              if (!slot.ready) reject(new Error(e.message));
              else this.fail('Compute worker stopped: ' + e.message);
            };
            worker.onmessage = ({ data }) => {
              if (epoch !== this.epoch || !this.slots.includes(slot)) return;
              if (data.type === 'ready') {
                slot.ready = true;
                resolve(data.kinds);
                this.pump();
              } else if (data.type === 'error') {
                if (!slot.ready) reject(new Error(data.message));
                else this.fail(data.message);
              } else if (data.type === 'progress' && slot.current) {
                slot.current.row = data.row;
              } else if (data.type === 'result') {
                slot.current = null;
                if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(data.packet);
                this.pump();
              }
            };
            worker.postMessage({ type: 'init', ...resources });
          }),
      ),
    );
  }
  async connect() {
    clearTimeout(this.retry);
    clearTimeout(this.watchdog);
    const epoch = ++this.epoch;
    this.stopWorkers();
    this.socket?.close();
    this.socket = null;
    this.patch({
      status: this.attempts ? 'reconnecting' : 'connecting',
      message: 'Loading compute engine…',
    });
    try {
      const tokenPromise = this.host
        ? fetch('/api/setup').then(async (r) => {
            const body = await r.json();
            if (!r.ok) throw new Error(body.error);
            return body as Setup;
          })
        : Promise.resolve(null);
      this.cached ??= this.options.loadWorkerInit().catch((e) => {
        this.cached = undefined;
        throw e;
      });
      const [resources, setup] = await Promise.all([this.cached, tokenPromise]);
      if (epoch !== this.epoch) return;
      if (setup) {
        this.patch({
          setup,
          state: this.view.setup?.token === setup.token ? this.view.state : empty,
        });
      }
      const token = setup?.token ?? location.hash.slice(1);
      if (!token) throw new Error('Scan the invitation on the host console.');
      const ready = await this.createWorkers(resources, epoch);
      if (epoch !== this.epoch) return;
      this.patch({ message: 'Connecting to coordinator…' });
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
          this.stopWorkers();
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
            threads: this.threads,
            agent: navigator.userAgent.slice(0, 500),
            kernels: ready[0],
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
            break;
          case 'work':
            for (const unit of m.units) this.queue.push({ run: m.run, job: m.job, unit });
            this.pump();
            break;
          case 'cancel':
            this.stopWorkers();
            void this.createWorkers(resources, epoch).catch((e: Error) => {
              if (epoch === this.epoch) this.fail(e.message);
            });
            break;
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
        this.stopWorkers();
        this.socket = null;
        if ([4003, 4009, 1000].includes(e.code)) {
          this.patch({ status: 'left', message: e.reason || 'Left cluster' });
          return;
        }
        this.reconnect();
      };
    } catch (e) {
      if (epoch !== this.epoch) return;
      this.stopWorkers();
      if (e instanceof TypeError && this.attempts) {
        this.reconnect();
        return;
      }
      this.patch({ status: 'error', message: (e as Error).message });
    }
  }
  private reconnect() {
    const delay = Math.min(8000, 500 * 2 ** Math.min(4, this.attempts++));
    this.patch({ status: 'reconnecting', message: 'Connection lost. Rejoining…' });
    this.retry = setTimeout(() => void this.connect(), delay);
  }
  private fail(message: string) {
    this.leave();
    this.patch({ status: 'error', message });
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
