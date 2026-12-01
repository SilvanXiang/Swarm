import type { Mode } from './protocol.ts';

export interface Candidate {
  threads: number;
  outstanding: number;
  outstandingCost: number;
  speed: number | null;
  rtt: number | null;
  bandwidth: number | null;
}
// speed is useful units per millisecond per worker. Bandwidth is bytes per millisecond.
export class Scheduler {
  cursor = 0;
  choose(mode: Mode, nodes: Candidate[], cost: number, bytes: number, remaining: number): number {
    if (mode === 'round-robin') {
      for (let i = 0; i < nodes.length; i++) {
        const k = (this.cursor + i) % nodes.length;
        if (nodes[k].outstanding < nodes[k].threads * 2) {
          this.cursor = (k + 1) % nodes.length;
          return k;
        }
      }
      return -1;
    }
    let winner = -1,
      earliest = Infinity;
    for (let k = 0; k < nodes.length; k++) {
      const n = nodes[k];
      if (n.speed === null) {
        if (!n.outstanding) return k; // one calibration task per new device
        continue;
      }
      const compute = cost / n.speed,
        upload = bytes / (n.bandwidth ?? 4096),
        rtt = n.rtt ?? 2;
      const depth = Math.min(8, Math.max(2, Math.ceil(1 + rtt / Math.max(0.1, compute))));
      const capacity = n.threads * (remaining <= nodes.length * 4 ? 1 : depth);
      if (n.outstanding >= capacity) continue;
      // Estimate the earliest free slot. The new unit itself runs on one thread.
      const queued = Math.max(0, (n.outstandingCost / n.speed - (n.threads - 1) * compute) / n.threads);
      const finish = queued + compute + (1 + n.outstanding) * upload + rtt / 2;
      if (finish < earliest) {
        earliest = finish;
        winner = k;
      }
    }
    return winner;
  }
}
