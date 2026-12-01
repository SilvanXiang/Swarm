import type { Job } from './protocol.ts';

/** A unit is identified by its integer index. Cost is useful work in workload-defined units. */
export interface Workload {
  readonly job: Job;
  readonly count: number;
  readonly totalCost: number;
  unit(index: number): { cost: number; bytes: number };
  /** Validate the entire payload before mutating the reduction. */
  merge(index: number, payload: DataView, device: number): boolean;
  finish(): string;
  details(): Record<string, number | string>;
}
