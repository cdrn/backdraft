import type { Book, SpotVenue } from "../types.js";
import { BOOK_TIMEOUT_MS, SpotFeed } from "./spot.js";

// Binance.com spot depth. Returns HTTP 451 from US IPs — opt in via
// SPREAD_CEX when the collector runs somewhere it's reachable.
export class BinanceVenue implements SpotVenue {
  name = "binance";
  private feed = new SpotFeed();

  async fetchBook(symbol: string): Promise<Book | null> {
    const res = await fetch(
      `https://api.binance.com/api/v3/depth?symbol=${symbol}&limit=50&symbolStatus=TRADING`,
      { signal: AbortSignal.timeout(BOOK_TIMEOUT_MS) },
    );
    if (res.status === 451) throw new Error("binance geoblocked (451)");
    if (!res.ok) throw new Error(`binance ${res.status}`);
    // REST depth has no matching-engine timestamp. Bound response age by
    // the server Date and require a new update id on subsequent polls.
    const body = (await res.json()) as { lastUpdateId: number; bids: string[][]; asks: string[][] };
    return this.feed.snapshot(this.name, symbol, Date.parse(res.headers.get("date") ?? ""), body.lastUpdateId, body);
  }
}
