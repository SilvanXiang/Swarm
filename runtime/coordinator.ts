import {
  HEADER,
  MAGIC,
  MAX_PAYLOAD,
  type ComputeMode,
  type DeviceView,
  type ExecutorInfo,
  type ExecutorKind,
  type ExecutorStats,
  type Job,
  type Mode,
  type RunView,
  type Scope,
  type ServerMessage,
  type SlotProgress,
  type State,
  type Unit,
} from './protocol.ts';
import { RESULT_GPU_FLAG, RESULT_TIME_MASK } from './wire.ts';
import type { UnitCost, Workload } from './workload.ts';
import { Scheduler, type Candidate } from './scheduler.ts';
import { chooseGrain, type Grain, type GrainCandidate } from './granularity.ts';

export interface Link {
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}
export interface Registration {
  local?: boolean;
  identity: string;
  name: string;
  host: boolean;
  threads: number;
  agent: string;
  kernels: string[];
  gpuKinds?: string[];
  executor?: ExecutorInfo;
  computeModes?: ComputeMode[];
  computeMode?: ComputeMode;
  computeError?: string;
}
interface Lease {
  token: number;
  grain: Grain;
  issued: number;
  executor?: ExecutorKind;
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
// CPU slots and the GPU have separate compute queues but share one network path.
class ExecutorPool implements GrainCandidate {
  lastLease = 0;
  adapter?: string;
  readonly prefetchFullGrain = true;
  readonly peer: Peer;
  readonly kind: ExecutorKind;
  speed: number | null = null;
  outstanding = 0;
  outstandingCost = 0;
  stats: ExecutorStats = { samples: 0, units: 0, leases: 0, computeMs: 0, leaseOverheadMs: 0, reissued: 0 };
  constructor(peer: Peer, kind: ExecutorKind) {
    this.peer = peer;
    this.kind = kind;
  }
  get threads() {
    const gpu = this.peer.info.gpuKinds?.length ? 1 : 0;
    return this.kind === 'webgpu' ? gpu : this.peer.threads - gpu;
  }
  get outstandingBytes() { return this.peer.outstandingBytes; }
  get bandwidth() { return this.peer.bandwidth; }
  get rtt() { return this.peer.rtt; }
  get failures() { return this.peer.failures; }
  get connectedMs() { return this.peer.connectedMs; }
}

export class Peer implements Candidate, GrainCandidate {
  id: number;
  info: Registration;
  link: Link | null;
  leases = new Map<number, Lease>();
  samples = 0;
  gpuSamples = 0;
  units = 0;
  reissued = 0;
  reissuedCost = 0;
  failures = 0;
  connectedAt: number;
  connectedMs = 0;
  previousConnectedMs = 0;
  outstandingBytes = 0;
  rx = 0;
  tx = 0;
  baseRx = 0;
  baseTx = 0;
  lastSeen: number;
  lastProgress: number;
  outstandingCost = 0;
  speed: number | null = null;
  cpu = new ExecutorPool(this, 'cpu');
  webgpu = new ExecutorPool(this, 'webgpu');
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
    this.lastSeen = this.lastProgress = this.connectedAt = now;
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
  reset(now: number) {
    this.samples = this.units = this.reissued = this.outstandingCost = this.active = 0;
    this.gpuSamples = 0;
    this.current = null;
    this.baseRx = this.rx;
    this.baseTx = this.tx;
    this.sampleMeter = new Meter();
    this.speed = null;
    this.cpu = new ExecutorPool(this, 'cpu');
    this.webgpu = new ExecutorPool(this, 'webgpu');
    this.reissuedCost = this.failures = this.outstandingBytes = 0;
    this.connectedMs = this.previousConnectedMs = 0;
    this.connectedAt = now;
  }
  clearLeases() {
    this.leases.clear();
    this.cpu.outstanding = this.cpu.outstandingCost = 0;
    this.webgpu.outstanding = this.webgpu.outstandingCost = 0;
    this.outstandingCost = this.outstandingBytes = this.active = 0;
    this.current = null;
  }
  finishLease(task: number, { executor, grain }: Lease) {
    this.leases.delete(task);
    this.outstandingCost -= grain.cost;
    this.outstandingBytes -= grain.bytes + HEADER;
    if (executor) {
      this[executor].outstanding--;
      this[executor].outstandingCost -= grain.cost;
    }
    if (this.current === task) this.current = null;
    if (!this.outstanding) this.active = 0;
  }
  view(now: number): DeviceView {
    return {
      id: this.id,
      name: this.info.name,
      host: this.info.host,
      online: !!this.link,
      threads: this.threads,
      kernels: this.info.kernels,
      executor: this.info.executor,
      computeModes: this.info.computeModes,
      computeMode: this.info.computeMode,
      computeError: this.info.computeError,
      agent: this.info.agent,
      assigned: this.outstanding,
      units: this.units,
      samples: this.samples,
      gpuSamples: this.gpuSamples,
      rate: this.sampleMeter.rate(now),
      reissued: this.reissued,
      reissuedCost: this.reissuedCost,
      failures: this.failures,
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
export interface RunProgress {
  next: number;
  pending: number[];
  units: number;
  completed: number;
}

export interface ActiveRun {
  id: number;
  workload: Workload;
  mode: Mode;
  scope: Scope;
  executorAware: boolean;
  paused: boolean;
  restoredUnits: number;
  restoredCost: number;
  checkpointError?: string;
  next: number;
  returned: number[];
  units: number;
  completed: number;
  reissued: number;
  reissuedCost: number;
  dispatches: number;
  grain: Record<string, number>;
  computeMs: number;
  leaseOverheadMs: number;
  finalizeMs: number;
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
  onTerminal?: () => void;
  constructor(clock = () => performance.now()) {
    this.clock = clock;
  }
  private eligible(p: Peer, run: ActiveRun) {
    return (
      p.threads > 0 &&
      p.info.kernels.includes(run.workload.job.kind) &&
      (run.scope === 'all' || p.info.host)
    );
  }
  join(info: Registration, link: Link) {
    let p = this.peers.get(info.identity);
    if (p) {
      if (p.link) this.drop(p, 4009, 'Session moved to another tab');
      p.info = info;
      p.link = link;
      p.lastSeen = p.lastProgress = p.connectedAt = this.clock();
      p.speed = p.cpu.speed = p.webgpu.speed = null;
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
    if (run && run.end === null && (p.outstanding || this.eligible(p, run))) {
      run.rosterChanged = true;
      p.previousConnectedMs += this.clock() - p.connectedAt;
      if (code !== 1000 && code !== 4009) p.failures++;
      for (const [task, lease] of p.leases) this.returnLease(run, p, task, lease);
    }
    p.clearLeases();
    link.close(code, reason);
    this.requestPump();
  }
  setComputeMode(deviceId: number, mode: ComputeMode) {
    const peer = [...this.peers.values()].find((p) => p.id === deviceId);
    if (!peer?.link || !peer.info.computeModes?.includes(mode)) return false;
    peer.link.send({ type: 'compute-mode', mode });
    return true;
  }
  updateCompute(
    p: Peer,
    status: Pick<Registration, 'threads' | 'kernels' | 'gpuKinds' | 'executor' | 'computeMode' | 'computeError'>,
  ) {
    const run = this.run;
    const wasEligible = run?.end === null && this.eligible(p, run);
    Object.assign(p.info, status);
    if (run?.end === null && this.eligible(p, run) !== wasEligible) run.rosterChanged = true;
    this.requestPump();
  }
  private returnLease(run: ActiveRun, p: Peer, task: number, lease: Lease) {
    const { grain, active, executor } = lease;
    p.finishLease(task, lease);
    if (executor) p[executor].stats.reissued += grain.count;
    if (active) p.active = Math.max(0, p.active - 1);
    run.reissued += grain.count;
    p.reissued += grain.count;
    run.reissuedCost += grain.cost;
    p.reissuedCost += grain.cost;
    for (let i = grain.count - 1; i >= 0; i--) run.returned.push(task + i);
  }
  release(p: Peer, runId: number, task: number, token: number) {
    const run = this.run, lease = p.leases.get(task);
    if (!run || run.id !== runId || run.end !== null || lease?.token !== token) return;
    this.returnLease(run, p, task, lease);
    this.requestPump();
  }
  capture(id: number): RunProgress {
    const r = this.run;
    if (!r || id !== r.id || r.error || r.stopped) throw new Error('No matching recoverable run');
    // Everything before next has been accepted or skipped except these holes.
    const pending = r.returned.slice();
    for (const peer of this.peers.values()) {
      for (const [first, { grain }] of peer.leases) {
        for (let offset = 0; offset < grain.count; offset++) pending.push(first + offset);
      }
    }
    pending.sort((a, b) => a - b);
    return { next: r.next, pending, units: r.units, completed: r.completed };
  }
  pause(id: number, paused: boolean) {
    const r = this.run;
    if (!r || id !== r.id || r.end !== null) return false;
    r.paused = paused;
    if (!paused) this.requestPump();
    return true;
  }
  start(workload: Workload, mode: Mode, scope: Scope, executorAware = false, restore?: RunProgress) {
    if (this.run && this.run.end === null) throw new Error('A job is already running');
    const ready = [...this.peers.values()].some(
      (p) =>
        p.link && p.threads > 0 && p.info.kernels.includes(workload.job.kind) &&
        (scope === 'all' || p.info.host),
    );
    if (!ready && !restore) throw new Error('No compatible worker is connected');
    const start = this.clock();
    for (const p of this.peers.values()) p.reset(start);
    this.scheduler.cursor = 0;
    this.run = {
      id: ++this.runSeq,
      workload,
      mode,
      scope,
      executorAware,
      paused: false,
      restoredUnits: restore?.units ?? 0,
      restoredCost: restore?.completed ?? 0,
      next: restore?.next ?? 0,
      returned: restore?.pending.slice().reverse() ?? [],
      units: restore?.units ?? 0,
      completed: restore?.completed ?? 0,
      reissued: 0,
      reissuedCost: 0,
      dispatches: 0,
      grain: {},
      computeMs: 0,
      leaseOverheadMs: 0,
      finalizeMs: 0,
      late: 0,
      start,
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
    run.paused = false;
    run.end ??= this.clock();
    run.returned.length = 0;
    for (const p of this.peers.values()) {
      if (!p.outstanding) continue;
      p.clearLeases();
      p.link?.send({ type: 'cancel' });
    }
    this.onTerminal?.();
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
  private feasibleGrains(r: ActiveRun, first: number, atomic: UnitCost): Grain[] {
    const choices: Grain[] = [{ ...atomic, count: 1 }];
    const range = r.workload.range;
    if (r.mode !== 'elastic' || !range) return choices;
    const limit = range.maxUnits(first);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid workload range limit');
    let max = Math.min(64, limit, r.workload.count - first);
    if (r.returned.length) {
      let contiguous = 1;
      while (contiguous < max && r.returned.at(-contiguous - 1) === first + contiguous) contiguous++;
      max = contiguous;
    }
    for (let count = Math.min(2, max); count > 1; count = Math.min(count * 2, max)) {
      const choice: UnitCost = range.measure(first, count);
      if (
        !Number.isFinite(choice.cost) ||
        choice.cost <= 0 ||
        !Number.isInteger(choice.bytes) ||
        choice.bytes < 0
      ) {
        throw new Error('Invalid workload range estimate');
      }
      if (choice.bytes <= MAX_PAYLOAD) choices.push({ ...choice, count });
      if (count === max) break;
    }
    return choices;
  }
  pump() {
    const r = this.run;
    if (!r || r.end !== null || r.paused) return;
    if (r.units === r.workload.count) {
      this.finalize(r, this.clock());
      return;
    }
    const peers = [...this.peers.values()].filter((p) => p.link && this.eligible(p, r));
    const targets: (Peer | ExecutorPool)[] = [];
    const local = new Map<string, ExecutorPool[]>();
    const shared = new Set<ExecutorPool>();
    for (const p of peers) {
      if (!r.executorAware || !p.info.gpuKinds) targets.push(p);
      else {
        if (p.cpu.threads) targets.push(p.cpu);
        if (!p.info.gpuKinds.includes(r.workload.job.kind)) continue;
        const gpu = p.info.executor;
        if (p.info.local && gpu && gpu.kind !== 'cpu') {
          const group = local.get(gpu.adapter) ?? [];
          group.push(p.webgpu);
          local.set(gpu.adapter, group);
        } else targets.push(p.webgpu);
      }
    }
    // Loopback browser profiles may share one physical adapter. Include leases
    // draining after a mode change, even if their slot is no longer advertised.
    for (const [adapter, group] of local) {
      let draining = false;
      for (const p of this.peers.values()) {
        if (p.webgpu.outstanding && p.webgpu.adapter === adapter && !group.includes(p.webgpu)) {
          draining = true;
          break;
        }
      }
      if (draining) continue;
      if (group.length === 1) targets.push(group[0]);
      else if (!group.some(pool => pool.outstanding)) {
        const next = group.reduce((a, b) => a.lastLease <= b.lastLease ? a : b);
        shared.add(next);
        targets.push(next);
      }
    }
    const batches = new Map<Peer, Unit[]>();
    const now = this.clock();
    let skippedSpans = 0;
    for (const p of peers) p.connectedMs = p.previousConnectedMs + now - p.connectedAt;
    while (r.returned.length || r.next < r.workload.count) {
      const id = r.returned.at(-1) ?? r.next;
      let choices: Grain[];
      try {
        const plan = r.workload.plan;
        if (plan && !plan.ready(id)) break;
        const atomic = r.workload.unit(id);
        if (plan && atomic.cost === 0) {
          const span = plan.skip?.(id) ?? 1;
          if (!Number.isSafeInteger(span) || span < 1 || span > r.workload.count - id)
            throw new Error('Invalid zero-cost work span');
          let skipped = span;
          if (r.returned.length) {
            skipped = 1;
            while (skipped < span && r.returned.at(-skipped - 1) === id + skipped) skipped++;
            r.returned.length -= skipped;
          } else {
            r.next += skipped;
          }
          r.units += skipped;
          if (r.units === r.workload.count) {
            this.finalize(r, this.clock());
            break;
          }
          if (++skippedSpans === 1024) {
            this.requestPump();
            break;
          }
          continue;
        }
        choices = this.feasibleGrains(r, id, atomic);
      } catch (error) {
        this.workloadError(r, 'unit', error);
        return;
      }
      const atomic = choices[0];
      const remaining = r.workload.count - r.units;
      const decision = r.mode === 'elastic' ? chooseGrain(targets, choices, remaining) : null;
      const k =
        r.mode === 'elastic'
          ? (decision?.node ?? -1)
          : this.scheduler.choose(r.mode, peers, atomic.cost, atomic.bytes, remaining);
      if (k < 0) break;
      const grain = decision ? choices.find((q) => q.count === decision.count)! : atomic;
      const { count, cost, bytes } = grain;
      let input: string | undefined;
      try {
        input = r.workload.plan?.input(id, count);
        if (input !== undefined && (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > 256))
          throw new Error('Lease input must be at most 256 UTF-8 bytes');
      } catch (error) {
        this.workloadError(r, 'unit input', error);
        return;
      }
      if (r.returned.length) r.returned.length -= count;
      else r.next += count;
      const target = targets[k];
      const p = target instanceof Peer ? target : target.peer;
      const token = ++this.leaseSeq;
      const executor = target instanceof ExecutorPool ? target.kind : undefined;
      if (target instanceof ExecutorPool && target.kind === 'webgpu') {
        target.lastLease = token;
        const gpu = p.info.executor;
        target.adapter = p.info.local && gpu && gpu.kind !== 'cpu' ? gpu.adapter : undefined;
        if (shared.has(target)) targets.splice(k, 1);
      }
      if (executor) {
        p[executor].outstanding++;
        p[executor].outstandingCost += cost;
      }
      if (!p.outstanding) p.lastProgress = now;
      p.leases.set(id, { token, grain, executor, issued: now, seen: now, row: -1, active: false });
      p.outstandingCost += cost;
      p.outstandingBytes += bytes + HEADER;
      r.dispatches++;
      r.grain[count] = (r.grain[count] ?? 0) + 1;
      let batch = batches.get(p);
      if (!batch) {
        batch = [];
        batches.set(p, batch);
      }
      batch.push({
        task: id,
        lease: token,
        ...(executor && { executor }),
        ...(count === 1 ? {} : { count }),
        ...(input === undefined ? {} : { input }),
      });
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
    const { count, cost, bytes } = lease.grain;
    const timing = data.getUint32(16, true);
    const kind = (timing & RESULT_GPU_FLAG) !== 0 ? 'webgpu' : 'cpu';
    if (lease.executor && lease.executor !== kind) {
      this.drop(p, 4003, 'Unexpected result executor');
      return;
    }
    const received = this.clock();
    let valid: boolean;
    const payload = new DataView(data.buffer, data.byteOffset + HEADER, data.byteLength - HEADER);
    try {
      valid =
        payload.byteLength === bytes &&
        (count === 1
          ? r.workload.merge(task, payload, p.id)
          : r.workload.range!.merge(task, count, payload, p.id));
    } catch (error) {
      this.workloadError(r, 'result reduction', error);
      return;
    }
    if (!valid) {
      this.drop(p, 4003, 'Invalid workload result');
      return;
    }
    const now = this.clock(),
      ms = Math.max(0.01, (timing & RESULT_TIME_MASK) / 1000);
    const overhead = Math.max(0, received - lease.issued - ms);
    const pool = p[kind];
    pool.speed = smooth(pool.speed, cost / ms);
    pool.stats.leases++;
    pool.stats.samples += cost;
    pool.stats.units += count;
    pool.stats.computeMs += ms;
    pool.stats.leaseOverheadMs += overhead;
    p.lastProgress = now;
    p.speed = smooth(p.speed, cost / ms);
    p.finishLease(task, lease);
    p.units += count;
    p.samples += cost;
    if (kind === 'webgpu') p.gpuSamples += cost;
    p.sampleMeter.add(now, cost);
    r.units += count;
    r.completed += cost;
    r.computeMs += ms;
    r.leaseOverheadMs += overhead;
    if (r.units === r.workload.count) this.finalize(r, now);
    else this.requestPump();
  }
  private finalize(run: ActiveRun, now: number) {
    try {
      run.digest = run.workload.finish();
    } catch (error) {
      this.workloadError(run, 'finalization', error);
      return;
    }
    const end = this.clock();
    run.end = end;
    run.finalizeMs = end - now;
    run.paused = false;
    run.finalDevices = [...this.peers.values()].map((peer) => ({
      ...peer.view(end),
      executors: { cpu: { ...peer.cpu.stats }, webgpu: { ...peer.webgpu.stats } },
    }));
    this.onTerminal?.();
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
      executorAware: r.executorAware,
      paused: r.paused,
      restoredUnits: r.restoredUnits,
      restoredCost: r.restoredCost,
      checkpointError: r.checkpointError,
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
      reissuedCost: r.reissuedCost,
      dispatches: r.dispatches,
      grain: { ...r.grain },
      computeMs: r.computeMs,
      leaseOverheadMs: r.leaseOverheadMs,
      finalizeMs: r.finalizeMs,
      late: r.late,
      digest: r.digest,
      details,
      rosterChanged: r.rosterChanged,
    };
    return { devices, run };
  }
}
