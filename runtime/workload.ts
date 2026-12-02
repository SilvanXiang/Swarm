import type { Job } from './protocol.ts';

export interface UnitCost {
  cost: number;
  bytes: number;
}

/** Optional codec for a contiguous range of atomic units. */
export interface WorkloadRange {
  maxUnits(first: number): number;
  measure(first: number, count: number): UnitCost;
  /** Validate the entire aggregate before committing it to the reducer. */
  merge(first: number, count: number, payload: DataView, device: number): boolean;
}

/** A unit is identified by its integer index. Cost is useful work in workload-defined units. */
export interface Workload {
  readonly job: Job;
  readonly count: number;
  readonly totalCost: number;
  unit(index: number): UnitCost;
  readonly range?: WorkloadRange;
  /** Validate the entire payload before mutating the reduction. */
  merge(index: number, payload: DataView, device: number): boolean;
  finish(): string;
  details(): Record<string, number | string>;
}
