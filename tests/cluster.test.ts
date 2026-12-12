import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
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
