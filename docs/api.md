# Swarm SDK API reference

Import `createCluster` and `defineWorkload` from `@computerization/swarm` in a Node.js ES module. Use Node.js 22.18 or later on the coordinator host. The package includes TypeScript declarations for the documented API.

## `createCluster(options)`

The signature is `createCluster(options: ClusterOptions): Promise<Cluster>`. It creates a coordinator and opens its HTTP and WebSocket listener.

| Option | Type | Description |
| --- | --- | --- |
| `workloads` | `readonly WorkloadDefinition[]` | Registry of one to 16 host reducers and browser modules. Workload identifiers must be unique. |
| `port` | `number` | TCP port. Defaults to `4317`. Pass `0` to let the OS select an unused port. |
| `bind` | `'0.0.0.0' \| '127.0.0.1'` | Defaults to `'0.0.0.0'` for LAN access. Use `'127.0.0.1'` for co-located tests. |

The host opens the returned loopback URL. On the LAN, invited browsers use the same listener with an invitation URL. The host can run tasks from the dashboard or from its Node.js program.

## Cluster handle

| Member | Description |
| --- | --- |
| `url: string` | Loopback URL for the host console. |
| `port: number` | Actual TCP port in use. |
| `state(): State` | Current device telemetry and run state. The run is `null` before the first workload starts. |
| `invites(): Invitation[]` | Each invitation contains `{ name, url }`. The URL fragment contains the session's invitation key. |
| `qr(index?: number): Promise<string>` | SVG QR code for the selected invitation. Index defaults to `0`. Rejects with `RangeError` for an unknown index. |
| `start(kind: string, params?: Parameters, options?: RunOptions): number` | Creates a fresh reducer, starts work and returns the run ID. Supplied parameters override the defaults. |
| `stop(id: number): boolean` | Cancels outstanding leases for a matching active run and keeps workers connected. Returns `true` for the current run ID, including one that already ended, and `false` for an unknown or replaced run. |
| `report(): ClusterReport \| null` | Returns the successful current run and its final device timings. Returns `null` during an active run or after a stop or failure. |
| `close(): Promise<void>` | Closes the listener and worker connections. Await it for orderly shutdown. Repeated calls return the same promise. |

Pass `options.mode` as `'adaptive'` (the default) or `'round-robin'`. Adaptive mode uses measured work rate and network indicators. Round robin cycles through eligible devices with a fixed queue depth. Pass `options.scope` as `'all'` (the default) or `'host'`. The host scope schedules only on the host browser. The coordinator supports one active run at a time and requires an eligible connected browser before starting. `start` throws if these conditions fail or if the workload identifier, options or parameters are invalid.

`Parameters` is a record of up to 64 finite numbers or strings. Keys start with a letter and contain up to 64 letters, digits, underscores or hyphens. Strings may contain up to 1,024 characters. The reducer factory applies any additional rules for the workload.

## `defineWorkload(definition)`

Returns a typed workload definition for the cluster registry. Define an application-level version in `kind` when changing result format or task mapping.

| Field | Meaning |
| --- | --- |
| `kind` | Identifier of one to 80 characters. It starts with an ASCII letter or digit and may also include `.`, `_`, `/` and `-`. |
| `label` | Label of one to 100 characters in the host console. |
| `defaults` | Initial parameter object for the host console and runs that omit explicit parameters. |
| `workerFile` | Path or file URL to the browser ES module. It must be usable directly by the browser. Bundle its dependencies if needed. |
| `create(params)` | Validates parameters and returns a fresh host-side `Workload` reducer. |

A reducer lives for one run and implements the following contract.

| Field or function | Contract |
| --- | --- |
| `job` | `{ kind, params }` sent to workers. Use the registered identifier and the validated computation parameters. |
| `count` | Number of indexed work units, from one to 4,294,967,295. Indexes run from zero through `count - 1`. |
| `totalCost` | Total useful work across units, as a positive finite number. It is the denominator for displayed progress. |
| `unit(index)` | Returns `{ cost, bytes }` for the indexed unit. Cost is positive and finite. Declare the exact payload length as an integer between zero and 65,516 bytes. |
| `merge(index, payload, device)` | Validates the `DataView` payload, then reduces it. Return `false` to reject it and leave reducer state intact. The coordinator supplies the numeric device ID. |
| `finish()` | Finalizes accepted results and returns a reproducibility digest string. |
| `details()` | Returns a small object of numbers and strings for the console and API state. |

The JavaScript module exports a default function `(params, index, progress) => result`. It can return an `ArrayBuffer`, a `Uint8Array`, or a promise for either. The SDK supplies run and lease metadata and records execution time. Call `progress(n)` with increasing nonnegative integer work markers for long units. Allow for retries by keeping effects local to the calculation. The host may merge units in a different order from dispatch, so the reduction should commute or explicitly reconstruct an order.

## State and reporting

`state()` returns `{ devices, run }`. Read these snapshots as telemetry. The package exports `Cluster`, `ClusterOptions`, `RunOptions`, `Invitation`, `ClusterReport`, `WorkloadDefinition`, `Parameters`, `Workload`, `Job`, `Mode`, `Scope`, `State`, `DeviceView` and `RunView` types.

| `DeviceView` fields | Meaning |
| --- | --- |
| `id`, `name`, `host`, `online`, `agent` | Session identity, status and browser user agent. |
| `threads`, `kernels` | Number of available worker threads and advertised workload kinds. |
| `assigned`, `active`, `current` | Outstanding leases, workers that reported an active slot, and one active task index or `null`. |
| `samples`, `units`, `rate`, `reissued` | Credited workload cost, accepted units, recent cost per second and reassigned units. |
| `rtt`, `bandwidth` | Round-trip milliseconds and estimated upload bytes per second, or `null` before measurement. |
| `rx`, `tx`, `rxRate`, `txRate` | Run traffic bytes and recent bytes per second, from the coordinator's perspective. |

| `RunView` fields | Meaning |
| --- | --- |
| `id`, `job`, `mode`, `scope` | Run identity, effective parameters, scheduler and peer selection. |
| `finished`, `stopped`, `error` | Terminal flag, cancellation flag and error message or `null`. |
| `started`, `elapsedMs` | ISO timestamp and elapsed milliseconds. |
| `completed`, `total`, `units`, `totalUnits`, `rate` | Accepted versus total cost, unit counts and recent accepted cost per second. |
| `reissued`, `late`, `rosterChanged` | Reissued and late unit counts and whether eligible peers changed during the run. |
| `digest`, `details` | Successful result digest or `null`, and workload-supplied status or reduction values. |

A successful report contains `{ run, devices }` with the device view at completion.

## Built-in console HTTP endpoints

The SDK includes the web console. The following loopback endpoints support that console. After setup, pass its token as `Authorization: Bearer <token>`. The Node.js methods above are the public package API.

| Request | Response |
| --- | --- |
| `GET /api/setup` | Host token, version and participant invitations. |
| `GET /api/workloads` | `{ workloads }`, with kind, display label and default parameters for each registered worker. |
| `GET /api/qr?invite=0` | Selected invitation as an SVG image. |
| `POST /api/start` | Takes JSON `{ kind, params?, mode?, scope? }` and returns `201` with `{ id }`. |
| `GET /api/state` | Device and run state. |
| `GET /api/report` | Completed run report, or `409` if unavailable. |
| `POST /api/stop?run=<id>` | `204` for the matching run and `409` for a stale or unknown run. |

[Build a workload](workload.md) · [Architecture and protocol](runtime.md)
