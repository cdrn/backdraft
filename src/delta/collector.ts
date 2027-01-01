import { guardStorage } from "../storage.js";
import { DeltaAlert } from "./alerts.js";
import {
  DB_PATH,
  EPISODE_CLOSE_BPS,
  EPISODE_OPEN_BPS,
  EVM_CHAINS,
  HOOD_CONFIG,
  PAIRS,
  POLL_INTERVAL_MS,
  SIZES_USD,
  SOLANA_TOKENS,
} from "./config.js";
import { EpisodeDetector } from "./derive/episodes.js";
import { PaperLedger } from "./derive/paper.js";
import { computeBoard } from "./derive/spreads.js";
import { HoodV4Quoter } from "./quoters/hood-v4.js";
import { KyberQuoter } from "./quoters/kyber.js";
import { JupiterQuoter } from "./quoters/solana.js";
import type { Store } from "./store.js";
import type { Quote, Quoter } from "./types.js";

// Both directions of every pair the chain actually lists — a chain missing
// one pair's token still quotes all its other pairs.
function directionsFor(quoter: Quoter): [string, string][] {
  const symbols =
    quoter.chain === "solana"
      ? Object.keys(SOLANA_TOKENS)
      : quoter.chain === HOOD_CONFIG.name
        ? Object.keys(HOOD_CONFIG.tokens)
        : Object.keys(
            EVM_CHAINS.find((c) => c.name === quoter.chain)?.tokens ?? {},
          );
  return PAIRS.filter(
    (p) => symbols.includes(p.base) && symbols.includes(p.quote),
  ).flatMap((p) => [
    [p.base, p.quote] as [string, string],
    [p.quote, p.base] as [string, string],
  ]);
}

async function collectChain(quoter: Quoter): Promise<Quote[]> {
  const quotes: Quote[] = [];
  // Sequential within a chain to stay polite to public RPCs and Jupiter's
  // free tier; chains run in parallel.
  for (const [tokenIn, tokenOut] of directionsFor(quoter)) {
    for (const size of SIZES_USD) {
      try {
        const q = await quoter.quote(tokenIn, tokenOut, size);
        if (q) quotes.push(q);
      } catch (err) {
        console.error(
          `[${quoter.chain}] ${tokenIn}->${tokenOut} $${size}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }
  return quotes;
}

export function startCollector(store: Store): void {
  const canCollect = guardStorage(DB_PATH, now => store.prune(now));
  const quoters: Quoter[] = [
    ...EVM_CHAINS.map((c) => new KyberQuoter(c)),
    new JupiterQuoter(),
    new HoodV4Quoter(),
  ].filter((q) => directionsFor(q).length > 0);
  const chains = quoters.map((q) => q.chain);

  const alert = new DeltaAlert();
  console.log(`[delta] telegram alerts: ${alert.enabled ? "armed" : "off"}`);
  const detector = new EpisodeDetector(
    store,
    EPISODE_OPEN_BPS,
    EPISODE_CLOSE_BPS,
    {
      onOpen: (ep) => void alert.alertOpen(ep),
      onClose: (ep, ts) => void alert.alertClose(ep, ts),
    },
  );
  const paper = new PaperLedger(store, EPISODE_OPEN_BPS);

  let running = false;
  let startedAt = 0;
  const STALL_MS = POLL_INTERVAL_MS * 3; // self-heal a wedged tick
  const tick = async () => {
    if (!canCollect()) return;
    if (running) {
      if (Date.now() - startedAt < STALL_MS) return; // skip if previous tick still in flight
      console.warn(`[delta] tick stalled ${Math.round((Date.now() - startedAt) / 1000)}s — forcing reset`);
    }
    running = true;
    startedAt = Date.now();
    const tickStart = startedAt;
    try {
      const results = await Promise.all(quoters.map(collectChain));
      if (tickStart !== startedAt) return; // superseded by the stall reset
      const quotes = results.flat();
      const now = Date.now();
      const board = computeBoard(quotes, chains, SIZES_USD, now);
      if (!canCollect()) return;
      store.insert(quotes, board, now);
      detector.update(board, now);
      paper.update(board, now, quotes);
      const summary = quotes
        .filter((q) => q.amountIn === 100_000 && q.tokenIn === "USDC")
        .map((q) => `${q.chain} ${q.bps.toFixed(2)}bps`)
        .join("  ");
      console.log(
        `[tick] ${quotes.length} quotes  USDC->USDT @100k: ${summary}`,
      );
    } finally {
      if (tickStart === startedAt) running = false;
    }
  };

  tick();
  setInterval(tick, POLL_INTERVAL_MS);
}
