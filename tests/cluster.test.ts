import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { PROTOCOL } from '../runtime/wire.ts';
import { createCluster, defineWorkload, workerAssetPath } from '../sdk/index.ts';

test('cluster snapshots only registered assets and validates executor-aware options before dispatch', async () => {
  const path = new URL('../LICENSE', import.meta.url);
  const bytes = await readFile(path);
  const source = defineWorkload({
    kind: 'assets/v1', label: 'Assets', defaults: {},
    workerFile: new URL('../runtime/wire.ts', import.meta.url), workerAssets: [path],
    create() { throw new Error('Should not create a reducer'); },
  });
  const cluster = await createCluster({ bind: '127.0.0.1', port: 0, workloads: [source] });
  try {
    const url = workerAssetPath(bytes);
    const response = await fetch(cluster.url + url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(bytes.byteLength));
    assert.match(response.headers.get('cache-control')!, /private, .*immutable/);
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await fetch(cluster.url + workerAssetPath(bytes.subarray(1)))).status, 404);
    assert.equal((await fetch(cluster.url + url + '/LICENSE')).status, 404);
    assert.throws(() => cluster.start(source.kind, {}, { mode: 'adaptive', executorAware: true }), /executorAware/);
    assert.equal(cluster.state().run, null);
  } finally {
    await cluster.close();
  }
});

test('a worker advertises only GPU kinds in its installed registry, within the control limit', { timeout: 5000 }, async () => {
  const kind = 'a'.repeat(80);
  const cluster = await createCluster({ bind: '127.0.0.1', port: 0, workloads: [defineWorkload({
    kind, label: 'Routing', defaults: {}, workerFile: new URL('../runtime/wire.ts', import.meta.url),
    create() { throw new Error('Not started'); },
  })] });
  try {
    const invite = new URL(cluster.invites()[0].url);
    const kernels = Array.from({ length: 16 }, (_, i) => i.toString(16) + kind.slice(1));
    const hello = {
      type: 'hello', protocol: PROTOCOL, token: invite.hash.slice(1), identity: '0'.repeat(32),
      threads: 4, name: '机'.repeat(64), agent: 'A'.repeat(500), computeModes: ['cpu', 'webgpu', 'device'],
      computeError: '算'.repeat(240),
      computeMode: 'device', kernels, executor: { kind: 'hybrid', adapter: 'G'.repeat(160), software: false },
    };
    for (const gpuMask of [65536, -1, 1.5, 65535]) {
      const socket = new WebSocket('ws://' + invite.host + '/socket');
      await once(socket, 'open');
      const response = once(socket, gpuMask === 65535 ? 'message' : 'close');
      const message = JSON.stringify({ ...hello, gpuMask });
      assert.ok(Buffer.byteLength(message) <= 4096);
      socket.send(message);
      const [first] = await response;
      if (gpuMask === 65535) {
        assert.equal(JSON.parse(first.toString()).type, 'welcome');
        socket.close();
      } else {
        assert.equal(first, 4003);
        assert.equal(cluster.state().devices.length, 0);
      }
    }
  } finally {
    await cluster.close();
  }
});
