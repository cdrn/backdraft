import type { PerpMark } from "../types.js";

// Hyperliquid perp marks + funding, keyless. One request covers every coin.
// `funding` is the current hourly rate as a fraction (positive = longs pay
// shorts), which is what a short-perp basis trade collects.
export const HL_VENUE = "hl-perp";

export class HyperliquidPerps {
  name = HL_VENUE;

  async fetchMarks(coins: { pair: string; coin: string }[]): Promise<PerpMark[]> {
    if (!coins.length) return [];
    const res = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "backdraft-spread" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
    const [meta, ctxs] = (await res.json()) as [
      { universe: { name: string }[] },
      { markPx: string; oraclePx: string; funding: string }[],
    ];
    const ts = Date.now();
    const out: PerpMark[] = [];
    for (const { pair, coin } of coins) {
      const i = meta.universe.findIndex((u) => u.name === coin);
      if (i < 0 || !ctxs[i]) continue;
      const c = ctxs[i];
      const mark = Number(c.markPx);
      if (!(mark > 0)) continue;
      out.push({ ts, venue: this.name, pair, mark, oracle: Number(c.oraclePx), fundingHourly: Number(c.funding) });
    }
    return out;
  }
}
