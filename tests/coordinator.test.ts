import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Coordinator, type Link, type Peer } from '../runtime/coordinator.ts';
import { HEADER, MAGIC, type ComputeMode, type ServerMessage, type Unit } from '../runtime/protocol.ts';
import { Scheduler, type Candidate } from '../runtime/scheduler.ts';
import { RESULT_GPU_FLAG } from '../runtime/wire.ts';
import type { Workload } from '../runtime/workload.ts';

const KIND = 'test-accumulator';
const CHUNK = 1000;

function createWorkload(totalCost: number): Workload {
  let sum = 0;
  const unit = (index: number) => ({ cost: Math.min(CHUNK, totalCost - index * CHUNK), bytes: 4 });
  return {
    job: { kind: KIND, params: {} },
    count: Math.ceil(totalCost / CHUNK),
    totalCost,
    unit,
    merge(index, payload) {
      const value = payload.getUint32(0, true);
      if (value > unit(index).cost) return false;
      sum += value;
      return true;
    },
    finish: () => String(sum),
    details: () => ({ sum }),
  };
}

class Wire implements Link {
  batches: Unit[] = [];
  closes: number[] = [];
  cancels = 0;
  modes: ComputeMode[] = [];

  send(message: ServerMessage) {
    if (message.type === 'work') this.batches.push(...message.units);
    if (message.type === 'cancel') this.cancels++;
    if (message.type === 'compute-mode') this.modes.push(message.mode);
  }

  take(): Unit[] {
    return this.batches.splice(0);
  }

  close(code: number) {
    this.closes.push(code);
  }
}

function connect(coordinator: Coordinator, identity: string, threads = 1, computeModes?: ComputeMode[]) {
  const link = new Wire();
  const peer = coordinator.join(
    {
      identity,
      name: identity,
      host: identity === 'host',
      threads,
      agent: 'test',
      kernels: [KIND],
      computeModes,
      computeMode: computeModes ? 'cpu' : undefined,
    },
    link,
  );
  return { peer, link };
}

function packet(run: number, unit: Unit, value: number, ms = 1) {
  const view = new DataView(new ArrayBuffer(HEADER + 4));
  const timing = (unit.executor === 'webgpu' ? RESULT_GPU_FLAG : 0) | (ms * 1000);
  for (const [i, word] of [MAGIC, run, unit.task, unit.lease, timing, value].entries()) {
    view.setUint32(i * 4, word, true);
  }
  return view;
}

test('Elastic calibrates CPU and GPU independently in either speed order on one network link', () => {
  for (const fast of ['cpu', 'webgpu']) {
    const coordinator = new Coordinator();
    const { peer, link } = connect(coordinator, 'host', 4, ['cpu', 'device']);
    peer.info.gpuKinds = [KIND];
    const workload = createWorkload(256 * CHUNK);
    const id = coordinator.start({
      ...workload,
      range: {
        maxUnits: () => 32,
        measure: (_, count) => ({ bytes: 4, cost: count * CHUNK }),
        merge: (first, _, data, device) => workload.merge(first, data, device),
      },
    }, 'elastic', 'all', true);
    coordinator.pump();
    const probe = link.take();
    assert.deepEqual(probe.map(u => u.executor), ['cpu', 'webgpu']);
    assert.equal(peer.cpu.outstandingBytes, 2 * (HEADER + 4));
    assert.equal(peer.webgpu.outstandingBytes, peer.cpu.outstandingBytes);
    for (const unit of probe) coordinator.result(peer, packet(id, unit, 1, unit.executor === fast ? 2 : 50));
    coordinator.pump();
    const batch = link.take();
    assert.equal(batch.length, 4);
    for (const unit of batch) assert.equal(unit.count ?? 1, unit.executor === fast ? 32 : 1);
    assert.equal(peer.webgpu.outstanding, 1);
    assert.equal(peer.cpu.outstanding, 3);
    assert.equal(coordinator.state().devices.length, 1);
    coordinator.stop(id);
    assert.equal(peer.webgpu.outstandingCost + peer.cpu.outstandingCost, 0);
  }
});

test('a delayed GPU can join, release work and drain without losing or double-counting a sample', () => {
  let now = 0;
  const coordinator = new Coordinator(() => now);
  const { peer, link } = connect(coordinator, 'host', 1, ['cpu', 'device']);
  peer.info.gpuKinds = [];
  const id = coordinator.start(createWorkload(CHUNK * 8), 'elastic', 'all', true);
  coordinator.pump();
  const [cpu] = link.take();
  assert.equal(cpu.executor, 'cpu');
  coordinator.updateCompute(peer, { threads: 2, kernels: [KIND], gpuKinds: [KIND], computeMode: 'device' });
  coordinator.pump();
  const [gpu] = link.take();
  assert.equal(gpu.executor, 'webgpu');
  now = 20;
  coordinator.result(peer, packet(id, gpu, 1, 15));
  coordinator.pump();
  const [queued] = link.take();
  assert.equal(queued.executor, 'webgpu');
  coordinator.updateCompute(peer, { threads: 1, kernels: [KIND], gpuKinds: [], computeMode: 'cpu' });
  coordinator.release(peer, id, queued.task, queued.lease);
  coordinator.result(peer, packet(id, cpu, 1, 12));
  for (let i = 0; i < 6; i++) {
    coordinator.pump();
    const [unit] = link.take();
    assert.equal(unit.executor, 'cpu');
    if (!i) {
      assert.equal(unit.task, queued.task);
      assert.notEqual(unit.lease, queued.lease);
      coordinator.result(peer, packet(id, queued, 999));
    }
    now += 14;
    coordinator.result(peer, packet(id, unit, 1, 10));
  }
  const { run } = coordinator.state();
  assert.equal(run!.digest, '8');
  assert.equal(run!.completed, CHUNK * 8);
  assert.equal(run!.reissued, 1);
  assert.equal(run!.late, 1);
  assert.equal(run!.leaseOverheadMs, 5 + 8 + 6 * 4);
  const report = coordinator.run!.finalDevices![0];
  assert.equal(report.executors!.cpu.samples, 7 * CHUNK);
  assert.deepEqual(report.executors!.webgpu, {
    samples: CHUNK, leases: 1, units: 1, reissued: 1, computeMs: 15, leaseOverheadMs: 5,
  });
  assert.equal(report.executors!.cpu.computeMs + report.executors!.webgpu.computeMs, run!.computeMs);
});

test('matching loopback GPUs rotate exclusive leases while CPUs and remote GPUs remain independent', () => {
  const coordinator = new Coordinator();
  const [a, b, remote, other] = ['host', 'tab', 'phone', 'different'].map(name => {
    const client = connect(coordinator, name, 2, ['device', 'cpu']);
    client.peer.info.local = name !== 'phone';
    client.peer.info.executor = { kind: 'hybrid', adapter: name === 'different' ? 'B' : 'A', software: false };
    client.peer.info.gpuKinds = [KIND];
    client.peer.rtt = 100;
    return client;
  });
  const id = coordinator.start(createWorkload(100 * CHUNK), 'elastic', 'all', true);
  coordinator.pump();
  const leases = a.link.take();
  assert.deepEqual(leases.map(x => x.executor), ['cpu', 'webgpu']);
  assert.deepEqual(b.link.take().map(x => x.executor), ['cpu']);
  for (const client of [remote, other])
    assert.ok(client.link.take().some(u => u.executor === 'webgpu'));
  coordinator.result(a.peer, packet(id, leases[1], 1));
  coordinator.pump();
  const [second] = b.link.take();
  assert.equal(second.executor, 'webgpu');
  coordinator.updateCompute(b.peer, { threads: 1, kernels: [KIND], gpuKinds: [], executor: { kind: 'cpu' } });
  coordinator.pump();
  assert.equal(a.peer.webgpu.outstanding, 0);
  coordinator.release(b.peer, id, second.task, second.lease);
  coordinator.pump();
  assert.ok(a.peer.webgpu.outstanding > 0);
  coordinator.stop(id);
});

test('a wrong executor flag is rejected before reducing the result', () => {
  const coordinator = new Coordinator();
  const { peer, link } = connect(coordinator, 'host', 1, ['cpu']);
  peer.info.gpuKinds = [];
  const workload = createWorkload(CHUNK);
  const id = coordinator.start(workload, 'elastic', 'all', true);
  coordinator.pump();
  const [unit] = link.take();
  coordinator.result(peer, packet(id, { ...unit, executor: 'webgpu' }, 5));
  assert.equal(workload.details().sum, 0);
  assert.deepEqual(link.closes, [4003]);
  assert.equal(coordinator.state().run!.reissued, 1);
  coordinator.stop(id);
});

test('legacy peers, default mode and CPU-only kernels keep their dispatch contract', () => {
  for (const aware of [false, true]) {
    for (const gpuKinds of [undefined, ['another-kind']]) {
      const coordinator = new Coordinator();
      const { peer, link } = connect(coordinator, 'host', 2, ['cpu', 'device']);
      peer.info.gpuKinds = gpuKinds;
      peer.info.kernels = [KIND, 'another-kind'];
      const id = coordinator.start(createWorkload(CHUNK * 8), 'elastic', 'all', aware);
      coordinator.pump();
      const units = link.take();
      assert.equal(units.length, 1);
      if (aware && gpuKinds) assert.equal(units[0].executor, 'cpu');
      else assert.equal('executor' in units[0], false);
      coordinator.stop(id);
    }
  }
});

test('a planned run waits for a prerequisite, resolves a skip span, and transports lease input', () => {
  const coordinator = new Coordinator();
  const host = connect(coordinator, 'host');
  const count = 8192;
  const input = 'é'.repeat(128);
  let measured = 0;
  let sum = 0;
  const run = coordinator.start(
    {
      job: { kind: KIND, params: {} },
      count,
      totalCost: count,
      plan: {
        ready: (index) => index === 0 || sum > 0,
        skip: (index) => count - index - 1,
        input: (index) => index ? input : undefined,
      },
      unit(index) {
        measured++;
        return { cost: index === 0 || index === count - 1 ? 1 : 0, bytes: 4 };
      },
      merge(_index, data) {
        sum += data.getUint32(0, true);
        return true;
      },
      finish: () => String(sum),
      details: () => ({}),
    },
    'round-robin',
    'all',
  );
  coordinator.pump();
  const first = host.link.take();
  assert.equal(first.length, 1);
  assert.equal(first[0].task, 0);
  assert.equal('input' in first[0], false);
  assert.equal(measured, 1);
  coordinator.result(host.peer, packet(run, first[0], 2));
  coordinator.pump();
  const last = host.link.take();
  assert.equal(last.length, 1);
  assert.equal(last[0].task, count - 1);
  assert.equal(last[0].input, input);
  assert.equal(measured, 3);
  coordinator.result(host.peer, packet(run, last[0], 3));
  assert.equal(coordinator.state().run?.finished, true);
  assert.equal(coordinator.state().run?.completed, 2);
  assert.equal(coordinator.state().run?.units, count);
  assert.equal(coordinator.state().run?.digest, '5');
});

test('invalid plan metadata ends the run without dispatching a lease', () => {
  const cases = [
    {
      cost: 0,
      plan: { ready: () => true, input: () => undefined, skip: () => 2 },
      error: /Invalid zero-cost work span/,
    },
    {
      cost: 1,
      plan: { ready: () => true, input: () => 'é'.repeat(129) },
      error: /at most 256 UTF-8 bytes/,
    },
  ];
  for (const { cost, plan, error } of cases) {
    const coordinator = new Coordinator();
    const host = connect(coordinator, 'host');
    coordinator.start({
      ...createWorkload(1),
      plan,
      unit: () => ({ cost, bytes: 4 }),
    }, 'round-robin', 'all');
    coordinator.pump();
    assert.equal(coordinator.state().run?.finished, true);
    assert.match(coordinator.state().run?.error ?? '', error);
    assert.deepEqual(host.link.take(), []);
  }
});

test('an online device changes compute capacity and selectively returns a lease', () => {
  const runtime = new Coordinator(() => 0);
  const host = connect(runtime, 'host', 2, ['cpu', 'device', 'webgpu']);
  const guest = connect(runtime, 'guest');
  const run = runtime.start(createWorkload(8 * CHUNK), 'round-robin', 'all');
  runtime.pump();
  const [failed, draining] = host.link.take();
  const pending = host.peer.outstanding;
  assert.equal(runtime.setComputeMode(host.peer.id, 'webgpu'), true);
  assert.equal(runtime.setComputeMode(guest.peer.id, 'webgpu'), false);
  assert.deepEqual(host.link.modes, ['webgpu']);
  assert.equal(host.peer.info.computeMode, 'cpu');

  runtime.updateCompute(host.peer, { threads: 0, kernels: [], computeMode: 'webgpu' });
  runtime.release(host.peer, run, failed.task, failed.lease + 1);
  assert.equal(host.peer.outstanding, pending);
  runtime.release(host.peer, run, failed.task, failed.lease);
  runtime.result(host.peer, packet(run, failed, 1));
  runtime.result(host.peer, packet(run, draining, 1));
  assert.equal(host.peer.outstanding, pending - 2);
  assert.equal(host.peer.reissued, 1);
  assert.equal(host.peer.samples, CHUNK);
  assert.equal(host.peer.link, host.link);
  assert.equal(runtime.state().run!.late, 1);

  for (const unit of guest.link.take()) runtime.result(guest.peer, packet(run, unit, 1));
  runtime.pump();
  const replacement = guest.link.take().find((unit) => unit.task === failed.task);
  assert.ok(replacement);
  assert.notEqual(replacement.lease, failed.lease);
  assert.deepEqual(host.link.take(), []);
});

test('snapshot coverage includes revoked and live ranges, omits skipped work, and restores before peers join', () => {
  const runtime = new Coordinator(() => 0);
  const origin = connect(runtime, 'host', 3);
  const work = createWorkload(CHUNK * 128);
  const workload: Workload = {
    ...work,
    plan: { ready: () => true, input: () => undefined, skip: () => 12 },
    unit: (i) => i < 12 ? { cost: 0, bytes: 0 } : work.unit(i),
    range: {
      maxUnits: () => 8,
      measure: (_, count) => ({ cost: count * CHUNK, bytes: 4 }),
      merge: () => true,
    },
  };
  const id = runtime.start(workload, 'elastic', 'all');
  origin.peer.speed = 200;
  runtime.pump();
  const [a, b, c] = origin.link.take();
  assert.equal(a.count, 8);
  runtime.pause(id, true);
  runtime.release(origin.peer, id, a.task, a.lease);
  runtime.result(origin.peer, packet(id, b, 1));
  const snapshot = runtime.capture(id);
  assert.equal(snapshot.units, 20);
  assert.equal(snapshot.completed, CHUNK * 8);
  assert.deepEqual(snapshot.pending, [a, c].flatMap(x => Array.from({ length: 8 }, (_, i) => x.task + i)));
  const restart = new Coordinator(() => 0);
  const next = restart.start(workload, 'round-robin', 'all', false, snapshot);
  const worker = connect(restart, 'host', 2);
  const accepted = new Set<number>();
  for (let i = 0; i < 32 && !restart.state().run?.finished; i++) {
    restart.pump();
    for (const unit of worker.link.take()) {
      assert.ok(unit.task >= 12 && (unit.task < b.task || unit.task >= c.task));
      assert.ok(!accepted.has(unit.task));
      accepted.add(unit.task);
      restart.result(worker.peer, packet(next, unit, 1));
    }
  }
  assert.equal(accepted.size, 108);
  assert.equal(restart.state().run!.units, 128);
  assert.equal(restart.state().run!.completed, 116 * CHUNK);
});

test('a revoked variable range is resized without losing or crediting an atom twice', () => {
  const runtime = new Coordinator(() => 0);
  const host = connect(runtime, 'host');
  const guest = connect(runtime, 'guest');
  const work = createWorkload(80 * CHUNK);
  const credited = new Set<number>();
  const accept = (first: number, count: number, value: DataView) => {
    if (value.getUint32(0, true) !== count * CHUNK) return false;
    for (let offset = 0; offset < count; offset++) {
      assert.ok(!credited.has(first + offset));
      credited.add(first + offset);
    }
    return true;
  };
  const id = runtime.start(
    {
      ...work,
      merge: (first, data) => accept(first, 1, data),
      range: {
        maxUnits: () => 16,
        measure: (_first, count) => ({ cost: count * CHUNK, bytes: 4 }),
        merge: accept,
      },
      finish: () => String(credited.size),
    },
    'elastic',
    'all',
  );
  host.peer.speed = 1;
  guest.peer.speed = 500;
  runtime.pump();
  const stale = guest.link.take()[0];
  const lost = stale.count!;
  assert.ok(lost > 1, 'the guest must actually hold a variable-size lease');
  runtime.drop(guest.peer, 4001, 'Test timeout');
  assert.equal(runtime.state().run!.reissuedCost, lost * CHUNK);
  runtime.result(guest.peer, packet(id, stale, lost * CHUNK));
  assert.equal(credited.size, 0);
  const [outstanding] = host.link.take();
  runtime.result(host.peer, packet(id, outstanding, CHUNK));
  runtime.pump();
  let resized = false;
  for (let turn = 0; turn < 100 && !runtime.state().run!.finished; turn++) {
    for (const lease of host.link.take()) {
      const count = lease.count ?? 1;
      if (lease.task === stale.task) {
        assert.notEqual(lease.lease, stale.lease);
        resized = count < lost;
      }
      runtime.result(host.peer, packet(id, lease, count * CHUNK));
    }
    runtime.pump();
  }
  const run = runtime.state().run!;
  assert.ok(resized);
  assert.equal(run.digest, '80');
  assert.equal(run.units, 80);
  assert.equal(run.completed, 80 * CHUNK);
  assert.equal(run.reissued, lost);
  assert.ok(run.dispatches < run.totalUnits);
});

test('a revoked lease and a duplicate packet contribute zero work after reassignment', () => {
  const coordinator = new Coordinator();
  const host = connect(coordinator, 'host');
  const guest = connect(coordinator, 'guest');
  const workload = createWorkload(CHUNK * 4 + 17);
  const id = coordinator.start(workload, 'round-robin', 'all');
  coordinator.pump();
  const owned = host.link.take();
  const abandoned = guest.link.take();
  assert.equal(owned.length, 2);
  assert.equal(abandoned.length, 2);

  coordinator.result(host.peer, packet(id, owned[0], 1));
  coordinator.result(host.peer, packet(id, owned[0], 999));
  coordinator.drop(guest.peer);
  coordinator.result(host.peer, packet(id, owned[1], 1));
  coordinator.pump();
  const replacement = host.link.take();
  assert.deepEqual(
    replacement.map((unit) => unit.task).sort(),
    abandoned.map((unit) => unit.task).sort(),
  );
  for (const stale of abandoned) {
    assert.notEqual(stale.lease, replacement.find((unit) => unit.task === stale.task)?.lease);
    coordinator.result(host.peer, packet(id, stale, 999));
  }
  for (const unit of replacement) coordinator.result(host.peer, packet(id, unit, 1));
  coordinator.pump();
  for (const unit of host.link.take()) coordinator.result(host.peer, packet(id, unit, 1));

  const run = coordinator.state().run!;
  assert.equal(run.id, id);
  assert.equal(run.finished, true);
  assert.equal(run.completed, workload.totalCost);
  assert.equal(run.units, workload.count);
  assert.equal(run.reissued, 2);
  assert.equal(run.late, 3);
  assert.equal(workload.details().sum, 5);
  assert.equal(run.digest, '5');
});

test('a malformed result returns its lease without changing the reducer', () => {
  const coordinator = new Coordinator();
  const host = connect(coordinator, 'host');
  const guest = connect(coordinator, 'guest');
  const workload = createWorkload(CHUNK * 4);
  const id = coordinator.start(workload, 'round-robin', 'all');
  coordinator.pump();
  const [unit] = guest.link.take();
  coordinator.result(guest.peer, packet(id, unit, CHUNK + 1));
  assert.deepEqual(guest.link.closes, [4003]);
  assert.equal(workload.details().sum, 0);
  assert.equal(coordinator.state().run!.reissued, 2);
  assert.equal(host.peer.outstanding, 2);
});

test('heartbeat loss revokes leases at six seconds and a returning device keeps its ID', () => {
  let now = 0;
  const coordinator = new Coordinator(() => now);
  const host = connect(coordinator, 'host');
  const guest = connect(coordinator, 'guest');
  coordinator.start(createWorkload(CHUNK * 8), 'adaptive', 'all');
  coordinator.pump();
  assert.equal(guest.peer.outstanding, 1);

  now = 5999;
  host.peer.lastSeen = now;
  coordinator.tick();
  assert.deepEqual(guest.link.closes, []);
  now = 6000;
  coordinator.tick();
  assert.deepEqual(guest.link.closes, [4001]);
  assert.equal(coordinator.state().run!.reissued, 1);
  assert.equal(guest.peer.outstanding, 0);
  const returned = connect(coordinator, 'guest');
  assert.equal(returned.peer.id, guest.peer.id);
  coordinator.pump();
  assert.equal(returned.link.take().length, 1);
  assert.equal(coordinator.state().run!.rosterChanged, true);
});

test('completion, cancellation and failure notify subscribers with the terminal state immediately', () => {
  const coordinator = new Coordinator();
  const { peer, link } = connect(coordinator, 'host');
  const endings: string[] = [];
  coordinator.onTerminal = () => {
    const run = coordinator.state().run!;
    assert.ok(run.finished);
    endings.push(run.stopped ? 'stopped' : run.error ? 'failed' : run.digest!);
  };
  const id = coordinator.start(createWorkload(CHUNK), 'elastic', 'all');
  coordinator.pump();
  coordinator.result(peer, packet(id, link.take()[0], 7));
  coordinator.stop(id);
  const second = coordinator.start(createWorkload(CHUNK), 'elastic', 'all');
  coordinator.stop(second);
  coordinator.stop(second);
  coordinator.start({ ...createWorkload(CHUNK), unit() { throw new Error('broken'); } }, 'elastic', 'all');
  coordinator.pump();
  assert.deepEqual(endings, ['7', 'stopped', 'failed']);
});

test('an open connection with a stalled task causes reassignment', () => {
  let now = 0;
  const coordinator = new Coordinator(() => now);
  const { peer, link } = connect(coordinator, 'host', 2);
  coordinator.start(createWorkload(CHUNK * 8), 'round-robin', 'all');
  coordinator.pump();
  const [stalled, progressing] = link.take();
  function heartbeat(peer: Peer, time: number, row: number) {
    now = time;
    peer.lastSeen = now;
    coordinator.progress(peer, [
      { ...stalled, row: 1 },
      { ...progressing, row },
    ]);
    coordinator.tick();
  }
  heartbeat(peer, 0, 1);
  heartbeat(peer, 19999, 4);
  assert.notEqual(peer.link, null);
  heartbeat(peer, 20000, 5);
  assert.deepEqual(link.closes, [4002]);
  assert.equal(coordinator.state().run!.reissued, 4);
});

test('a reducer failure releases both peers and ignores packets from the failed run', () => {
  const coordinator = new Coordinator();
  const host = connect(coordinator, 'host');
  const guest = connect(coordinator, 'guest');
  const failing: Workload = {
    ...createWorkload(CHUNK * 2),
    merge() {
      throw new Error('fixture reduction failed');
    },
  };
  const failedId = coordinator.start(failing, 'round-robin', 'all');
  coordinator.pump();
  const [hostUnit] = host.link.take();
  const [guestUnit] = guest.link.take();
  coordinator.result(host.peer, packet(failedId, hostUnit, 1));
  coordinator.result(guest.peer, packet(failedId, guestUnit, 1));
  const failed = coordinator.state().run!;
  assert.equal(failed.finished, true);
  assert.match(failed.error!, /Workload result reduction: fixture reduction failed/);
  assert.equal(failed.completed, 0);
  assert.equal(failed.digest, null);
  assert.equal(host.link.cancels, 1);
  assert.equal(guest.link.cancels, 1);
  assert.deepEqual(
    coordinator.state().devices.map((device) => device.assigned),
    [0, 0],
  );

  const recoveredId = coordinator.start(createWorkload(CHUNK), 'round-robin', 'all');
  coordinator.pump();
  const [replacement] = host.link.take();
  coordinator.result(host.peer, packet(failedId, hostUnit, 900));
  coordinator.result(guest.peer, packet(failedId, guestUnit, 900));
  coordinator.result(host.peer, packet(recoveredId, replacement, 3));
  const recovered = coordinator.state().run!;
  assert.equal(recovered.error, null);
  assert.equal(recovered.digest, '3');
  assert.equal(recovered.completed, CHUNK);
});

test('stop cancels the current leases and permits a new run on the same devices', () => {
  const coordinator = new Coordinator();
  const { peer, link } = connect(coordinator, 'host');
  const id = coordinator.start(createWorkload(CHUNK * 2), 'round-robin', 'all');
  coordinator.pump();
  const [pending] = link.take();
  coordinator.progress(peer, [{ ...pending, row: 1 }]);
  assert.equal(coordinator.stop(id + 1), false);
  assert.equal(link.cancels, 0);
  assert.equal(coordinator.stop(id), true);
  assert.equal(coordinator.stop(id), true);
  assert.equal(link.cancels, 1);
  assert.deepEqual(link.closes, []);
  coordinator.result(peer, packet(id, pending, 1));
  const stopped = coordinator.state().run!;
  assert.equal(stopped.finished, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.completed, 0);
  assert.equal(peer.outstanding, 0);
  assert.equal(peer.active, 0);

  const next = coordinator.start(createWorkload(CHUNK), 'adaptive', 'all');
  coordinator.pump();
  const [task] = link.take();
  assert.equal(coordinator.stop(id), false);
  coordinator.result(peer, packet(next, task, 8));
  assert.equal(coordinator.state().run!.digest, '8');
});

test('adaptive selection accounts for compute and wire time', () => {
  const scheduler = new Scheduler();
  const slowLink: Candidate = {
    threads: 1,
    outstanding: 0,
    outstandingCost: 0,
    speed: 100,
    rtt: 4,
    bandwidth: 200,
  };
  const slowerCpu: Candidate = { ...slowLink, speed: 80, rtt: 1, bandwidth: 5000 };
  assert.equal(scheduler.choose('adaptive', [slowLink, slowerCpu], 1000, 3072, 50), 1);
  assert.equal(scheduler.choose('adaptive', [slowLink, slowerCpu], 1000, 4, 50), 0);
  assert.equal(scheduler.choose('round-robin', [slowLink, slowerCpu], 1000, 3072, 50), 0);
  assert.equal(scheduler.choose('round-robin', [slowLink, slowerCpu], 1000, 3072, 50), 1);
});
