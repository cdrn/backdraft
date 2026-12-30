import type { Book, Level } from "../types.js";

// A replay tick is the centre of a 10s bucket, not necessarily the instant
// the inputs arrived. Check both distance to the tick and leg-to-leg skew.
export const MAX_SNAPSHOT_SKEW_MS = 5_000;

// Walk a sorted book. Returns null when the book is too thin to fill.

// Sell `qty` base units into bids → USD received.
export function sellInto(bids: Level[], qty: number): number | null {
  let left = qty;
  let usd = 0;
  for (const [px, sz] of bids) {
    const take = Math.min(left, sz);
    usd += take * px;
    left -= take;
    if (left <= 1e-12) return usd;
  }
  return null;
}

// Spend `usd` walking asks → base units received.
export function buyFrom(asks: Level[], usd: number): number | null {
  let left = usd;
  let qty = 0;
  for (const [px, sz] of asks) {
    const cost = px * sz;
    const spend = Math.min(left, cost);
    qty += spend / px;
    left -= spend;
    if (left <= 1e-9) return qty;
  }
  return null;
}

export function mid(bids: Level[], asks: Level[]): number | null {
  if (!bids.length || !asks.length) return null;
  const bid = bids[0][0];
  const ask = asks[0][0];
  if (!(bid > 0 && bid < ask && Number.isFinite(ask))) return null;
  return (bid + ask) / 2;
}

function validSide(levels: Level[], ascending: boolean): boolean {
  let prev = ascending ? 0 : Infinity;
  for (const [px, qty] of levels) {
    if (!(px > 0 && qty > 0 && Number.isFinite(px) && Number.isFinite(qty))) return false;
    if (ascending ? px < prev : px > prev) return false;
    prev = px;
  }
  return true;
}

export function usableBook(b: Book, ts: number): boolean {
  return Math.abs(ts - b.ts) <= MAX_SNAPSHOT_SKEW_MS && mid(b.bids, b.asks) !== null
    && validSide(b.bids, false) && validSide(b.asks, true);
}

function sameSide(a: Level[], b: Level[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
  }
  return true;
}

// Legacy books have local timestamps and no exchange sequence. An unchanged
// price alone is normal; don't re-trade identical depth with a fresh stamp.
// Retain only the last trimmed snapshot per market, never the full L2 feed.
export class BookHistory {
  private last = new Map<string, Book>();

  accept(b: Book, ts: number): boolean {
    if (!usableBook(b, ts)) return false;
    const key = `${b.venue}:${b.symbol}`;
    const prev = this.last.get(key);
    if (prev && b.ts <= prev.ts) return false;
    this.last.set(key, b);
    return !prev || !sameSide(prev.bids, b.bids) || !sameSide(prev.asks, b.asks);
  }
}

// Keep only the levels a clip walk can reach: cumulative notional up to
// `usdCap` (plus the level that crosses it), never fewer than `minLevels`.
// Coinbase's level-2 book is the whole aggregated book — 100 KB per pull —
// and storing it raw filled a 24 GB disk in two days.
export function trimLevels(levels: Level[], usdCap: number, minLevels = 20): Level[] {
  let usd = 0;
  for (let i = 0; i < levels.length; i++) {
    usd += levels[i][0] * levels[i][1];
    if (usd >= usdCap && i + 1 >= minLevels) return levels.slice(0, i + 1);
  }
  return levels;
}
