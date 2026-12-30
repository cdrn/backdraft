// Rebuild cells, episodes and the paper ledger from the raw books + DEX
// quotes. Run after changing fee tiers, gas, sizes, thresholds or latency —
// the raw tables are the source of truth, everything else is derived.
//
//   npm run spread:backfill

import "dotenv/config";
import {
  DB_PATH,
  EPISODE_CLOSE_BPS,
  EPISODE_OPEN_BPS,
  EVENT_BPS,
  EVENT_HOLD_MS,
  EVENT_MAX_MS,
  LATENCY_MS,
  MAX_BLOCK_LAG_MS,
  PAIRS,
  POLL_INTERVAL_MS,
  ROUTE_KINDS,
  SIZES_USD,
} from "./config.js";
import { BookHistory } from "./derive/book.js";
import { EpisodeDetector } from "./derive/episodes.js";
import { EventDetector } from "./derive/events.js";
import { PaperLedger } from "./derive/paper.js";
import { computeCells, signalCells, staleChains } from "./derive/spreads.js";
import { Store } from "./store.js";

const store = new Store(DB_PATH);
store.clearCells();
store.clearEpisodes();
store.clearPaperEntries();
const detector = new EpisodeDetector(store, EPISODE_OPEN_BPS, EPISODE_CLOSE_BPS);
// Events are rebuilt from the replayed cells, but only inside the replay
// window: older events' cells are past raw retention and can't be redone.
// Their raw tick capture (event_ticks) can't be recreated retroactively at
// all — it only exists for events the live collector saw — so it is never
// deleted here; captures are re-pointed at the rebuilt event covering them.
const events = new EventDetector(store, { bps: EVENT_BPS, holdMs: EVENT_HOLD_MS, maxMs: EVENT_MAX_MS });
const paper = new PaperLedger(store, EPISODE_OPEN_BPS, LATENCY_MS, POLL_INTERVAL_MS * 3);

// One tick at a time (the raw tables are far bigger than the box's RAM).
const bookHistory = new BookHistory();
const buckets = store.tickBuckets(POLL_INTERVAL_MS);
if (buckets.length) store.clearEventsSince(buckets[0] * POLL_INTERVAL_MS - POLL_INTERVAL_MS / 2);
let n = 0;
for (const b of buckets) {
  const ts = b * POLL_INTERVAL_MS;
  const t = store.rawBetween(ts - POLL_INTERVAL_MS / 2, ts + POLL_INTERVAL_MS / 2);
  const stale = staleChains(t.chainTicks, MAX_BLOCK_LAG_MS);
  const live = stale.size ? t.quotes.filter((q) => !stale.has(q.chain)) : t.quotes;
  const books = t.books.filter((book) => bookHistory.accept(book, ts));
  const cells = computeCells(books, live, PAIRS, SIZES_USD, ts, ROUTE_KINDS, t.marks);
  store.insertCells(cells);
  const signals = signalCells(cells);
  events.update(signals.events, ts);
  detector.update(signals.eligible, ts);
  paper.update(signals.eligible, ts);
  n++;
  if (n % 1000 === 0) console.log(`  ${n}/${buckets.length} ticks`);
}

const link = store.relinkEventTicks();
console.log(`events: ${link.relinked} captures re-linked${link.orphaned.length ? `, orphaned (no rebuilt event covers them, still at /api/events/<id>/ticks): ${link.orphaned.join(",")}` : ""}`);
for (const ev of store.recentEvents(50)) {
  console.log(
    `  event #${ev.id}  ${new Date(ev.openedTs).toISOString()}  ${((ev.lastTs - ev.openedTs) / 1000).toFixed(0)}s  peak ${ev.peakRoute} ${ev.peakBps.toFixed(1)}bps @ $${ev.peakSize.toLocaleString()}  ${ev.routes.length} routes  ${ev.nFlagged} flagged  ${ev.nTicks ?? 0} ticks${ev.closedTs ? "" : "  [OPEN]"}`,
  );
}

const ps = store.paperStats();
console.log(
  `replayed ${n} ticks\npaper: ${ps.settled} settled (${ps.unfillable} unfillable), hit ${(ps.hitRate * 100).toFixed(1)}%, ` +
    `expected ${ps.meanExpectedBps.toFixed(2)} → realized ${ps.meanRealizedBps.toFixed(2)} bps, latency tax ${ps.latencyTaxBps.toFixed(2)} bps`,
);
for (const ep of store.recentEpisodes(200)) {
  const sec = ((ep.closedTs ?? ep.lastTs) - ep.openedTs) / 1000;
  console.log(
    `  ${ep.route}  ${new Date(ep.openedTs).toISOString()}  ${sec.toFixed(0)}s  peak ${ep.peakBps.toFixed(1)}bps  $${ep.peakUsd.toFixed(2)} @ $${ep.peakSize.toLocaleString()}${ep.closedTs ? "" : "  [OPEN]"}`,
  );
}
