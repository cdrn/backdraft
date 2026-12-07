// Shared types for the spread module (cross-venue realizable-spread logger).

// A price level: [price, size in base units].
export type Level = [number, number];

export interface Book {
  ts: number;
  venue: string;
  symbol: string; // venue-native symbol, e.g. "ETH-USDC"
  bids: Level[]; // sorted desc by price
  asks: Level[]; // sorted asc by price
}

export interface SpotVenue {
  name: string;
  // Fetch the top-of-book depth for one pair. Null when the venue doesn't
  // list it; throws on transport errors.
  fetchBook(symbol: string): Promise<Book | null>;
}

// One executable DEX quote: exact-input through the best pool on one DEX.
// `dex` is the venue id ("base/uni", "arbitrum/camelot"); `chain` is
// redundant with it but kept for grouping.
export interface DexQuote {
  ts: number;
  chain: string;
  dex: string;
  pair: string; // "ETH", "BTC", "AERO" — the base asset
  dir: "buy" | "sell"; // buy = USDC→base, sell = base→USDC
  amountIn: number; // USDC (buy) or base units (sell)
  amountOut: number; // base units (buy) or USDC (sell)
  feeTier: number; // fee (uni-style) or tick spacing (slipstream); 0 = single pool
}

// Block the chain's quotes were taken at, per chain per tick. A public RPC
// that falls behind during a fast move serves stale pools that look like a
// DEX lagging the CEX; the lag between wall clock and block timestamp is how
// we tell the two apart.
export interface ChainTick {
  ts: number;
  chain: string;
  blockNumber: number;
  blockTs: number; // ms
  lagMs: number;
}

// One perp mark: the hedge leg of a basis trade (long spot/wrapper, short
// perp, collect funding while the basis converges).
export interface PerpMark {
  ts: number;
  venue: string; // "hl-perp"
  pair: string;
  mark: number;
  oracle: number;
  fundingHourly: number; // fraction per hour, positive = longs pay
}

// Which legs a cell crosses. dex→dex is same-chain and atomic (one tx, no
// inventory); dex→cex / cex→dex / cex→cex carry inventory across venues;
// the two →perp kinds are basis trades: buy spot (or a wrapper) on the first
// venue, short the perp, hold until the basis closes.
export type Kind = "dex→cex" | "cex→dex" | "dex→dex" | "cex→cex" | "dex→perp" | "cex→perp";
export const KINDS: Kind[] = ["dex→cex", "cex→dex", "dex→dex", "cex→cex", "dex→perp", "cex→perp"];

// Venue ids: a CEX is its name ("coinbase"); a DEX is "<chain>/<dex>"; a
// perp venue is "<name>-perp".
export function isDexVenue(v: string): boolean {
  return v.includes("/");
}
export function isPerpVenue(v: string): boolean {
  return v.endsWith("-perp");
}
export function chainOf(dexVenue: string): string {
  return dexVenue.slice(0, dexVenue.indexOf("/"));
}

// One cell of the board: buy `pair` on `buy`, sell it on `sell`, at `size`
// USD in, with the full cost decomposition. `route` is the stable key the
// episode detector, paper ledger and dashboard group by.
export interface Cell {
  ts: number;
  pair: string;
  kind: Kind;
  buy: string; // venue id the asset is bought on
  sell: string; // venue id the asset is sold on
  route: string; // "ETH base/uni→coinbase"
  size: number; // USD notional in
  buyPx: number; // effective USD per base unit on the buy leg
  sellPx: number; // effective USD per base unit on the sell leg
  grossBps: number; // (usdOut / usdIn - 1) * 1e4, before outside costs
  feeBps: number; // CEX fee(s)
  gasBps: number; // DEX gas amortised at this size
  rebalBps: number; // inventory rebalance amortised per clip; for →perp, the exit impact proxy
  costBps: number;
  netBps: number;
  netUsd: number;
  // 0 = normal. 1 = implausible: gross above the pair's maxGrossBps. Kept and
  // stored so a crash-sized dislocation is measured rather than dropped, but
  // excluded from rollups, stats, episodes, paper and the event trigger.
  flag: number;
}

export function routeKey(pair: string, buy: string, sell: string): string {
  return `${pair} ${buy}→${sell}`;
}

export function kindOf(buy: string, sell: string): Kind {
  const b = isDexVenue(buy);
  const s = isDexVenue(sell);
  if (isPerpVenue(sell)) return b ? "dex→perp" : "cex→perp";
  if (b && s) return "dex→dex";
  if (b) return "dex→cex";
  if (s) return "cex→dex";
  return "cex→cex";
}
