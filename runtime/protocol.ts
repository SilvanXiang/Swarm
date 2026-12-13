import manifest from '../package.json' with { type: 'json' };

export const VERSION = manifest.version;
export { PROTOCOL, MAGIC, HEADER, MAX_PAYLOAD, PROBE_BYTES, PROBE_MAGIC } from './wire.ts';

export interface Job {
  kind: string;
  params: Record<string, string | number>;
}
export interface Unit {
  task: number;
  lease: number;
  count?: number;
  input?: string;
  executor?: ExecutorKind;
}
export type ExecutorKind = 'cpu' | 'webgpu';
export interface ExecutorStats {
  samples: number;
  units: number;
  leases: number;
  computeMs: number;
  leaseOverheadMs: number;
  reissued: number;
}
export type Mode = 'round-robin' | 'adaptive' | 'elastic';
export type Scope = 'all' | 'host';
export type ComputeMode = 'device' | 'cpu' | 'webgpu';
export type WorkerExecutor =
  | { kind: 'cpu'; reason?: string }
  | { kind: 'webgpu'; adapter: string; software: boolean };
export type ExecutorInfo =
  | WorkerExecutor
  | { kind: 'hybrid'; adapter: string; software: boolean };

export function isComputeMode(value: unknown): value is ComputeMode {
  return value === 'device' || value === 'cpu' || value === 'webgpu';
}

export interface DeviceView {
  id: number;
  name: string;
  host: boolean;
  online: boolean;
  threads: number;
  agent: string;
  kernels: string[];
  executor?: ExecutorInfo;
  computeModes?: ComputeMode[];
  computeMode?: ComputeMode;
  computeError?: string;
  assigned: number;
  samples: number;
  gpuSamples?: number;
  /** Full counters are included in the completed report only. */
  executors?: Record<ExecutorKind, ExecutorStats>;
  units: number;
  rate: number;
  rtt: number | null;
  rxRate: number;
  txRate: number;
  bandwidth: number | null;
  reissued: number;
  reissuedCost: number;
  failures: number;
  rx: number;
  tx: number;
  active: number;
  current: number | null;
}
export interface RunView {
  id: number;
  job: Job;
  mode: Mode;
  scope: Scope;
  finished: boolean;
  stopped: boolean;
  error: string | null;
  started: string;
  elapsedMs: number;
  completed: number;
  total: number;
  units: number;
  totalUnits: number;
  rate: number;
  reissued: number;
  reissuedCost: number;
  dispatches: number;
  grain: Record<string, number>;
  computeMs: number;
  leaseOverheadMs?: number;
  executorAware?: boolean;
  paused?: boolean;
  restoredUnits?: number;
  restoredCost?: number;
  checkpointError?: string;
  finalizeMs: number;
  late: number;
  digest: string | null;
  details: Record<string, number | string>;
  rosterChanged: boolean;
}
export interface State {
  devices: DeviceView[];
  run: RunView | null;
}
export type ServerMessage =
  | { type: 'welcome'; id: number }
  | { type: 'compute-mode'; mode: ComputeMode }
  | { type: 'work'; run: number; job: Job; units: Unit[] }
  | { type: 'cancel' }
  | { type: 'state'; state: State }
  | { type: 'ping'; at: number }
  | { type: 'probe' };
export interface Hello {
  type: 'hello';
  protocol: number;
  token: string;
  identity: string;
  name: string;
  threads: number;
  agent: string;
  kernels: string[];
  /** Bit i denotes GPU support for kernels[i]. Presence advertises targeted leases. */
  gpuMask?: number;
  executor?: ExecutorInfo;
  computeModes?: ComputeMode[];
  computeMode?: ComputeMode;
  computeError?: string;
}
export interface SlotProgress {
  task: number;
  lease: number;
  row: number;
}
export const palette = ['#c64c23', '#008681', '#575bb5', '#a26908', '#a6447e', '#3170a0', '#638131'];
export const nodeColor = (id: number) => palette[(id - 1) % palette.length];
