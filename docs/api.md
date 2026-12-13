# Swarm SDK API reference

Import `createCluster` and `defineWorkload` from `@computerization/swarm` in a Node.js ES module. Use Node.js 22.18 or later on the coordinator host. The package includes TypeScript declarations for the documented API.

## `createCluster(options)`

The signature is `createCluster(options: ClusterOptions): Promise<RecoverableCluster>`. It creates a coordinator and opens its HTTP and WebSocket listener, with optional TLS for browser WebGPU.

| Option | Type | Description |
| --- | --- | --- |
| `workloads` | `readonly WorkloadDefinition[]` | Registry of one to 16 host reducers and browser modules. Workload identifiers must be unique. |
| `port` | `number` | TCP port. Defaults to `4317`. Pass `0` to let the OS select an unused port. |
| `bind` | `'0.0.0.0' \| '127.0.0.1'` | Defaults to `'0.0.0.0'` for LAN access. Use `'127.0.0.1'` for co-located tests. |
| `tls` | `{ cert: string \| Uint8Array; key: string \| Uint8Array }` | PEM certificate and key for HTTPS and WSS. Devices must trust the certificate. Include `127.0.0.1` and the invitation host in its subject alternative names. |
| `inviteHost` | `string` | IPv4 address or DNS hostname to use in invitation URLs. Defaults to automatic LAN address discovery. |

The host opens the returned loopback URL. On the LAN, invited browsers use the same listener with an invitation URL. The host can run tasks from the dashboard or from its Node.js program.

## Cluster handle

Swarm broadcasts a terminal snapshot when a run completes, fails or stops. During normal shutdown the coordinator waits up to 1.5 seconds for a WebSocket close handshake. An unreachable browser may retain an earlier snapshot. Use the coordinator report to confirm completion.

| Member | Description |
| --- | --- |
| `url: string` | Loopback URL for the host console. |
| `port: number` | Actual TCP port in use. |
| `state(): State` | Current device telemetry and run state. The run is `null` before the first workload starts. |
| `invites(): Invitation[]` | Each invitation contains `{ name, url }`. The URL fragment contains the session's invitation key. |
| `qr(index?: number): Promise<string>` | SVG QR code for the selected invitation. Index defaults to `0`. Rejects with `RangeError` for an unknown index. |
| `start(kind: string, params?: Parameters, options?: RunOptions): number` | Creates a fresh reducer, starts work and returns the run ID. Supplied parameters override the defaults. |
| `stop(id: number): boolean` | Cancels outstanding leases for a matching active run and keeps workers connected. Returns `true` for the current run ID, including one that already ended, and `false` for an unknown or replaced run. |
| `setComputeMode(deviceId: number, mode: ComputeMode): boolean` | Sends a mode request to an online device. Returns `false` when the device is offline, unknown, or lacks support for that mode. |
| `report(): ClusterReport \| null` | Returns the successful current run and its final device timings. Returns `null` during an active run or after a stop or failure. |
| `close(): Promise<void>` | Closes the listener and worker connections. Await it for orderly shutdown. Repeated calls return the same promise. |

Pass `options.mode` as `'adaptive'` (the default), `'round-robin'` or `'elastic'`. Adaptive mode uses measured work rate and network indicators. Round robin cycles through eligible devices with a fixed queue depth. Elastic mode also chooses the number of contiguous atomic units in a lease when the workload supplies a range codec. Pass `options.scope` as `'all'` (the default) or `'host'`. The host scope schedules only on the host browser. The coordinator supports one active run at a time and requires an eligible connected browser before starting. `start` throws if these conditions fail or if the workload identifier, options or parameters are invalid.

`Parameters` is a record of up to 64 finite numbers or strings. Keys start with a letter and contain up to 64 letters, digits, underscores or hyphens. Strings may contain up to 1,024 characters. The reducer factory applies any additional rules for the workload.

### Change a device's compute mode

A browser joins in `'cpu'` mode. When a cluster has a workload with a `gpuWorkerFile`, its browsers also advertise `'device'` and `'webgpu'`. Use `'device'` to keep the CPU workers and request a GPU worker. Use `'webgpu'` to restrict new work to the GPU. Set `'cpu'` to stop assigning new work to that device's GPU and let its current lease finish. Each action keeps the device on the same connection and preserves accepted results.

```js
const guest = cluster.state().devices.find((device) => device.online && !device.host);
if (guest?.computeModes?.includes('device')) {
  cluster.setComputeMode(guest.id, 'device');
}
```

The request is asynchronous. Check `state()` for the reported `computeMode`, ready `executor`, and any `computeError`. A mode request can be accepted while the GPU is still starting. A GPU that fails in `'device'` mode can leave the CPU workers available. WebGPU requires a hardware adapter and a secure browser context. Loopback HTTP can be used on the coordinator. Use trusted HTTPS for LAN guests.

When exactly one GPU kernel is registered, a WebGPU slot reports readiness after its factory resolves. This keeps shader compilation outside the first lease timeout. With multiple GPU kernels, factories load on first dispatch to avoid initializing unrelated workloads.

## Checkpoint and recovery

`createCluster()` returns a `Promise<RecoverableCluster>`. It extends the existing `Cluster` type. Ordinary workloads need no changes. All methods below are on the returned handle.

| Method | Behavior |
| --- | --- |
| `pause(id): boolean` | Stop issuing leases for the active run. Already assigned work may finish. A final result can complete a paused run. |
| `resume(id): boolean` | Resume dispatch. Calling this on an active run also rechecks a waiting plan. Both methods return false for missing, stale or finished IDs. |
| `checkpoint(id, path): Promise<void>` | Save the active or completed reduction to a local file. Rejects stale IDs, cancelled or failed runs, overlapping saves and workloads without a codec. |
| `restore(path, options?): Promise<number>` | Load an idle coordinator from a snapshot and return a new run ID. Workers may join later. The saved scheduling mode, scope and routing are used unless overridden with `RunOptions`. |

A reducer can opt in with `checkpoint: CheckpointCodec`. The codec's `version` is a string of 1–128 characters. Bump it when changing the reduction logic or state layout. `save()` synchronously returns an array of byte views. The SDK copies those views before yielding to disk I/O. `restore(parts)` synchronously validates and reloads that state into a fresh reducer. For example, a reducer whose state is a fixed-size byte array named `values` can use the following property.

```js
checkpoint: {
  version: 'values/v1',
  save: () => [values],
  restore(parts) {
    if (parts.length !== 1 || parts[0].length !== values.length) {
      throw new Error('Incompatible stored values')
    }
    values.set(parts[0])
  }
}
```

For periodic snapshots pass `{ checkpoint: { path: './state/run.swarm', everyMs: 15000 } }` to `start` or `restore`. The timer saves after progress and stops when the run ends. Automatic write failure disables the timer for that run and appears in `state().run.checkpointError`. The run continues. Use a manual save to retry. Await the manual save before stopping if you need a final checkpoint. The file path and timer are supplied only by the Node caller. They are never restored from disk or taken from HTTP requests.

The file contains a versioned header, bounded JSON metadata (2 MiB), binary state and a SHA-256 checksum. The SDK syncs a sibling temporary file before replacing the destination. Use one process per path and trusted local storage. The format covers process restarts on the same host. It assumes a filesystem that supports atomic replacement. Snapshot memory scales with reducer state plus unresolved units. Existing sessions and credentials are discarded. Reopen the new invitation after restarting.

At capture the SDK records the first untouched index and the sorted unresolved indices below it, including leased ranges and returned work. The remaining indices below the frontier have already been resolved. The SDK validates coverage, job, counts, codec version and worker and asset hashes before dispatching. The restored reducer must also reconstruct any state used by `plan` and `range`. Keep `finish()` repeatable because restoring a complete snapshot calls it again. This mechanism covers the reducer's state and does not transactionally replay external side effects.

`run.completed` and `run.units` include prior work. `run.restoredCost` and `run.restoredUnits` identify the preexisting contribution. Lease timings, reissues and device credits cover only the current session.

## Executor-aware scheduling

Use `cluster.start(kind, params, { mode: 'elastic', executorAware: true })` for separate CPU and GPU queue capacities, rate measurements and lease lengths. Only ready executors that support the current workload receive targeted work. Both use the same device ID, RTT, upload rate and outstanding upload volume. The default is `false`. Existing clients without targeted dispatch support keep device-level scheduling even when this option is enabled.

Completed `report().devices` entries include `executors.cpu` and `executors.webgpu` with accepted `samples` (workload cost), `units`, `leases`, `computeMs`, `leaseOverheadMs` and `reissued` (units in revoked targeted leases). Untargeted reissues are attributed to the device only. The full counters stay out of periodic broadcasts. `run.leaseOverheadMs` sums the time from dispatch to result receipt beyond each accepted kernel's reported duration. It includes transport, local queues and initialization. Concurrent intervals overlap, so neither this sum nor `run.computeMs` represents wall time.

## `defineWorkload(definition)`

Returns a typed workload definition for the cluster registry. Define an application-level version in `kind` when changing result format or task mapping.

| Field | Meaning |
| --- | --- |
| `kind` | Identifier of one to 80 characters. It starts with an ASCII letter or digit and may also include `.`, `_`, `/` and `-`. |
| `label` | Label of one to 100 characters in the host console. |
| `defaults` | Initial parameter object for the host console and runs that omit explicit parameters. |
| `workerFile` | Path or file URL to the browser ES module. It must be usable directly by the browser. Bundle its dependencies if needed. |
| `workerAssets` | Optional array of file paths or file URLs. The host reads these files once during cluster creation and serves them by SHA-256 for reuse by browser workers. |
| `gpuWorkerFile` | Optional path or file URL to a GPU worker ES module for the same workload. Its default-exported factory accepts a `GPUDevice` and returns a kernel, synchronously or asynchronously. |
| `create(params)` | Validates parameters and returns a fresh host-side `Workload` reducer. |

The Node export `workerAssetPath(bytes: Uint8Array): string` returns a same-origin URL path. For example, register `workerAssets: [file]` and pass `workerAssetPath(await readFile(file))` as a default string parameter, or embed the path when building your kernel. A browser worker reads `await fetch(params.asset)` and checks `response.ok` before using `response.arrayBuffer()`. The browser may cache a registered file under its content hash. Only register files appropriate to share with anyone who can reach the listener. Switching content requires a new hash and a fresh cluster.

A reducer lives for one run and implements the following contract.

| Field or function | Contract |
| --- | --- |
| `job` | `{ kind, params }` sent to workers. Use the registered identifier and the validated computation parameters. |
| `count` | Number of indexed work units, from one to 4,294,967,295. Indexes run from zero through `count - 1`. |
| `totalCost` | Total useful work across fixed units, or the work budget for a planned run. Use a positive finite number. |
| `unit(index)` | Returns `{ cost, bytes }` for the indexed unit. Cost is finite and positive. A planned unit may have zero cost once ready. Declare the exact payload length as an integer between zero and 65,516 bytes. |
| `range?` | Optional `WorkloadRange` codec for contiguous atomic units. Fixed modes continue using `unit` and `merge`. |
| `plan?` | Optional `WorkloadPlan` for dispatch prerequisites and small lease inputs. |
| `merge(index, payload, device)` | Validates the `DataView` payload, then reduces it. Return `false` to reject it and leave reducer state intact. The coordinator supplies the numeric device ID. |
| `finish()` | Finalizes accepted results and returns a reproducibility digest string. |
| `details()` | Returns a small object of numbers and strings for the console and API state. |

The JavaScript module exports a default function `(params, index, progress) => result`. It can return an `ArrayBuffer`, a `Uint8Array`, or a promise for either. The SDK supplies run and lease metadata and records execution time. Call `progress(n)` with increasing nonnegative integer work markers for long units. Allow for retries by keeping effects local to the calculation. The host may merge units in a different order from dispatch, so the reduction should commute or explicitly reconstruct an order.

For GPU execution, write a `gpuWorkerFile` default export in the form `(device) => (params, index, progress, count) => result`. Set up your shaders and pipelines in the factory. The returned kernel follows the same payload contract as the CPU kernel. In mixed mode the scheduler may use either implementation for the same work unit, so both must be valid for the same reducer.

For an elastic codec, `range.maxUnits(first)` returns the largest legal prefix, `range.measure(first, count)` returns useful cost and exact aggregate payload bytes, and `range.merge(first, count, payload, device)` validates and reduces the whole range. The SDK passes the atomic count to the worker as its fourth parameter, with `1` for ordinary tasks. An aggregate must account for exactly the same atoms as the single-unit path. The scheduler can cap its choice at 64 atoms per lease and at the same per-message payload limit. Workloads without a range codec can use elastic peer selection with single-unit leases.

A plan's `ready(index)` can wait for earlier accepted results before the next unit is considered. Place prerequisites before the units that depend on them. A ready zero-cost unit resolves on the coordinator without a lease or a call to `merge`. Optional `skip(index)` can return the length of a contiguous ready, zero-cost span. With an elastic codec, `range.maxUnits(first)` must only include units that are ready and have positive cost.

The coordinator calls `plan.input(index, count)` for each issued lease, including retries. Return a string of up to 256 UTF-8 bytes or `undefined`. CPU and GPU kernels receive the string as a fifth argument when supplied. Keep planning and inputs deterministic for a given range as results arrive and leases are retried. For a planned run, `run.units` counts resolved units and `run.completed` counts accepted work cost. A successful run can finish below its work budget. Binary result-packet limits are unchanged.

## State and reporting

`state()` returns `{ devices, run }`. Read these snapshots as telemetry. The package exports `Cluster`, `ClusterOptions`, `RunOptions`, `Invitation`, `ClusterReport`, `WorkloadDefinition`, `Parameters`, `Workload`, `WorkloadPlan`, `Job`, `Mode`, `Scope`, `State`, `DeviceView`, `RunView`, `ComputeMode`, and `ExecutorInfo` types.

| `DeviceView` fields | Meaning |
| --- | --- |
| `id`, `name`, `host`, `online`, `agent` | Session identity, status and browser user agent. |
| `threads`, `kernels` | Number of available worker threads and advertised workload kinds. |
| `computeModes`, `computeMode`, `executor`, `computeError` | Supported modes, requested mode reported by the browser, ready executor class, and the most recent executor error. |
| `gpuSamples` | Accepted workload cost from GPU executors within the current run. |
| `assigned`, `active`, `current` | Outstanding leases, workers that reported an active slot, and one active task index or `null`. |
| `samples`, `units`, `rate`, `reissued` | Credited workload cost, accepted units, recent cost per second and reassigned units. |
| `reissuedCost`, `failures` | Unresolved cost requeued from this device and involuntary disconnects observed during this run. |
| `rtt`, `bandwidth` | Round-trip milliseconds and estimated upload bytes per second, or `null` before measurement. |
| `rx`, `tx`, `rxRate`, `txRate` | Run traffic bytes and recent bytes per second, from the coordinator's perspective. |

| `RunView` fields | Meaning |
| --- | --- |
| `id`, `job`, `mode`, `scope` | Run identity, effective parameters, scheduler and peer selection. |
| `finished`, `stopped`, `error` | Terminal flag, cancellation flag and error message or `null`. |
| `started`, `elapsedMs` | ISO timestamp and elapsed milliseconds. |
| `completed`, `total`, `units`, `totalUnits`, `rate` | Accepted versus total cost, unit counts and recent accepted cost per second. |
| `reissued`, `late`, `rosterChanged` | Reissued and late unit counts and whether eligible peers changed during the run. |
| `reissuedCost`, `dispatches`, `grain`, `computeMs`, `finalizeMs` | Unresolved cost requeued after loss, issued lease count, lease-size histogram, cumulative execution time of accepted work, and host finalization time. |
| `digest`, `details` | Successful result digest or `null`, and workload-supplied status or reduction values. |

A successful report contains `{ run, devices }` with the device view at completion.

## Built-in console HTTP endpoints

The SDK includes the web console. The following loopback endpoints support that console. After setup, pass its token as `Authorization: Bearer <token>`. The Node.js methods above are the public package API.

| Request | Response |
| --- | --- |
| `GET /api/setup` | Host token, version and participant invitations. |
| `GET /api/workloads` | `{ workloads }`, with kind, display label and default parameters for each registered worker. |
| `GET /api/qr?invite=0` | Selected invitation as an SVG image. |
| `POST /api/start` | Takes JSON `{ kind, params?, mode?, scope?, executorAware? }` and returns `201` with `{ id }`. |
| `GET /api/state` | Device and run state. |
| `GET /api/report` | Completed run report, or `409` if unavailable. |
| `POST /api/stop?run=<id>` | `204` for the matching run and `409` for a stale or unknown run. |
| `POST /api/pause?run=<id>` or `POST /api/resume?run=<id>` | `204` for the active run and `409` if the ID does not match an active run. |
| `POST /api/devices/<id>/compute-mode` | Takes JSON `{ mode }` and returns `202` when sent to the browser or `409` when the mode is unavailable. |

[Build a workload](workload.md) · [Architecture and protocol](runtime.md)
