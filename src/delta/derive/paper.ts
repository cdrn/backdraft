import { MAX_GROSS_BPS, MAX_QUOTE_AGE_MS, SIZES_USD } from "../config.js";
import { supportedRoute } from "../costs.js";
import type { Store } from "../store.js";
import { QuoteBook, type BoardCell, type LatestQuote } from "./spreads.js";

// Entry spends base on the source chain immediately. Only the destination
// sale is exposed to transit; never substitute another size or a new buy.
const SETTLE_GRACE_MS = 15 * 60_000;

export interface PaperEntry {
  id: number;
  openedTs: number;
  route: string;
  size: number;
  expectedNetBps: number;
  expectedUsd: number;
  entryBuy: number | null; // null on legacy trades that repriced both legs
  entryCostBps: number | null;
  settledTs: number | null;
  realizedNetBps: number | null;
  realizedUsd: number | null;
}

export interface PaperStats {
  settled: number;
  pending: number;
  unfilled: number;
  legacy: number;
  meanExpectedBps: number;
  meanRealizedBps: number;
  meanSlippageBps: number;
  hitRate: number; // fraction still net-positive after latency
  realizedUsdTotal: number;
}

export class PaperLedger {
  constructor(
    private store: Store,
    private entryThresholdBps: number,
  ) {}

  update(cells: BoardCell[], ts: number, quotes?: LatestQuote[]): void {
    const pendingRoutes = new Set<string>();
    let book: QuoteBook | undefined;
    for (const e of this.store.pendingPaperEntries()) {
      const rc = supportedRoute(e.route);
      if (!rc || e.entryBuy === null || e.entryCostBps === null) {
        // No safe settlement for an assumed rail or a pre-migration entry.
        this.store.settlePaperEntry(e.id, ts, null, null);
        continue;
      }

      const arrival = e.openedTs + rc.minutes * 60_000;
      const deadline = arrival + SETTLE_GRACE_MS;
      if (ts < arrival) {
        pendingRoutes.add(e.route);
        continue;
      }

      // A board cell already contains a validated exit. If the source leg
      // has vanished or gone bad, check the destination quotes on their own.
      const cell = cells.find(
        (c) => !c.indicative && c.size === e.size && `${c.pair} ${c.from}→${c.to}` === e.route,
      );
      let sell = cell?.sellPrice;
      let sellTs = cell?.sellTs;
      if (!cell && quotes) {
        book ??= new QuoteBook(quotes, ts, Math.min(...SIZES_USD));
        const [pair, chains] = e.route.split(" ");
        const [base, quote] = pair.split("/");
        const exit = book.leg(chains.split("→")[1], quote, base, e.size);
        sell = exit?.price;
        sellTs = exit?.ts;
      }

      if (sell !== undefined && sellTs !== undefined && sellTs >= arrival &&
          sellTs <= deadline && sellTs <= ts && ts - sellTs <= MAX_QUOTE_AGE_MS) {
        const grossBps = (e.entryBuy * sell - 1) * 10_000;
        if (Math.abs(grossBps) <= MAX_GROSS_BPS) {
          const netBps = grossBps - e.entryCostBps;
          this.store.settlePaperEntry(e.id, sellTs, netBps, (netBps / 10_000) * e.size);
          continue;
        }
      }
      if (ts < deadline) pendingRoutes.add(e.route);
      else this.store.settlePaperEntry(e.id, ts, null, null);
    }

    // One in-flight position per route, at the best qualifying dollar size.
    const bySize = new Map<string, BoardCell>();
    for (const c of cells) {
      if (c.indicative || c.netBps < this.entryThresholdBps) continue;
      const route = `${c.pair} ${c.from}→${c.to}`;
      if (pendingRoutes.has(route)) continue;
      const prev = bySize.get(route);
      if (!prev || c.netUsd > prev.netUsd) bySize.set(route, c);
    }
    for (const [route, c] of bySize) {
      this.store.openPaperEntry({
        openedTs: ts,
        route,
        size: c.size,
        entryBuy: c.buyPrice,
        entryCostBps: c.costBps,
        expectedNetBps: c.netBps,
        expectedUsd: c.netUsd,
      });
    }
  }
}
