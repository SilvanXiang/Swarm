import type { Candidate } from './scheduler.ts';

export interface GrainCandidate extends Candidate {
  /** Involuntary losses over the same observation window as connectedMs. */
  failures: number;
  connectedMs: number;
  /** Estimated upload bytes for outstanding leases, including any result envelope. */
  outstandingBytes?: number;
  /** Choose useful batch size before deciding whether a busy queue needs another lease. */
  prefetchFullGrain?: boolean;
}

export interface Grain {
  count: number;
  cost: number;
  bytes: number;
}

export interface GrainDecision {
  node: number;
  count: number;
  predictedMs: number;
  riskMs: number;
}

const BASE_GRAIN_MS = 75;
const MAX_GRAIN_MS = 180;
const STABILITY_PRIOR_MS = 6_000;

/**
 * Choose a recipient and a contiguous lease length. The caller supplies feasible
 * prefix sizes in ascending order, starting at the smallest indivisible unit.
 * Byte estimates can be nonlinear when a workload coalesces result data.
 * Remaining counts all unfinished atomic units, including in-flight work.
 */
export function chooseGrain(
  nodes: readonly GrainCandidate[],
  choices: readonly Grain[],
  remaining: number,
): GrainDecision | null {
  const smallest = choices[0];
  if (!smallest || !remaining) return null;
  const threads = nodes.reduce((sum, node) => sum + node.threads, 0);
  const atTail = remaining <= 2 * threads;
  const maxCount = Math.max(smallest.count, Math.ceil(remaining / (2 * threads)));
  let calibration: GrainDecision | null = null;
  let best: GrainDecision | null = null;
  let bestScore = Infinity;

  for (const [index, node] of nodes.entries()) {
    const rtt = node.rtt ?? 2;
    const bandwidth = node.bandwidth ?? 4096;
    if (node.speed === null) {
      // Keep new nodes' first leases small until measured compute time is available.
      if (!node.outstanding && !calibration) {
        calibration = {
          node: index,
          count: smallest.count,
          predictedMs: rtt + smallest.bytes / bandwidth,
          riskMs: 0,
        };
      }
      continue;
    }

    const lossRate = node.failures / (node.connectedMs + STABILITY_PRIOR_MS);
    // Smooth short histories with one heartbeat grace period. Shrink the 75–180ms
    // compute/transfer window as failure frequency rises. Longer RTT otherwise
    // favors coarser leases so a round trip covers more useful work.
    const durationBudget = Math.min(MAX_GRAIN_MS, BASE_GRAIN_MS + rtt) / (1 + 1_500 * lossRate);
    const existingCompute = node.outstanding
      ? node.outstandingCost / (node.speed * node.outstanding)
      : 0;
    let selected: GrainDecision | null = null;
    let selectedScore = Infinity;
    let canDispatch = false;
    for (const grain of choices) {
      if (grain.count > maxCount) break;
      const compute = grain.cost / node.speed;
      const upload = grain.bytes / bandwidth;
      const service = compute + upload;
      if (grain !== smallest && service > durationBudget) continue;
      // Prefetch only across appreciable RTT. Cap the queue to three leases per
      // thread and return to one per thread near the end of the run.
      const leaseTime = Math.max(service, existingCompute);
      const prefetch = atTail || rtt <= leaseTime / 4 ? 0 : Math.min(2, Math.ceil(rtt / leaseTime));
      const room = node.outstanding < node.threads * (1 + prefetch);
      if (!room && !node.prefetchFullGrain) continue;

      const queued =
        node.outstanding < node.threads
          ? 0
          : Math.max(
              0,
              (node.outstandingCost / node.speed - (node.threads - 1) * compute) / node.threads,
            );
      const transmitQueue = (node.outstandingBytes ?? 0) / bandwidth;
      const predictedMs = rtt + upload + Math.max(compute + queued, transmitQueue);
      // Result delivery completes the lease. Approximate a retry's cost as one
      // additional service time times the chance of a loss before completion.
      const riskMs = (rtt + service) * -Math.expm1(-lossRate * predictedMs);
      const score = (predictedMs + riskMs) / grain.cost;
      if (score <= selectedScore) {
        selectedScore = score;
        selected = { node: index, count: grain.count, predictedMs, riskMs };
        canDispatch = room;
      }
    }
    // A busy executor must not shrink a profitable lease just to fit a prefetch slot.
    if (selected && canDispatch &&
        (!best || selectedScore < bestScore || (selectedScore === bestScore && selected.count > best.count))) {
      bestScore = selectedScore;
      best = selected;
    }
  }
  return atTail ? (best ?? calibration) : (calibration ?? best);
}
