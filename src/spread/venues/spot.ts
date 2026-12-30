import { MAX_SNAPSHOT_SKEW_MS, usableBook } from "../derive/book.js";
import type { Book } from "../types.js";

// Status and depth share one deadline. An unresponsive venue must not
// age out all the other books while the collector waits for its requests.
export const BOOK_TIMEOUT_MS = 3_000;

// fetchBooks starts all symbols together. Share only the in-flight product
// list: a stale success must not authorise another tick during maintenance.
export function tradingSymbols(load: (signal: AbortSignal) => Promise<Set<string>>) {
  let pending: Promise<Set<string>> | undefined;
  return (signal: AbortSignal) => pending ??= load(signal).finally(() => { pending = undefined; });
}

export class SpotFeed {
  private sequences = new Map<string, number>();

  snapshot(venue: string, symbol: string, ts: number, sequence: number | undefined,
    depth: { bids: unknown[][]; asks: unknown[][] }): Book | null {
    const now = Date.now();
    if (!(ts > 0 && ts <= now + 1_000 && now - ts <= MAX_SNAPSHOT_SKEW_MS)) return null;
    // IDs can reset on a venue restart, so do not pin a high-water mark.
    if (sequence !== undefined && sequence === this.sequences.get(symbol)) return null;
    const book: Book = {
      ts, venue, symbol,
      bids: depth.bids.map(([p, s]) => [Number(p), Number(s)]),
      asks: depth.asks.map(([p, s]) => [Number(p), Number(s)]),
    };
    if (!usableBook(book, now)) return null;
    if (sequence !== undefined) this.sequences.set(symbol, sequence);
    return book;
  }
}
