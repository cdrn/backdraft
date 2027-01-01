import { guardStorage } from "../storage.js";
import { FUNDING_DB_PATH, FUNDING_POLL_INTERVAL_MS, SYMBOLS } from "./config.js";
import { computeDispersion, injectSpot } from "./derive/dispersion.js";
import { computeImpact, type BookImpact } from "./derive/impact.js";
import { PaperLedger } from "./derive/paper.js";
import type { Store } from "./store.js";
import type { FundingSnapshot, FundingVenue } from "./types.js";
import { ArcusVenue } from "./venues/arcus.js";
import { DydxVenue } from "./venues/dydx.js";
import { HyperliquidVenue } from "./venues/hyperliquid.js";
import { OkxVenue } from "./venues/okx.js";
import { ParadexVenue } from "./venues/paradex.js";

// Poll every venue in parallel each tick; a venue that errors drops out for
// that tick (logged) without stalling the others. Raw snapshots persist;
// the dispersion board is derived and logged.
export function startCollector(store: Store): void {
  const canCollect = guardStorage(FUNDING_DB_PATH, now => store.prune(now));
  const venues: FundingVenue[] = [
    new HyperliquidVenue(),
    new DydxVenue(),
    new OkxVenue(),
    new ParadexVenue(),
    new ArcusVenue(),
  ];
  console.log(
    `[funding] venues: ${venues.map((v) => `${v.name}(${v.intervalHours}h)`).join(", ")}  symbols: ${SYMBOLS.join(",")}`,
  );
  const paper = new PaperLedger(store);

  const pollVenue = async (v: FundingVenue): Promise<FundingSnapshot[]> => {
    try {
      return await v.poll(SYMBOLS);
    } catch (err) {
      console.error(
        `[${v.name}] poll failed: ${err instanceof Error ? err.message : err}`,
      );
      return [];
    }
  };

  // One L2 book fetch per venue/symbol → depth/slippage impact. Each fetch is
  // isolated; a thin or failed book just drops out (the ledger falls back to
  // flat taker fees for that leg).
  const collectImpacts = async (ts: number): Promise<BookImpact[]> => {
    const jobs: Promise<BookImpact | null>[] = [];
    for (const v of venues) {
      if (!v.fetchBook) continue;
      for (const sym of SYMBOLS) {
        jobs.push(
          v
            .fetchBook(sym)
            .then((book) => (book ? computeImpact(book, v.name, sym, ts) : null))
            .catch((err) => {
              console.error(
                `[${v.name}] book ${sym}: ${err instanceof Error ? err.message : err}`,
              );
              return null;
            }),
        );
      }
    }
    return (await Promise.all(jobs)).filter((x): x is BookImpact => x !== null);
  };

  let running = false;
  let startedAt = 0;
  const STALL_MS = FUNDING_POLL_INTERVAL_MS * 3; // self-heal a wedged tick
  const tick = async () => {
    if (!canCollect()) return;
    if (running) {
      if (Date.now() - startedAt < STALL_MS) return; // previous tick still in flight
      console.warn(`[funding] tick stalled ${Math.round((Date.now() - startedAt) / 1000)}s — forcing reset`);
    }
    running = true;
    startedAt = Date.now();
    const tickStart = startedAt;
    try {
      const snaps = (await Promise.all(venues.map(pollVenue))).flat();
      if (tickStart !== startedAt) return;
      if (snaps.length === 0) {
        console.log("[tick] no snapshots");
        return;
      }
      const now = Date.now();
      if (!canCollect()) return;
      store.insert(snaps);
      const impacts = await collectImpacts(now);
      if (tickStart !== startedAt || !canCollect()) return;
      if (impacts.length) store.insertImpacts(impacts);
      // inject a synthetic spot leg (0% funding) so the board + ledger can
      // model the spot-hedge (cash-and-carry) trade alongside perp–perp.
      const withSpot = injectSpot(snaps);
      const board = computeDispersion(withSpot, impacts);
      paper.update(board, withSpot, impacts, now);
      const top = board
        .slice(0, 3)
        .map(
          (c) =>
            `${c.symbol} ${c.netAnnPct.toFixed(1)}% net (short ${c.shortVenue} ${c.shortAnnPct.toFixed(1)} / long ${c.longVenue} ${c.longAnnPct.toFixed(1)})`,
        )
        .join("  |  ");
      console.log(`[tick] ${snaps.length} snaps  top: ${top}`);
    } finally {
      if (tickStart === startedAt) running = false;
    }
  };

  tick();
  setInterval(tick, FUNDING_POLL_INTERVAL_MS);
}
