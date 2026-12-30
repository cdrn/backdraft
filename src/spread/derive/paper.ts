import type { Store } from "../store.js";
import type { Cell } from "../types.js";

// Paper ledger — the latency-tax instrument.
//
// When a route's best net clears the entry threshold at tick T we record
// what the quote promised. At the first tick ≥ T + LATENCY_MS we re-price
// the same route and size and record what we'd actually have netted landing
// that late. The gap, averaged, is the latency tax at this operator's speed.
// A route that has no cell by T + LATENCY_MS + grace settles as UNFILLABLE
// (realized null) rather than as a fake number.
//
// A standing spread is one opportunity, even after settling or restarting.
// Only an observed drop below the threshold re-arms the route.

const BANKROLL_USD = 10_000;

function reserveUsd(c: Cell): number {
  // Atomic swaps reuse their output. Inventory trades must pre-fund both
  // the buy and the equivalent assets to deliver on the sell venue.
  return c.kind === "dex→dex" ? c.size : 2 * c.size;
}

export interface PaperEntry {
  id: number;
  openedTs: number;
  route: string;
  size: number;
  expectedNetBps: number;
  expectedUsd: number;
  reservedUsd: number;
  settledTs: number | null;
  realizedNetBps: number | null;
  realizedUsd: number | null;
}

export interface PaperStats {
  settled: number;
  filled: number;
  unfillable: number;
  pending: number;
  meanExpectedBps: number;
  meanRealizedBps: number;
  latencyTaxBps: number;
  hitRate: number; // fraction of filled entries still net-positive
  realizedUsdTotal: number;
}

export class PaperLedger {
  constructor(
    private store: Store,
    private entryThresholdBps: number,
    private latencyMs: number,
    private graceMs: number,
  ) {}

  update(cells: Cell[], ts: number): void {
    this.store.paperTick(() => {
      let available = BANKROLL_USD;
      const occupied = new Set<string>();
      const deadline = this.latencyMs + this.graceMs;
      for (const e of this.store.pendingPaperEntries()) {
        const elapsed = ts - e.openedTs;
        const fill = elapsed >= this.latencyMs && elapsed <= deadline
          ? cells.find((c) => c.ts === ts && !c.flag && c.route === e.route && c.size === e.size)
          : undefined;
        if (fill || elapsed >= deadline) {
          this.store.settlePaperEntry(e.id, ts, fill?.netBps ?? null, fill?.netUsd ?? null);
        } else {
          occupied.add(e.route);
          available -= e.reservedUsd;
        }
      }

      const latched = this.store.paperAbove();
      const above = new Map<string, boolean>();
      const candidates: Cell[] = [];
      for (const c of cells) {
        if (c.ts !== ts || c.flag || reserveUsd(c) > BANKROLL_USD) continue;
        if (c.netBps < this.entryThresholdBps) {
          if (!above.has(c.route)) above.set(c.route, false);
          continue;
        }
        above.set(c.route, true);
        if (!latched.has(c.route) && !occupied.has(c.route)) candidates.push(c);
      }
      // Missing quotes do not establish a crossing. A crossing we cannot
      // fund is missed, not a standing order to enter on a later tick.
      for (const [route, high] of above) {
        if (high !== latched.has(route)) this.store.setPaperAbove(route, high);
      }

      // Prefer the highest dollar edge across routes. Keep smaller clips
      // in contention when a larger one won't fit the remaining bankroll.
      candidates.sort((a, b) => b.netUsd - a.netUsd || a.size - b.size || a.route.localeCompare(b.route));
      for (const c of candidates) {
        const reservedUsd = reserveUsd(c);
        if (reservedUsd > available || occupied.has(c.route)) continue;
        this.store.openPaperEntry({
          openedTs: ts,
          route: c.route,
          size: c.size,
          expectedNetBps: c.netBps,
          expectedUsd: c.netUsd,
          reservedUsd,
        });
        occupied.add(c.route);
        available -= reservedUsd;
      }
    });
  }
}
