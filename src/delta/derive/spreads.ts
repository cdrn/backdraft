import {
  MAX_GROSS_BPS,
  MAX_IMPACT_BPS,
  MAX_QUOTE_AGE_MS,
  MAX_QUOTE_SKEW_MS,
  PAIRS,
} from "../config.js";
import { costBps, routeCost } from "../costs.js";

// Round-trip math per pair: buy the quote token with the base token on
// `from` (where it's cheap), sell it back on `to` (where it's rich). Gross
// is the product of the two executable legs; net subtracts the rebalance
// cost model. Net assumes inventory on both sides (instant capture,
// rebalance amortized) — the bridge-through trader pays the same costs but
// also carries `minutes` of spread risk.

export interface LatestQuote {
  ts: number;
  chain: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: number;
  price: number;
}

export interface BoardCell {
  pair: string; // "USDC/USDT"
  from: string;
  to: string;
  size: number;
  buyPrice: number;
  sellPrice: number;
  sellTs: number;
  indicative: boolean;
  grossBps: number;
  costBps: number;
  netBps: number;
  netUsd: number;
  minutes: number;
  via: string;
}

// Validate an exit independently: the source chain might be unavailable
// by the time a paper transfer arrives at its destination.
export class QuoteBook {
  private quotes = new Map<string, LatestQuote>();

  constructor(latest: LatestQuote[], now: number, private refSize: number) {
    for (const q of latest) {
      if (!(q.ts <= now && now - q.ts <= MAX_QUOTE_AGE_MS)) continue;
      const key = `${q.chain}:${q.tokenIn}:${q.tokenOut}:${q.amountIn}`;
      const prev = this.quotes.get(key);
      if (!prev || prev.ts <= q.ts) this.quotes.set(key, q);
    }
  }

  private uncrossed(chain: string, input: string, output: string, size: number) {
    const q = this.quotes.get(`${chain}:${input}:${output}:${size}`);
    const reverse = this.quotes.get(`${chain}:${output}:${input}:${size}`);
    if (!q || !reverse || !(q.price > 0 && reverse.price > 0)) return;
    if (Math.abs(q.ts - reverse.ts) > MAX_QUOTE_SKEW_MS) return;
    // A profitable local round trip can be a stale aggregator path or a
    // shared pool. It isn't evidence of a cross-chain basis in either direction.
    if (q.price * reverse.price > 1 + Number.EPSILON) return;
    return q;
  }

  leg(chain: string, input: string, output: string, size: number) {
    const q = this.uncrossed(chain, input, output, size);
    if (!q || size === this.refSize) return q;
    const ref = this.uncrossed(chain, input, output, this.refSize);
    if (!ref || Math.abs(q.ts - ref.ts) > MAX_QUOTE_SKEW_MS) return;
    if ((ref.price - q.price) * 10_000 > MAX_IMPACT_BPS) return;
    return q;
  }
}

export function computeBoard(
  latest: LatestQuote[],
  chains: string[],
  sizes: number[],
  now = Date.now(),
): BoardCell[] {
  const book = new QuoteBook(latest, now, Math.min(...sizes));
  const cells: BoardCell[] = [];
  for (const pair of PAIRS) {
    const pairName = `${pair.base}/${pair.quote}`;
    for (const from of chains) {
      for (const to of chains) {
        if (from === to) continue;
        const rc = routeCost(pair.base, pair.quote, from, to);
        for (const size of sizes) {
          const buy = book.leg(from, pair.base, pair.quote, size);
          const sell = book.leg(to, pair.quote, pair.base, size);
          if (!buy || !sell || Math.abs(buy.ts - sell.ts) > MAX_QUOTE_SKEW_MS) continue;
          const grossBps = (buy.price * sell.price - 1) * 10_000;
          // A stable round-trip this far from par is a broken quote, not a
          // dislocation — drop it so it never reaches episodes/paper.
          if (Math.abs(grossBps) > MAX_GROSS_BPS) continue;
          const cost = costBps(rc, size);
          const netBps = grossBps - cost;
          cells.push({
            pair: pairName,
            from,
            to,
            size,
            buyPrice: buy.price,
            sellPrice: sell.price,
            sellTs: sell.ts,
            indicative: rc.indicative,
            grossBps,
            costBps: cost,
            netBps,
            netUsd: (netBps / 10_000) * size,
            minutes: rc.minutes,
            via: rc.via,
          });
        }
      }
    }
  }
  return cells;
}
