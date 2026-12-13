import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseGrain, type GrainCandidate } from '../runtime/granularity.ts';

const choices = [1, 2, 4, 8, 16, 32, 64].map((count) => ({
  count,
  cost: count * 1_000,
  bytes: 100 + count * 750,
}));
const ready: GrainCandidate = {
  threads: 1,
  outstanding: 0,
  outstandingCost: 0,
  speed: 200,
  rtt: 2,
  bandwidth: 4096,
  failures: 0,
  connectedMs: 90_000,
};

test('grain length changes with measured compute, bandwidth and RTT', () => {
  const baseline = chooseGrain([ready], choices, 500)!;
  const slower = chooseGrain([{ ...ready, speed: 45 }], choices, 500)!;
  const narrow = chooseGrain([{ ...ready, bandwidth: 80 }], choices, 500)!;
  const highRtt = chooseGrain([{ ...ready, rtt: 80 }], choices, 500)!;
  assert.equal(baseline.count, 8);
  assert.equal(slower.count, 2);
  assert.equal(narrow.count, 4);
  assert.equal(highRtt.count, 16);
});

test('repeated recent failures shorten leases and incur a retry cost', () => {
  const decision = chooseGrain([{ ...ready, failures: 8, connectedMs: 2500 }], choices, 500)!;
  assert.equal(decision.count, 4);
  assert.ok(decision.riskMs > 0);
  assert.equal(chooseGrain([ready], choices, 500)?.riskMs, 0);
  const oldFailures = chooseGrain([{ ...ready, failures: 8 }], choices, 500)!;
  assert.ok(oldFailures.count > decision.count);
});

test('the policy uses actual lengths when grouped output can be shared or compressed', () => {
  const node = { ...ready, bandwidth: 150, rtt: 30 };
  const separate = choices.map((grain) => ({ ...grain, bytes: grain.count * 6_000 }));
  const shared = choices.map((grain) => ({ ...grain, bytes: 6_000 }));
  const onePerUnit = chooseGrain([node], separate, 500)!;
  const coalesced = chooseGrain([node], shared, 500)!;
  assert.equal(onePerUnit.count, 2);
  assert.equal(coalesced.count, 8);
});

test('queued result volume can change which node receives work', () => {
  const node = { ...ready, rtt: 120, outstanding: 1, outstandingCost: 8_000, outstandingBytes: 7_000 };
  const idle = { ...node, outstanding: 0, outstandingCost: 0, outstandingBytes: 0 };
  assert.equal(chooseGrain([node, idle], choices, 500)?.node, 1);
});

test('idle new peers calibrate once and calibrated peers handle a short tail first', () => {
  const newPeer = { ...ready, speed: null };
  const calibrating = { ...newPeer, outstanding: 1 };
  assert.equal(chooseGrain([newPeer, ready], choices, 500)?.node, 0);
  assert.equal(chooseGrain([newPeer, ready], choices, 500)?.count, 1);
  assert.equal(chooseGrain([calibrating, ready], choices, 500)?.node, 1);
  assert.equal(chooseGrain([newPeer, ready], choices, 2)?.node, 1);
  assert.equal(chooseGrain([newPeer, ready], choices, 2)?.count, 1);
});

test('a busy executor waits for a useful grain instead of locking itself into short leases', () => {
  const spatial = choices.map(({ count }) => ({ count, cost: count * 1024, bytes: 6144 }));
  const busy = { ...ready, speed: 2000, bandwidth: 32768, rtt: 1.5, outstanding: 1, outstandingCost: 4096 };
  assert.equal(chooseGrain([busy], spatial, 1024)?.count, 8);
  const routed = { ...busy, prefetchFullGrain: true };
  assert.equal(chooseGrain([routed], spatial, 1024), null);
  assert.equal(chooseGrain([{ ...routed, outstanding: 0, outstandingCost: 0 }], spatial, 1024)?.count, 64);
  assert.equal(chooseGrain([{ ...routed, rtt: 40 }], spatial, 1024)?.count, 64);
  assert.equal(chooseGrain([routed, ready], spatial, 1024)?.node, 1);
});

test('an idle peer can take one slow unit and network prefetch is bounded at the tail', () => {
  const verySlow = { ...ready, speed: 0.01, bandwidth: 1 };
  assert.equal(chooseGrain([verySlow], choices, 500)?.count, 1);
  const busy = { ...ready, rtt: 100, outstanding: 1, outstandingCost: 2_000 };
  assert.ok(chooseGrain([busy], choices, 500));
  assert.equal(chooseGrain([busy], choices, 2), null);
  assert.equal(chooseGrain([busy], [], 500), null);
  assert.equal(chooseGrain([], choices, 500), null);
});
