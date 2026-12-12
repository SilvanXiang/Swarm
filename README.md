# Swarm

**聚算成势。Compute together, Go beyond.**

An open-source, developer-friendly distributed computing SDK that turns multiple devices into one temporary computing cluster.

Start a Node.js coordinator, open its host console, and scan the invitation on devices on the same local network. Their browser Web Workers execute your calculation. Swarm schedules independent work units, validates result envelopes, and reissues unfinished units when a worker leaves. Your workload defines each calculation and how to combine accepted results.

[Project site](https://silvanxiang.github.io/Swarm/) · [中文快速入门](docs/quickstart.zh-CN.md) · [Architecture](docs/runtime.md) · [API reference](docs/api.md) · [Custom workload tutorial](docs/workload.md)

![Swarm dashboard showing a Cornell box render with a host and phone contributing](docs/cluster-preview.png)

*An earlier Swarm demo with a host computer and a phone sharing a rendering workload.*

## Install the SDK

Use **Node.js 22.18 or later** on the host. Install the SDK tarball from GitHub Releases in an existing npm project.

```sh
npm install https://github.com/SilvanXiang/Swarm/releases/download/v0.2.0-rc3/computerization-swarm-0.2.0-rc3.tgz
```

If you have a local copy of the tarball, pass its file path to `npm install`. Import `createCluster` and `defineWorkload` from `@computerization/swarm` in a Node.js ES module. The [custom workload tutorial](docs/workload.md) provides a complete worker and reducer you can copy into your project.

After starting the cluster, open the printed loopback URL on the host. Use **Join the cluster** to invite another browser on the local network. The host console and invited browsers can all contribute work.

## What Swarm supports

The RC4 development branch adds [opt-in executor-aware Elastic scheduling and shared worker assets](docs/api.md#executor-aware-scheduling-rc4-development). To try the development build locally, run `npm ci` and `npm run pack:sdk` here, then install the resulting archive in a separate project.

- A Node.js cluster API and built-in web console with QR invitations for a trusted LAN.
- JavaScript ES modules loaded into browser Web Workers and paired with host-side reducers.
- Elastic range scheduling, adaptive and fixed round-robin dispatch, and heartbeat-based failure recovery.
- Optional hardware WebGPU kernels, mixed execution and live device-mode changes on the same connection.
- Cancellation, progress telemetry, and reports for successful runs.

This branch documents the RC3 prerelease. The coordinator holds one active batch run in memory at a time. Use trusted LAN participants and workloads that can be split and safely retried. Hardware WebGPU on guest devices requires trusted HTTPS.

## Build from source

```sh
npm ci
npm run build
npm test
npm run pack:sdk
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidance. Swarm is licensed under the [MIT license](LICENSE).
