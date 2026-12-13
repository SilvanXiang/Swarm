# Define a custom workload

This example uses only the public SDK. A browser computes sums of squares in independent ranges and returns one eight-byte result per range. The host accepts and sums those contributions.

## 1. Install

Build the local RC5 archive with `npm ci` followed by `npm run pack:sdk`. Create a fresh consumer project with Node.js 22.18 or later.

```sh
mkdir swarm-sum
cd swarm-sum
npm init -y
npm install /path/to/release-artifacts/computerization-swarm-0.2.0-rc5.dev.0.tgz
```

## 2. Write the worker

Create `sum-worker.mjs`. It computes the range for the supplied task index. The little-endian format must match the decoder on the host.

```js
export default function sumSquares({ width }, index) {
  const start = index * width + 1;
  let sum = 0;
  for (let n = start; n < start + width; n++) sum += n * n;

  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, sum, true);
  return bytes;
}
```

## 3. Write the host

Create `cluster.mjs`. Each `create` call builds a new reducer. The limits keep integer arithmetic exact in this calculation. Validate responses before adding them.

```js
import { createHash } from 'node:crypto';
import { createCluster, defineWorkload } from '@computerization/swarm';

const workload = defineWorkload({
  kind: 'sum-squares-v1',
  label: 'Sum of squares',
  defaults: { batches: 64, width: 100 },
  workerFile: new URL('./sum-worker.mjs', import.meta.url),
  create({ batches, width }) {
    if (!Number.isInteger(batches) || !Number.isInteger(width) ||
        batches < 1 || width < 1 || batches * width > 100_000) {
      throw new RangeError('Use positive integer parameters with at most 100,000 terms.');
    }

    let sum = 0;
    return {
      job: { kind: 'sum-squares-v1', params: { batches, width } },
      count: batches,
      totalCost: batches * width,
      checkpoint: {
        version: 'sum/f64-le/v1',
        save() {
          const bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setFloat64(0, sum, true);
          return [bytes];
        },
        restore(parts) {
          if (parts.length !== 1 || parts[0].length !== 8) throw new Error('Unexpected saved state');
          const bytes = parts[0];
          const value = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
          if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid sum');
          sum = value;
        },
      },
      unit: () => ({ cost: width, bytes: 8 }),
      merge(_index, payload) {
        const result = payload.getFloat64(0, true);
        if (!Number.isSafeInteger(result) || result < 0) return false;
        sum += result;
        return true;
      },
      finish: () => createHash('sha256').update(String(sum)).digest('hex'),
      details: () => ({ sum }),
    };
  },
});

const cluster = await createCluster({ workloads: [workload] });
console.log(cluster.url);
process.once('SIGINT', () => void cluster.close());
```

## 4. Run and check a result

Run `node cluster.mjs`. Open the URL on the host. On a second device on the same LAN, scan the QR code under **Join the cluster**. Wait for both browser nodes, select **Sum of squares**, then click **Start workload**. With the default values there are 6,400 terms, and the known sum is `87,401,814,400`. The result appears under **Current run**, and the device totals show how many units each browser contributed.

To control runs from Node.js, open a compatible browser, then call `cluster.start('sum-squares-v1', { batches: 64, width: 100 })` and poll `cluster.report()` for the completed run. Use `cluster.state()` for progress. An invited device can use the console's leave control during a job to return unfinished leases while preserving accepted results.

## Workload design notes

- Pick task boundaries that can be calculated independently and retried safely. Use jobs long enough that transfer overhead is small relative to computation.
- Pass small input parameters. For substantial code, bundle one browser-ready worker file. The browser loads that file from your host.
- Return exactly the byte count declared by `unit()`. Decode byte order explicitly and reject invalid values before changing reducer state.
- Keep the result state reproducible across completion order. For floating-point aggregation, consider storing partials by index and combining them in that deterministic order.
- Test the distributed answer against a serial reference. Check joining and leaving during a run, then compare activity and elapsed time on hardware and network conditions you can describe.

## Restore a run

The optional codec above saves only the sum. Swarm records which indices remain unresolved. To capture a run started from the console, call the following in your host application while the run is active or after completion.

```js
const run = cluster.state().run;
if (run && !run.stopped && !run.error) {
  await cluster.checkpoint(run.id, './sum.swarm');
}
```

In a fresh process, register the same workload, then call `await cluster.restore('./sum.swarm')` before opening the host URL. Use the fresh invitation for any new browsers. A completed snapshot needs no further worker contributions. A partial snapshot resumes outstanding indices once workers connect.

[Full API reference](api.md)
