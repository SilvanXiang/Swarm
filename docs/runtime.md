# Swarm architecture and protocol

Swarm runs small, independent units of a batch job in browser Web Workers. The coordinator keeps each run's leases and accumulated results. A workload defines how to calculate one unit and how to combine accepted results.

```mermaid
flowchart LR
    App["Developer application or host console"] --> SDK["Public SDK"]
    SDK --> Backend["Node HTTP and WebSocket backend"]
    Backend --> Runtime["Coordinator and scheduler"]
    Runtime --> Reducer["Workload reducer"]
    Backend <-->|"Leases and binary results"| Browser["Browser worker pool"]
    Browser --> Module["Workload ES module"]
```

## Components

| Component | Responsibility |
| --- | --- |
| Public SDK | Registers workloads and exposes cluster creation, invitations, execution, state, reports and shutdown. |
| Runtime | Tracks compatible workers, leases, progress and accepted results. Chooses a scheduler and recovers work after disconnects. |
| Backend | Serves web assets and manages invitations, host controls and WebSocket sessions. |
| Protocol | Defines registration, task leases, progress, result envelopes, cancellation and telemetry. |
| Built-in web UI | Opens the host console, displays the join QR, and runs host and guest worker pools. |
| Workload | Supplies a browser-ready module and a host-side validator and reducer. |

## Work and recovery

1. The host starts the listener and opens its console at the loopback address. The invitation QR contains a join URL with a per-session key in its fragment. A guest can register and compute from that page.
2. Each browser advertises its worker thread count and supported kernel identifiers. The scheduler selects compatible, connected devices for each unit.
3. Each dispatch includes a run ID, task index and lease token. A Web Worker runs the task and returns its binary payload.
4. The coordinator checks the envelope, owner, current lease and declared payload length before calling the reducer. Duplicate or revoked leases cannot add work.
5. Closing or leaving a browser releases its unfinished leases. Heartbeats run every two seconds. After six seconds without a message, or 20 seconds without progress on outstanding work, the coordinator reclaims affected leases. A replacement lease receives a new token.
6. Accepted units are credited once per run. At completion the reducer finalizes output and returns a digest. Cancelling a run releases its leases. The coordinator retains the current run in memory until a new one starts.

The protocol uses ordinary LAN HTTP and WebSockets. Host actions are restricted to the host console or its Node.js program. The join key is intended for invited devices on a trusted local network. Worker participants are trusted to run the supplied kernel and produce valid results. Restarting the coordinator ends its in-memory session.

### Result envelope

The result envelope is five little-endian 32-bit words, followed by workload-defined bytes.

| Word | Meaning |
| --- | --- |
| 0 | Swarm magic, `0x5357524d`. |
| 1 | Run ID. |
| 2 | Task index. |
| 3 | Lease token. |
| 4 | Worker execution time in microseconds. |

The [custom workload tutorial](workload.md) demonstrates the supported workload interface. It uses the SDK to build the envelope and only implements the application payload.

## Scheduling and telemetry

Fixed round robin walks eligible devices and uses a fixed queue per worker thread. Adaptive mode estimates device availability and transport time from accepted work, thread count, latency and an upload probe. Both schedulers process the same deterministic set of units. A task's cost is workload-defined and can represent pixels, points or terms.

Dashboard throughput measures accepted work over a recent time window. Traffic counters cover WebSocket application messages. Asset downloads use HTTP. Reissued units may have been queued or partially executed before recovery.
