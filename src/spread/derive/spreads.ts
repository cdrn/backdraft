import { MAX_GROSS_BPS } from "../config.js";
import { clipCost } from "../costs.js";
import type { Book, Cell, ChainTick, DexQuote, Kind, PerpMark } from "../types.js";
import { chainOf, isDexVenue, isPerpVenue, KINDS, kindOf, routeKey } from "../types.js";
import { buyFrom, MAX_SNAPSHOT_SKEW_MS, mid, sellInto, usableBook } from "./book.js";

// A sell is a local adjustment to a quote for this clip, never a price
// oracle for another size. Cap both the notional mismatch and the scaling.
const MAX_SELL_ADJUSTMENT = 0.01;

// Board math. For every pair, every ordered (buy venue, sell venue) pair of
// venues that both quote it, at every size:
//
//   buy leg   spend `size` USD on the buy venue for q base units
//             CEX: walk the asks.  DEX: the exact-input buy quote at `size`.
//   sell leg  sell q on the sell venue for USD
//             CEX: walk the bids.  DEX: the reference sell quote (taken at
//             size / CEX mid so every quote for a tick fits in one
//             multicall) scaled linearly to q. The error is second-order
//             (impact is near-linear over a few bps of qty difference).
//
//   gross = usdOut / size - 1
//
// Gross is pure price. Costs (CEX fee, gas, rebalance, tip) live in costs.ts
// and are subtracted here so every cell carries the full decomposition.
// dex→dex is only computed within one chain: cross-chain isn't atomic, it's
// the inventory trade with a bridge in the middle, and we don't model that.
//
// →perp cells are basis trades: buy the asset (or its wrapper) on the first
// venue, short the perp at mark. gross = qty × mark / size − 1 is the
// wrapper/spot discount to the perp; rebalBps carries half the spot round
// trip as the exit-impact proxy. Funding is not in the cell — it's carry on
// top, reported from the raw marks.

export interface PairLike {
  pair: string;
  cex: Record<string, string>;
  perp?: Record<string, string>;
  maxGrossBps?: number;
}

// Use the same reference when requesting sells and matching them on replay.
export function referenceMid(books: Book[], pair: PairLike): number | null {
  let total = 0;
  let count = 0;
  for (const b of books) {
    if (pair.cex[b.venue] !== b.symbol) continue;
    const price = mid(b.bids, b.asks);
    if (price === null) continue;
    total += price;
    count++;
  }
  return count ? total / count : null;
}

// A mark is not a fill. A cbBTC/WBTC discount to native BTC requires
// redemption, unlike comparing two pools of the same wrapper on one chain.
export function isPaperEligible(c: Pick<Cell, "pair" | "kind" | "flag">): boolean {
  if (c.flag || c.kind === "cex→perp" || c.kind === "dex→perp") return false;
  return c.pair !== "BTC" || (c.kind !== "cex→dex" && c.kind !== "dex→cex");
}

export function signalCells(cells: Cell[]): { eligible: Cell[]; events: Cell[] } {
  const eligible = cells.filter(isPaperEligible);
  // EventDetector counts flagged outliers as context but never triggers on
  // them. Keep that diagnostic without letting basis marks qualify.
  const flagged = cells.filter((c) => c.flag);
  return { eligible, events: flagged.length ? eligible.concat(flagged) : eligible };
}

// Chains whose block timestamp trails the wall clock by more than maxLagMs on
// this tick. Their quotes are not to be turned into cells.
export function staleChains(ticks: ChainTick[], maxLagMs: number): Set<string> {
  return new Set(ticks.filter((t) => t.lagMs > maxLagMs).map((t) => t.chain));
}

export function computeCells(
  books: Book[],
  quotes: DexQuote[],
  pairs: PairLike[],
  sizes: number[],
  ts: number,
  kinds: Kind[] = KINDS,
  marks: PerpMark[] = [],
): Cell[] {
  const cells: Cell[] = [];
  const want = new Set(kinds);
  const fresh = books.filter((b) => usableBook(b, ts));

  for (const p of pairs) {
    const maxGross = p.maxGrossBps ?? MAX_GROSS_BPS;
    // A rounded replay bucket can contain two snapshots of one venue.
    // Use only the latest batch, not an older quote for a missing size.
    const times = new Map<string, number>();
    const observe = (venue: string, at: number) => {
      if (Math.abs(at - ts) <= MAX_SNAPSHOT_SKEW_MS && at > (times.get(venue) ?? -Infinity))
        times.set(venue, at);
    };
    for (const b of fresh) if (p.cex[b.venue] === b.symbol) observe(b.venue, b.ts);
    for (const q of quotes) if (q.pair === p.pair) observe(q.dex, q.ts);
    for (const m of marks) if (m.pair === p.pair) observe(m.venue, m.ts);
    const pbooks = fresh.filter((b) => p.cex[b.venue] === b.symbol && times.get(b.venue) === b.ts);
    const pquotes = quotes.filter((q) => q.pair === p.pair && times.get(q.dex) === q.ts);
    const pmarks = marks.filter((m) => m.pair === p.pair && times.get(m.venue) === m.ts);
    const ref = referenceMid(pbooks, p);

    // ---- leg helpers ----
    const buyLeg = (venue: string, size: number): number | null => {
      if (isPerpVenue(venue)) return null; // perps are only ever the hedge leg
      if (isDexVenue(venue)) {
        const q = pquotes.find(
          (x) => x.dex === venue && x.dir === "buy" && Math.abs(x.amountIn - size) <= size * 1e-9,
        );
        return q && q.amountOut > 0 ? q.amountOut : null;
      }
      const book = pbooks.find((b) => b.venue === venue)!;
      return buyFrom(book.asks, size);
    };
    const sellLeg = (venue: string, qty: number, size: number): number | null => {
      if (isPerpVenue(venue)) {
        const m = pmarks.find((x) => x.venue === venue);
        return m ? qty * m.mark : null;
      }
      if (isDexVenue(venue)) {
        const target = ref === null ? qty : size / ref;
        let sq: DexQuote | undefined;
        let distance = target * MAX_SELL_ADJUSTMENT;
        for (const q of pquotes) {
          if (q.dex !== venue || q.dir !== "sell" || !(q.amountIn > 0 && q.amountOut > 0)) continue;
          const diff = Math.abs(q.amountIn - target);
          if (diff <= distance) {
            sq = q;
            distance = diff;
          }
        }
        if (!sq || Math.abs(qty - sq.amountIn) > sq.amountIn * MAX_SELL_ADJUSTMENT) return null;
        // Even near-adjacent user-configured clips must not share a quote.
        // Without a CEX reference only an unambiguous local match is usable.
        const notional = ref === null ? size : sq.amountIn * ref;
        const tolerance = ref === null ? size * MAX_SELL_ADJUSTMENT * 2 : Math.abs(notional - size);
        if (sizes.some((s) => s !== size && Math.abs(s - notional) <= tolerance)) return null;
        return sq.amountOut * (qty / sq.amountIn);
      }
      const book = pbooks.find((b) => b.venue === venue)!;
      return sellInto(book.bids, qty);
    };

    for (const [buy, buyTs] of times) {
      for (const [sell, sellTs] of times) {
        if (buy === sell || Math.abs(buyTs - sellTs) > MAX_SNAPSHOT_SKEW_MS) continue;
        const kind = kindOf(buy, sell);
        if (!want.has(kind)) continue;
        if (kind === "dex→dex" && chainOf(buy) !== chainOf(sell)) continue;
        for (const size of sizes) {
          const qty = buyLeg(buy, size);
          if (qty === null || !(qty > 0)) continue;
          const usdOut = sellLeg(sell, qty, size);
          if (usdOut === null || !(usdOut > 0)) continue;
          const grossBps = (usdOut / size - 1) * 10_000;
          if (!Number.isFinite(grossBps) || grossBps < -maxGross) continue;
          // Above the sanity bound is either a broken quote or a crash-sized
          // dislocation (Dec 2026: Base pools 1.5–13% under CEX). We can't tell
          // which from one cell, so it's kept and flagged instead of dropped.
          // Below −bound is thin-pool impact or a broken quote; the mirror
          // route of any real dislocation is the positive one, so those still
          // go (storing them would be DEGEN-at-$100k noise on every tick).
          const flag = grossBps > maxGross ? 1 : 0;
          const cost = clipCost(buy, sell, size);
          if (isPerpVenue(sell)) {
            // exit-impact proxy: half of the spot leg's own round trip now
            const back = sellLeg(buy, qty, size);
            if (back === null) continue;
            cost.rebalBps = Math.max(0, ((size - back) / size) * 10_000) / 2;
            cost.totalBps = cost.feeBps + cost.gasBps + cost.rebalBps;
          }
          const netBps = grossBps - cost.totalBps;
          cells.push({
            ts,
            pair: p.pair,
            kind,
            buy,
            sell,
            route: routeKey(p.pair, buy, sell),
            size,
            buyPx: size / qty,
            sellPx: usdOut / qty,
            grossBps,
            feeBps: cost.feeBps,
            gasBps: cost.gasBps,
            rebalBps: cost.rebalBps,
            costBps: cost.totalBps,
            netBps,
            netUsd: (netBps / 10_000) * size,
            flag,
          });
        }
      }
    }
  }
  return cells;
}

// Best cell per route (by net bps) — the unit the episode detector and paper
// ledger reason about.
export function bestPerRoute(cells: Cell[]): Map<string, Cell> {
  const best = new Map<string, Cell>();
  for (const c of cells) {
    const prev = best.get(c.route);
    if (!prev || c.netBps > prev.netBps) best.set(c.route, c);
  }
  return best;
}
