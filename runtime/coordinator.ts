import {
  HEADER,
  MAGIC,
  type DeviceView,
  type Job,
  type Mode,
  type RunView,
  type Scope,
  type ServerMessage,
  type SlotProgress,
  type State,
  type Unit,
} from './protocol.ts';
import type { Workload } from './workload.ts';
import { Scheduler, type Candidate } from './scheduler.ts';

export interface Link {
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}
export interface Registration {
  identity: string;
  name: string;
  host: boolean;
  threads: number;
  agent: string;
  kernels: string[];
}
interface Lease {
  token: number;
  cost: number;
  seen: number;
  row: number;
  active: boolean;
}

class Meter {
  private buckets = new Map<number, number>();
  add(now: number, n: number) {
    const key = Math.floor(now / 250);
    this.buckets.set(key, (this.buckets.get(key) ?? 0) + n);
  }
  rate(now: number) {
    const first = Math.floor(now / 250) - 19;
    let total = 0;
    for (const [k, v] of this.buckets) {
      if (k < first) this.buckets.delete(k);
      else total += v;
    }
    return total / 5;
  }
}
export class Peer implements Candidate {
  id: number;
  info: Registration;
  link: Link | null;
  leases = new Map<number, Lease>();
  samples = 0;
  units = 0;
  reissued = 0;
  rx = 0;
  tx = 0;
  baseRx = 0;
  baseTx = 0;
  lastSeen: number;
  lastProgress: number;
  outstandingCost = 0;
  speed: number | null = null;
  rtt: number | null = null;
  bandwidth: number | null = null;
  active = 0;
  current: number | null = null;
  sampleMeter = new Meter();
  rxMeter = new Meter();
  txMeter = new Meter();
  constructor(id: number, info: Registration, link: Link, now: number) {
    this.id = id;
    this.info = info;
    this.link = link;
    this.lastSeen = this.lastProgress = now;
  }
  get threads() {
    return this.info.threads;
  }
  get outstanding() {
    return this.leases.size;
  }
  traffic(now: number, bytes: number, incoming: boolean) {
    if (incoming) {
      this.rx += bytes;
      this.rxMeter.add(now, bytes);
    } else {
      this.tx += bytes;
      this.txMeter.add(now, bytes);
    }
  }
  reset() {
    this.samples = this.units = this.reissued = this.outstandingCost = this.active = 0;
    this.current = null;
    this.baseRx = this.rx;
    this.baseTx = this.tx;
    this.sampleMeter = new Meter();
    this.speed = null;
  }
  clearLeases() {
    this.leases.clear();
    this.outstandingCost = this.active = 0;
    this.current = null;
  }
  view(now: number): DeviceView {
    return {
      id: this.id,
      name: this.info.name,
      host: this.info.host,
      online: !!this.link,
      threads: this.threads,
      kernels: this.info.kernels,
      agent: this.info.agent,
      assigned: this.outstanding,
      units: this.units,
      samples: this.samples,
      rate: this.sampleMeter.rate(now),
      reissued: this.reissued,
      rtt: this.rtt,
      bandwidth: this.bandwidth === null ? null : this.bandwidth * 1000,
      rx: this.rx - this.baseRx,
      tx: this.tx - this.baseTx,
      rxRate: this.rxMeter.rate(now),
      txRate: this.txMeter.rate(now),
      active: this.active,
      current: this.current,
    };
  }
}
export interface ActiveRun {
  id: number;
  workload: Workload;
  mode: Mode;
  scope: Scope;
  next: number;
  returned: number[];
  units: number;
  completed: number;
  reissued: number;
  late: number;
  start: number;
  started: string;
  end: number | null;
  stopped: boolean;
  error: string | null;
  digest: string | null;
  rosterChanged: boolean;
  finalDevices?: DeviceView[];
}
const smooth = (old: number | null, next: number) => (old === null ? next : old * 0.8 + next * 0.2);

export class Coordinator {
  readonly peers = new Map<string, Peer>();
  readonly scheduler = new Scheduler();
  run: ActiveRun | null = null;
  private nextId = 2;
  private runSeq = 0;
  private leaseSeq = 0;
  private queued = false;
  readonly clock: () => number;
  constructor(clock = () => performance.now()) {
    this.clock = clock;
  }
  private eligible(p: Peer, run: ActiveRun) {
    return p.info.kernels.includes(run.workload.job.kind) && (run.scope === 'all' || p.info.host);
  }
  join(info: Registration, link: Link) {
    let p = this.peers.get(info.identity);
    if (p) {
      if (p.link) this.drop(p, 4009, 'Session moved to another tab');
      p.info = info;
      p.link = link;
      p.lastSeen = p.lastProgress = this.clock();
      p.speed = null;
    } else {
      p = new Peer(info.host ? 1 : this.nextId++, info, link, this.clock());
      this.peers.set(info.identity, p);
    }
    if (this.run && this.run.end === null && this.eligible(p, this.run)) this.run.rosterChanged = true;
    link.send({ type: 'welcome', id: p.id });
    this.requestPump();
    return p;
  }
  drop(p: Peer, code = 1000, reason = 'Left cluster') {
    const link = p.link;
    if (!link) return;
    p.link = null;
    const run = this.run;
    if (run && run.end === null && this.eligible(p, run)) {
      run.rosterChanged = true;
      run.reissued += p.outstanding;
      p.reissued += p.outstanding;
      for (const task of p.leases.keys()) run.returned.push(task);
    }
    p.clearLeases();
    link.close(code, reason);
    this.requestPump();
  }
  start(workload: Workload, mode: Mode, scope: Scope) {
    if (this.run && this.run.end === null) throw new Error('A job is already running');
    const ready = [...this.peers.values()].some(
      (p) => p.link && p.info.kernels.includes(workload.job.kind) && (scope === 'all' || p.info.host),
    );
    if (!ready) throw new Error('No compatible worker is connected');
    for (const p of this.peers.values()) p.reset();
    this.scheduler.cursor = 0;
    this.run = {
      id: ++this.runSeq,
      workload,
      mode,
      scope,
      next: 0,
      returned: [],
      units: 0,
      completed: 0,
      reissued: 0,
      late: 0,
      start: this.clock(),
      started: new Date().toISOString(),
      end: null,
      stopped: false,
      error: null,
      digest: null,
      rosterChanged: false,
    };
    this.requestPump();
    return this.run.id;
  }
  stop(id: number) {
    const run = this.run;
    if (!run || run.id !== id) return false;
    if (run.end !== null) return true;
    run.stopped = true;
    this.endWork(run);
    return true;
  }
  private endWork(run: ActiveRun) {
    run.end ??= this.clock();
    run.returned.length = 0;
    for (const p of this.peers.values()) {
      if (!p.outstanding) continue;
      p.clearLeases();
      p.link?.send({ type: 'cancel' });
    }
  }
  private workloadError(run: ActiveRun, operation: string, error: unknown) {
    run.error =
      'Workload ' + operation + ': ' + (error instanceof Error ? error.message : String(error));
    run.digest = null;
    run.finalDevices = undefined;
    this.endWork(run);
  }
  requestPump() {
    if (this.queued) return;
    this.queued = true;
    setImmediate(() => {
      this.queued = false;
      this.pump();
    });
  }
  pump() {
    const r = this.run;
    if (!r || r.end !== null) return;
    const peers = [...this.peers.values()].filter((p) => p.link && this.eligible(p, r));
    const batches = new Map<Peer, Unit[]>();
    const now = this.clock();
    while (r.returned.length || r.next < r.workload.count) {
      const id = r.returned.at(-1) ?? r.next;
      let unit: ReturnType<Workload['unit']>;
      try {
        unit = r.workload.unit(id);
      } catch (error) {
        this.workloadError(r, 'unit', error);
        return;
      }
      const { cost, bytes } = unit;
      const k = this.scheduler.choose(r.mode, peers, cost, bytes, r.workload.count - r.units);
      if (k < 0) break;
      if (r.returned.length) r.returned.pop();
      else r.next++;
      const p = peers[k],
        token = ++this.leaseSeq;
      if (!p.outstanding) p.lastProgress = now;
      p.leases.set(id, { token, cost, seen: now, row: -1, active: false });
      p.outstandingCost += cost;
      let batch = batches.get(p);
      if (!batch) {
        batch = [];
        batches.set(p, batch);
      }
      batch.push({ task: id, lease: token });
    }
    for (const [p, units] of batches)
      p.link!.send({ type: 'work', run: r.id, job: r.workload.job, units });
  }
  result(p: Peer, data: DataView) {
    if (data.byteLength < HEADER || data.getUint32(0, true) !== MAGIC) {
      this.drop(p, 4003, 'Invalid result header');
      return;
    }
    const r = this.run,
      task = data.getUint32(8, true),
      lease = p.leases.get(task);
    if (!r || r.stopped || r.error || data.getUint32(4, true) !== r.id) return;
    if (!lease || lease.token !== data.getUint32(12, true)) {
      r.late++;
      return;
    }
    let unit: ReturnType<Workload['unit']>;
    let valid: boolean;
    const payload = new DataView(data.buffer, data.byteOffset + HEADER, data.byteLength - HEADER);
    try {
      unit = r.workload.unit(task);
      valid = payload.byteLength === unit.bytes && r.workload.merge(task, payload, p.id);
    } catch (error) {
      this.workloadError(r, 'result reduction', error);
      return;
    }
    if (!valid) {
      this.drop(p, 4003, 'Invalid workload result');
      return;
    }
    const now = this.clock(),
      ms = Math.max(0.01, data.getUint32(16, true) / 1000);
    p.lastProgress = now;
    p.speed = smooth(p.speed, unit.cost / ms);
    p.leases.delete(task);
    p.outstandingCost -= unit.cost;
    p.units++;
    p.samples += unit.cost;
    p.sampleMeter.add(now, unit.cost);
    r.units++;
    r.completed += unit.cost;
    if (p.current === task) p.current = null;
    if (!p.outstanding) p.active = 0;
    if (r.units === r.workload.count) {
      try {
        r.digest = r.workload.finish();
      } catch (error) {
        this.workloadError(r, 'finalization', error);
        return;
      }
      r.end = this.clock();
      r.finalDevices = [...this.peers.values()].map((q) => q.view(r.end!));
    } else this.requestPump();
  }
  progress(p: Peer, slots: SlotProgress[]) {
    const now = this.clock();
    const active = slots.filter((s) => p.leases.get(s.task)?.token === s.lease);
    p.active = active.length;
    p.current = active[0]?.task ?? null;
    for (const s of active) {
      const l = p.leases.get(s.task)!;
      if (s.row > l.row) {
        l.row = s.row;
        l.seen = p.lastProgress = now;
      }
      l.active = true;
    }
  }
  latency(p: Peer, ms: number) {
    p.rtt = smooth(p.rtt, Math.max(0, ms));
  }
  probe(p: Peer, bytes: number, elapsed: number) {
    p.bandwidth = smooth(p.bandwidth, bytes / Math.max(1, elapsed - (p.rtt ?? 0)));
  }
  tick() {
    const now = this.clock();
    for (const p of this.peers.values())
      if (p.link) {
        if (now - p.lastSeen >= 6000) this.drop(p, 4001, 'Heartbeat timed out');
        else if (
          p.outstanding &&
          (now - p.lastProgress >= 20000 ||
            [...p.leases.values()].some((l) => l.active && now - l.seen >= 20000))
        )
          this.drop(p, 4002, 'Worker made no progress');
      }
  }
  state(): State {
    const now = this.clock(),
      r = this.run;
    let details: RunView['details'] = {};
    if (r && !r.error) {
      try {
        details = r.workload.details();
      } catch (error) {
        this.workloadError(r, 'details', error);
      }
    }
    const devices = [...this.peers.values()].map((p) => p.view(now));
    const run: RunView | null = r && {
      id: r.id,
      job: r.workload.job,
      mode: r.mode,
      scope: r.scope,
      finished: r.end !== null,
      stopped: r.stopped,
      error: r.error,
      started: r.started,
      elapsedMs: (r.end ?? now) - r.start,
      completed: r.completed,
      total: r.workload.totalCost,
      units: r.units,
      totalUnits: r.workload.count,
      rate: r.stopped || r.error ? 0 : devices.reduce((s, p) => s + p.rate, 0),
      reissued: r.reissued,
      late: r.late,
      digest: r.digest,
      details,
      rosterChanged: r.rosterChanged,
    };
    return { devices, run };
  }
}
