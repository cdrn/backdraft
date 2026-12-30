import type { Book, SpotVenue } from "../types.js";
import { BOOK_TIMEOUT_MS, SpotFeed, tradingSymbols } from "./spot.js";

// OKX spot order book, up to 400 levels keyless; we ask for 50.
export class OkxVenue implements SpotVenue {
  name = "okx";
  private feed = new SpotFeed();
  private trading = tradingSymbols(async (signal) => {
    const res = await fetch("https://www.okx.com/api/v5/public/instruments?instType=SPOT", { signal });
    if (!res.ok) throw new Error(`okx instruments ${res.status}`);
    const body = (await res.json()) as {
      code: string;
      data: { instId: string; state: string; contTdSwTime: string; auctionEndTime: string }[];
    };
    if (body.code !== "0") throw new Error(`okx instruments ${body.code}`);
    const now = Date.now();
    const symbols = new Set<string>();
    for (const d of body.data) {
      if (d.state === "live" && !(Number(d.contTdSwTime) > now || Number(d.auctionEndTime) > now))
        symbols.add(d.instId);
    }
    return symbols;
  });

  async fetchBook(symbol: string): Promise<Book | null> {
    const signal = AbortSignal.timeout(BOOK_TIMEOUT_MS);
    if (!(await this.trading(signal)).has(symbol)) return null;
    const res = await fetch(`https://www.okx.com/api/v5/market/books?instId=${symbol}&sz=50`, { signal });
    if (!res.ok) throw new Error(`okx ${res.status}`);
    const body = (await res.json()) as {
      code: string;
      data?: { ts: string; seqId: number; bids: string[][]; asks: string[][] }[];
    };
    const d = body.data?.[0];
    if (body.code !== "0" || !d) return null;
    return this.feed.snapshot(this.name, symbol, Number(d.ts), d.seqId, d);
  }
}
