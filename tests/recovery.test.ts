import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { HEADER, MAGIC, PROTOCOL, type Unit } from '../runtime/protocol.ts';
import { createCluster, defineWorkload, type Cluster } from '../sdk/index.ts';
import { loadSnapshot, saveSnapshot } from '../sdk/checkpoint.ts';

const kind = 'recovery/v1';
const defaults = { count: 12 };
function createTestCluster(version = '1', file = '../LICENSE') {
  return createCluster({ bind: '127.0.0.1', port: 0, workloads: [defineWorkload({
    kind, label: 'Recovery', defaults, workerFile: new URL('../runtime/wire.ts', import.meta.url),
    workerAssets: [new URL(file, import.meta.url)],
    create(params) {
      const count = Number(params.count);
      const values = new Uint8Array(count);
      return {
        job: { kind, params: { size: count } }, count, totalCost: count,
        unit: () => ({ cost: 1, bytes: 1 }),
        merge(index, payload) {
          assert.equal(values[index], 0, 'Duplicate acceptance');
          values[index] = payload.getUint8(0);
          return true;
        },
        checkpoint: {
          version,
          save: () => [values, new Uint8Array([123])],
          restore([data, marker]) {
            assert.equal(marker[0], 123);
            assert.equal(data.length, values.length);
            values.set(data);
          },
        },
        details: () => ({ done: values.filter(v => v > 0).length }),
        finish: () => values.join(','),
      };
    },
  })] });
}

async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await wait(5);
  }
  assert.fail('Timed out waiting for the next coordinator state');
}

async function joinWorker(cluster: Cluster) {
  const url = new URL(cluster.invites()[0].url);
  const socket = new WebSocket('ws://' + url.host + '/socket');
  const queue: Unit[] = [];
  socket.on('message', data => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'cancel') queue.length = 0;
    if (msg.type === 'work') queue.push(...msg.units);
  });
  await once(socket, 'open');
  socket.send(JSON.stringify({
    type: 'hello', protocol: PROTOCOL, name: 'worker', token: url.hash.slice(1),
    identity: 'a'.repeat(32), threads: 2, agent: 'test', kernels: [kind],
  }));
  await until(() => cluster.state().devices.some(d => d.online));
  return {
    queue,
    finish(unit: Unit) {
      const packet = Buffer.alloc(HEADER + 1);
      [MAGIC, cluster.state().run!.id, unit.task, unit.lease, 1000].forEach((n, i) => packet.writeUInt32LE(n, i * 4));
      packet[HEADER] = unit.task + 1;
      socket.send(packet);
    },
  };
}

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-recovery-'));
  t.after(async () => {
    for (const file of await readdir(dir)) await rm(join(dir, file));
    await rmdir(dir);
  });
  return dir;
}

test('restart resumes holes and untouched units, with new worker credits and no stale lease state', async t => {
  const path = join(await directory(t), 'partial.swarm');
  const source = await createTestCluster();
  t.after(() => source.close());
  const first = await joinWorker(source);
  const id = source.start(kind, {}, { mode: 'round-robin' });
  await until(() => first.queue.length === 4);
  assert.equal(source.pause(id + 1), false);
  assert.equal(source.pause(id), true);
  first.finish(first.queue[2]);
  first.finish(first.queue[0]);
  await until(() => source.state().run!.units === 2);
  assert.equal(first.queue.length, 4, 'Paused dispatch accepted outstanding work without refilling');
  const writing = source.checkpoint(id, path);
  await assert.rejects(source.checkpoint(id, path), /busy/);
  first.finish(first.queue[1]);
  await writing;
  await until(() => source.state().run!.units === 3);
  const saved = await loadSnapshot(path);
  assert.deepEqual(saved.progress, { next: 4, units: 2, completed: 2, pending: [1, 3] });
  assert.deepEqual([...saved.parts[0].subarray(0, 4)], [1, 0, 3, 0]);
  assert.equal(source.resume(id), true);
  await until(() => first.queue.length > 4);
  await source.close();

  const restart = await createTestCluster();
  t.after(() => restart.close());
  const restoring = restart.restore(path);
  assert.throws(() => restart.start(kind), /loading/);
  const restored = await restoring;
  assert.equal(restart.state().run!.completed, 2);
  assert.equal(restart.state().run!.details.done, 2);
  await assert.rejects(restart.restore(path), /idle/);
  const worker = await joinWorker(restart);
  await until(() => worker.queue.length === 4);
  assert.deepEqual(worker.queue.map(unit => unit.task), [1, 3, 4, 5]);
  for (let i = 0; i < 10; i++) {
    await until(() => worker.queue.length > i);
    worker.finish(worker.queue[i]);
  }
  await until(() => !!restart.report());
  const { run, devices } = restart.report()!;
  assert.equal(run.digest, '1,2,3,4,5,6,7,8,9,10,11,12');
  assert.equal(run.restoredCost, 2);
  assert.equal(run.restoredUnits, 2);
  assert.equal(run.completed, 12);
  assert.equal(run.reissued, 0);
  assert.equal(devices[0].samples, 10);
  assert.equal(restart.pause(restored), false);
  await restart.checkpoint(restored, path);
  await restart.close();
  const complete = await createTestCluster();
  t.after(() => complete.close());
  await complete.restore(path);
  await until(() => !!complete.report());
  assert.equal(complete.report()!.run.digest, run.digest);
  assert.equal(complete.report()!.run.dispatches, 0);
  assert.deepEqual(complete.report()!.devices, []);
});

test('automatic checkpoints stop on storage error, preserve unrelated files and can be saved manually', async t => {
  const dir = await directory(t);
  const path = join(dir, 'existing.txt');
  await writeFile(path, 'user data');
  const cluster = await createTestCluster();
  t.after(() => cluster.close());
  const worker = await joinWorker(cluster);
  const id = cluster.start(kind, {}, { checkpoint: { path, everyMs: 10 } });
  await until(() => worker.queue.length > 0);
  worker.finish(worker.queue[0]);
  await until(() => !!cluster.state().run?.checkpointError);
  assert.equal(await readFile(path, 'utf8'), 'user data');
  assert.equal(cluster.state().run!.error, null);
  const manual = join(dir, 'manual.swarm');
  await cluster.checkpoint(id, manual);
  assert.equal(cluster.state().run!.checkpointError, undefined);
  assert.equal(cluster.stop(id), true);
  await assert.rejects(cluster.checkpoint(id, manual), /matching/);
  await until(() => worker.queue.length === 0);
  const next = cluster.start(kind, {}, { checkpoint: { path: manual, everyMs: 10 }, mode: 'round-robin' });
  await until(() => worker.queue.length === 4);
  worker.finish(worker.queue.at(-1)!);
  worker.finish(worker.queue.at(-2)!);
  await until(() => cluster.state().run!.units === 2);
  for (let i = 0; i < 100 && (await loadSnapshot(manual)).progress.units !== 2; i++) await wait(10);
  assert.equal((await loadSnapshot(manual)).progress.units, 2);
  assert.equal(cluster.stop(next), true);
  assert.deepEqual((await readdir(dir)).sort(), ['existing.txt', 'manual.swarm']);
});

test('wrong version, tampering, truncation, duplicate holes, changed assets and codec are rejected', async t => {
  const path = join(await directory(t), 'check.swarm');
  const cluster = await createTestCluster();
  t.after(() => cluster.close());
  const worker = await joinWorker(cluster);
  const id = cluster.start(kind, {}, { mode: 'round-robin' });
  await until(() => worker.queue.length > 0);
  await cluster.checkpoint(id, path);
  cluster.stop(id);
  const original = await readFile(path);
  for (const [version, file, reason] of [['2', '../LICENSE', /codec/], ['1', '../README.md', /assets/]] as const) {
    const other = await createTestCluster(version, file);
    t.after(() => other.close());
    await assert.rejects(other.restore(path), reason);
    assert.equal(other.state().run, null);
  }
  const saved = await loadSnapshot(path);
  saved.progress.pending[1] = saved.progress.pending[0];
  await assert.rejects(saveSnapshot(path, saved), /coverage/);
  assert.deepEqual(await readFile(path), original);
  for (const [index, error] of [[7, /version/], [original.length - 33, /checksum/]] as const) {
    const broken = Buffer.from(original);
    broken[index] ^= 1;
    await writeFile(path, broken);
    await assert.rejects(cluster.restore(path), error);
  }
  await writeFile(path, original.subarray(0, -1));
  await assert.rejects(cluster.restore(path), /length/);
});
