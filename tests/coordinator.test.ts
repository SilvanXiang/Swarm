import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Coordinator, type Link, type Peer } from '../runtime/coordinator.ts';
import { HEADER, MAGIC, type ServerMessage, type Unit } from '../runtime/protocol.ts';
import { Scheduler, type Candidate } from '../runtime/scheduler.ts';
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

  send(message: ServerMessage) {
    if (message.type === 'work') this.batches.push(...message.units);
    if (message.type === 'cancel') this.cancels++;
  }

  take(): Unit[] {
    return this.batches.splice(0);
  }

  close(code: number) {
    this.closes.push(code);
  }
}

function connect(coordinator: Coordinator, identity: string, threads = 1) {
  const link = new Wire();
  const peer = coordinator.join({
    identity,
    name: identity,
    host: identity === 'host',
    threads,
    agent: 'test',
    kernels: [KIND],
  }, link);
  return { peer, link };
}

function packet(run: number, unit: Unit, value: number) {
  const view = new DataView(new ArrayBuffer(HEADER + 4));
  for (const [i, word] of [MAGIC, run, unit.task, unit.lease, 1000, value].entries()) {
    view.setUint32(i * 4, word, true);
  }
  return view;
}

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
  assert.deepEqual(replacement.map(unit => unit.task).sort(), abandoned.map(unit => unit.task).sort());
  for (const stale of abandoned) {
    assert.notEqual(stale.lease, replacement.find(unit => unit.task === stale.task)?.lease);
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
    coordinator.progress(peer, [{ ...stalled, row: 1 }, { ...progressing, row }]);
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
  assert.deepEqual(coordinator.state().devices.map((device) => device.assigned), [0, 0]);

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
    threads: 1, outstanding: 0, outstandingCost: 0, speed: 100, rtt: 4, bandwidth: 200,
  };
  const slowerCpu: Candidate = { ...slowLink, speed: 80, rtt: 1, bandwidth: 5000 };
  assert.equal(scheduler.choose('adaptive', [slowLink, slowerCpu], 1000, 3072, 50), 1);
  assert.equal(scheduler.choose('adaptive', [slowLink, slowerCpu], 1000, 4, 50), 0);
  assert.equal(scheduler.choose('round-robin', [slowLink, slowerCpu], 1000, 3072, 50), 0);
  assert.equal(scheduler.choose('round-robin', [slowLink, slowerCpu], 1000, 3072, 50), 1);
});
