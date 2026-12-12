import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import QRCode from 'qrcode';
import { json, startBackend } from '../server/backend.ts';
import {
  MAX_PAYLOAD,
  type ComputeMode,
  type Job,
  type Mode,
  type Scope,
  type State,
  type RunView,
  type DeviceView,
  type ExecutorInfo,
  type ExecutorKind,
  type ExecutorStats,
} from '../runtime/protocol.ts';
import type { UnitCost, Workload, WorkloadPlan, WorkloadRange } from '../runtime/workload.ts';

export type {
  ComputeMode, ExecutorInfo, ExecutorKind, ExecutorStats, Job, Mode, Scope, State, RunView, DeviceView,
  Workload, WorkloadPlan, WorkloadRange, UnitCost,
};
export type Parameters = Job['params'];

export interface WorkloadDefinition {
  kind: string;
  label: string;
  defaults: Parameters;
  workerFile: string | URL;
  gpuWorkerFile?: string | URL;
  workerAssets?: readonly (string | URL)[];
  create(params: Parameters): Workload;
}
export interface ClusterOptions {
  port?: number;
  bind?: '127.0.0.1' | '0.0.0.0';
  tls?: { cert: string | Uint8Array; key: string | Uint8Array };
  inviteHost?: string;
  workloads: readonly WorkloadDefinition[];
}
export interface RunOptions {
  mode?: Mode;
  scope?: Scope;
  executorAware?: boolean;
}
export interface Invitation {
  name: string;
  url: string;
}
export interface ClusterReport {
  run: RunView;
  devices: DeviceView[];
}
export interface Cluster {
  readonly port: number;
  readonly url: string;
  invites(): Invitation[];
  qr(index?: number): Promise<string>;
  state(): State;
  start(kind: string, params?: Parameters, options?: RunOptions): number;
  stop(runId: number): boolean;
  setComputeMode(deviceId: number, mode: ComputeMode): boolean;
  report(): ClusterReport | null;
  close(): Promise<void>;
}

export function defineWorkload(definition: WorkloadDefinition): WorkloadDefinition {
  return definition;
}

/** Embed this same-origin path in a browser kernel at build time. */
export function workerAssetPath(content: Uint8Array): string {
  return '/sdk/assets/' + createHash('sha256').update(content).digest('hex');
}

const validKind = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const browserRoot = new URL('./browser/', import.meta.url);
const browserFiles = new Set(['ui.js', 'client.js', 'worker.js', 'ui.css']);
const wireUrl = new URL('../runtime/wire.js', import.meta.url);
const htmlUrl = new URL('index.html', browserRoot);

function readParams(value: unknown): Parameters {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Workload parameters must be an object');
  }
  const entries = Object.entries(value);
  if (
    entries.length > 64 ||
    entries.some(
      ([key, val]) =>
        !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) ||
        (!Number.isFinite(val) && (typeof val !== 'string' || val.length > 1024)),
    )
  ) {
    throw new TypeError(
      'Use finite numbers or strings of at most 1024 characters as workload parameters',
    );
  }
  return Object.fromEntries(entries);
}
function boundedWorkload(definition: WorkloadDefinition, params: Parameters): Workload {
  const workload = definition.create(params);
  if (workload.job.kind !== definition.kind) {
    throw new TypeError('The returned workload job kind must match ' + definition.kind);
  }
  readParams(workload.job.params);
  if (
    !Number.isSafeInteger(workload.count) ||
    workload.count < 1 ||
    workload.count > 0xffffffff ||
    !Number.isFinite(workload.totalCost) ||
    workload.totalCost <= 0
  ) {
    throw new TypeError('A workload needs 1–4294967295 units and a positive finite total cost');
  }
  return {
    job: workload.job,
    count: workload.count,
    totalCost: workload.totalCost,
    unit(index) {
      const unit = workload.unit(index);
      if (
        !Number.isFinite(unit.cost) ||
        unit.cost < 0 ||
        (!workload.plan && unit.cost === 0) ||
        !Number.isInteger(unit.bytes) ||
        unit.bytes < 0 ||
        unit.bytes > MAX_PAYLOAD
      ) {
        throw new RangeError('Invalid cost or payload size for unit ' + index);
      }
      return unit;
    },
    range: workload.range,
    plan: workload.plan,
    merge: (index, payload, device) => workload.merge(index, payload, device),
    finish: () => workload.finish(),
    details: () => workload.details(),
  };
}

export async function createCluster({
  port = 4317,
  bind = '0.0.0.0',
  tls,
  inviteHost,
  workloads,
}: ClusterOptions): Promise<Cluster> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port must be 0–65535');
  if (bind !== '127.0.0.1' && bind !== '0.0.0.0') throw new TypeError('Unsupported bind address');
  if (!Array.isArray(workloads) || workloads.length < 1 || workloads.length > 16) {
    throw new RangeError('Register 1–16 workloads per cluster');
  }
  const registry = new Map<string, WorkloadDefinition>();
  const kernels = new Map<string, Uint8Array>();
  const assets = new Map<string, Uint8Array>();
  const gpuKinds: string[] = [];
  for (const workload of workloads as readonly WorkloadDefinition[]) {
    if (
      typeof workload.kind !== 'string' ||
      !validKind.test(workload.kind) ||
      registry.has(workload.kind)
    ) {
      throw new TypeError('Invalid or duplicate workload kind: ' + workload.kind);
    }
    if (typeof workload.label !== 'string' || !workload.label.trim() || workload.label.length > 100) {
      throw new TypeError('Workload label must be 1–100 characters');
    }
    registry.set(workload.kind, { ...workload, defaults: readParams(workload.defaults) });
    for (const path of workload.workerAssets ?? []) {
      const bytes = await readFile(path);
      assets.set(workerAssetPath(bytes), bytes);
    }
    kernels.set(
      '/sdk/kernel/' + encodeURIComponent(workload.kind) + '.js',
      await readFile(workload.workerFile),
    );
    if (workload.gpuWorkerFile !== undefined) {
      kernels.set(
        '/sdk/gpu-kernel/' + encodeURIComponent(workload.kind) + '.js',
        await readFile(workload.gpuWorkerFile),
      );
      gpuKinds.push(workload.kind);
    }
  }
  const descriptors = [...registry.values()].map(({ kind, label, defaults }) => ({
    kind,
    label,
    params: defaults,
  }));
  const kinds = [...registry.keys()];

  const backend = await startBackend({
    port,
    bind,
    tls: tls && { cert: Buffer.from(tls.cert), key: Buffer.from(tls.key) },
    inviteHost,
    async handle(req, res, url, context) {
      const path = url.pathname;
      if (req.method === 'GET') {
        const asset = assets.get(path);
        if (asset) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': asset.byteLength,
            'cache-control': 'private, max-age=31536000, immutable',
            'cross-origin-resource-policy': 'same-origin',
            'x-content-type-options': 'nosniff',
          }).end(asset);
          return true;
        }
        const assetName = path.startsWith('/sdk/browser/') ? path.slice('/sdk/browser/'.length) : '';
        if (
          path === '/' ||
          path === '/join' ||
          path === '/join/' ||
          path === '/runtime/wire.js' ||
          browserFiles.has(assetName) ||
          kernels.has(path)
        ) {
          const isPage = path === '/' || path === '/join' || path === '/join/';
          const file = isPage
            ? htmlUrl
            : path === '/runtime/wire.js'
              ? wireUrl
              : new URL(assetName, browserRoot);
          const data = kernels.get(path) ?? (await readFile(file));
          const type = isPage
            ? 'text/html; charset=utf-8'
            : assetName === 'ui.css'
              ? 'text/css'
              : 'text/javascript';
          res
            .writeHead(200, {
              'content-type': type,
              'content-length': data.byteLength,
              'cache-control': 'no-cache',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
            })
            .end(data);
          return true;
        }
        if (path === '/sdk/kernels.json') {
          json(res, 200, { kinds, gpuKinds });
          return true;
        }
        if (path === '/api/workloads') {
          json(res, 200, { workloads: descriptors });
          return true;
        }
        if (path === '/api/qr') {
          const index = Number(url.searchParams.get('invite') ?? '0');
          const invitation = context.setup().invites[index];
          if (!invitation) {
            json(res, 404, { error: 'Unknown network invitation' });
            return true;
          }
          res
            .writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
            .end(await QRCode.toString(invitation.url, { type: 'svg' }));
          return true;
        }
      }
      if (req.method !== 'POST' || path !== '/api/start') return false;
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 64 * 1024) {
          json(res, 413, { error: 'Request too large' });
          return true;
        }
      }
      try {
        const body = JSON.parse(raw);
        const { kind, params, mode, scope, executorAware } = body;
        const id = start(kind, params, { mode, scope, executorAware });
        json(res, 201, { id });
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    },
  });

  function start(
    kind: string,
    params?: Parameters,
    { mode = 'adaptive', scope = 'all', executorAware = false }: RunOptions = {},
  ) {
    const definition = registry.get(kind);
    if (!definition) throw new TypeError('Unknown workload: ' + kind);
    if (!['adaptive', 'round-robin', 'elastic'].includes(mode) || !['all', 'host'].includes(scope)) {
      throw new TypeError('Invalid scheduler mode or scope');
    }
    if (typeof executorAware !== 'boolean' || (executorAware && mode !== 'elastic'))
      throw new TypeError('executorAware requires Elastic scheduling and a boolean flag');
    const id = backend.cluster.start(
      boundedWorkload(definition, { ...definition.defaults, ...readParams(params) }),
      mode,
      scope,
      executorAware,
    );
    backend.sendState();
    return id;
  }
  let closing: Promise<void> | undefined;
  return {
    port: backend.port,
    url: backend.url,
    invites: () => backend.getSetup().invites,
    async qr(index = 0) {
      const invite = backend.getSetup().invites[index];
      if (!invite) throw new RangeError('Unknown network invitation');
      return QRCode.toString(invite.url, { type: 'svg' });
    },
    state: () => backend.cluster.state(),
    setComputeMode: backend.setComputeMode,
    start,
    stop(runId) {
      const matched = backend.cluster.stop(runId);
      if (matched) backend.sendState();
      return matched;
    },
    report() {
      const devices = backend.cluster.run?.finalDevices;
      const run = backend.cluster.state().run;
      return devices && run && !run.error ? { run, devices } : null;
    },
    close() {
      if (!closing) {
        if (backend.cluster.run) backend.cluster.stop(backend.cluster.run.id);
        closing = backend.close();
      }
      return closing;
    },
  };
}
