# Changelog

## 0.2.0-rc5 development

- Add pause and resume to the host console and public cluster handle.
- Add optional binary reducer snapshots, manual and periodic saves, and same-host restore before workers connect.
- Persist the unconfirmed units separately from accepted work. Check the workload, kernel and asset fingerprints, codec version, coverage and file digest before dispatch.
- Expose restored cost and units separately from work credited to the current participants.

## 0.2.0-rc4 development

- Add opt-in CPU and WebGPU scheduling per executor in Elastic mode, sharing a single network budget per device.
- Record accepted execution and lease overhead separately in final reports. Validate a targeted lease's executor before reduction.
- Allow workloads to share immutable, content-addressed files across workers using `workerAssets` and `workerAssetPath`.
- Keep drained worker slots across short transport interruptions. Discard the old queue and terminate any lease still executing before the next socket opens.
- Prefer useful lease sizes over tiny prefetches. Advertise GPU support with a 16-bit kernel mask in the existing control envelope.
- Display the full roster on invited browsers and expose the per-executor option in the host scheduler selector.
- Rotate WebGPU leases between co-located loopback clients reporting the same adapter under executor-aware scheduling.

## 0.2.0-rc3

- Broadcast terminal run state immediately and drain queued messages before a normal coordinator shutdown.
- Keep the public TLS declarations independent of backend-only Node and WebSocket type packages.
- Initialize a single registered GPU kernel before advertising its slot. Other ready CPU slots can compute during shader compilation.
- Keep a worker's reconnect status visible while its coordinator is unreachable.
- Label disconnected run data as the last snapshot and retain the worker's offline row with its last recorded contribution.

## 0.2.0-rc2

- Workloads may opt into scheduling prerequisites, bounded per-lease input, and contiguous zero-cost spans. Existing kernels keep their original call signature when no input is supplied. The binary result envelope and its maximum payload remain compatible with RC1.

## 0.1.0

- Node.js SDK with JavaScript entry points and TypeScript declarations.
- LAN cluster creation, invitation QR codes, browser workers and a built-in console.
- Public registration of browser kernel modules and host-side reducers.
- Adaptive and fixed round-robin dispatch with automatic lease recovery and cancellation.
- Public run state, device telemetry and completed-result reports.
