import { MAX_QUOTE_AGE_MS } from "../config.js";
import type { Store } from "../store.js";
import type { BoardCell } from "./spreads.js";

// Episode detection: a route "opens" when its best net spread crosses the
// open threshold and closes when it falls back under the close threshold
// (hysteresis so flicker doesn't spam the catalog). State lives in the DB —
// open episodes have closed_ts NULL — so restarts and backfills work.

export interface Episode {
  id: number;
  route: string;
  openedTs: number;
  closedTs: number | null;
  peakBps: number;
  peakSize: number;
  peakUsd: number;
  lastTs: number;
}

export interface EpisodeHandlers {
  onOpen?: (ep: Episode) => void;
  onClose?: (ep: Episode, ts: number) => void;
}

export class EpisodeDetector {
  private open = new Map<string, Episode>();

  constructor(
    private store: Store,
    private openBps: number,
    private closeBps: number,
    private handlers: EpisodeHandlers = {},
  ) {
    for (const ep of store.openEpisodes()) this.open.set(ep.route, ep);
  }

  update(cells: BoardCell[], ts: number): void {
    // Only compare dollar returns among cells that actually clear the
    // threshold. Keep peak dollars, bps and size from the very same quote.
    const best = new Map<string, BoardCell>();
    for (const c of cells) {
      if (c.indicative) continue;
      const route = `${c.pair} ${c.from}→${c.to}`;
      const prev = best.get(route);
      if (!prev || (c.netBps >= this.openBps
        ? prev.netBps < this.openBps || c.netUsd > prev.netUsd
        : c.netBps > prev.netBps)) best.set(route, c);
    }

    // A missing or invalid market is not a live episode and not an observed
    // price reversal. Retire it at its last observation without an alert.
    for (const [route, ep] of this.open) {
      if (!best.has(route) || ts - ep.lastTs > MAX_QUOTE_AGE_MS) {
        this.store.closeEpisode(ep.id, ep.lastTs);
        this.open.delete(route);
      }
    }

    for (const [route, cell] of best) {
      const ep = this.open.get(route);
      if (ep) {
        if (cell.netBps < this.closeBps) {
          this.store.closeEpisode(ep.id, ts);
          this.open.delete(route);
          this.handlers.onClose?.(ep, ts);
        } else if (cell.netBps >= this.openBps && cell.netUsd > ep.peakUsd) {
          ep.peakBps = cell.netBps;
          ep.peakSize = cell.size;
          ep.peakUsd = cell.netUsd;
          ep.lastTs = ts;
          this.store.updateEpisodePeak(ep);
        } else {
          ep.lastTs = ts;
          this.store.touchEpisode(ep.id, ts);
        }
      } else if (cell.netBps >= this.openBps) {
        const created = this.store.openEpisode({
          route,
          openedTs: ts,
          peakBps: cell.netBps,
          peakSize: cell.size,
          peakUsd: cell.netUsd,
          lastTs: ts,
        });
        this.open.set(route, created);
        this.handlers.onOpen?.(created);
      }
    }
  }
}
