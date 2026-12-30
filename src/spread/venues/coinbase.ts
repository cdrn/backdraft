import type { Book, SpotVenue } from "../types.js";
import { BOOK_TIMEOUT_MS, SpotFeed, tradingSymbols } from "./spot.js";

const API = "https://api.exchange.coinbase.com/products";
const headers = { "User-Agent": "backdraft-spread", Accept: "application/json" };

interface Product {
  id: string;
  status: string;
  trading_disabled: boolean;
  cancel_only: boolean;
  post_only: boolean;
  limit_only: boolean;
  auction_mode: boolean;
}

// Coinbase Exchange public order book. Level 2 is the FULL aggregated book
// (no size parameter; ~100 KB per pull) — the collector trims it before
// storing. Keyless.
export class CoinbaseVenue implements SpotVenue {
  name = "coinbase";
  private feed = new SpotFeed();
  private trading = tradingSymbols(async (signal) => {
    const res = await fetch(API, { headers, signal });
    if (!res.ok) throw new Error(`coinbase products ${res.status}`);
    const products = (await res.json()) as Product[];
    const symbols = new Set<string>();
    for (const p of products) {
      if (p.status === "online" && !p.trading_disabled && !p.cancel_only && !p.post_only && !p.limit_only && !p.auction_mode)
        symbols.add(p.id);
    }
    return symbols;
  });

  async fetchBook(symbol: string): Promise<Book | null> {
    const signal = AbortSignal.timeout(BOOK_TIMEOUT_MS);
    if (!(await this.trading(signal)).has(symbol)) return null;
    const res = await fetch(`${API}/${symbol}/book?level=2`, { headers, signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`coinbase ${res.status}`);
    const body = (await res.json()) as {
      time: string;
      sequence: number;
      auction_mode: boolean;
      auction: object | null;
      bids: [string, string, number][];
      asks: [string, string, number][];
    };
    if (body.auction_mode || body.auction) return null;
    return this.feed.snapshot(this.name, symbol, Date.parse(body.time), body.sequence, body);
  }
}
