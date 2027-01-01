import assert from "node:assert/strict";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { HOUR_MS } from "../../hourly.js";
import { Store } from "../store.js";
import { computeDispersion, injectSpot } from "./dispersion.js";
import type { BookImpact } from "./impact.js";
import { PaperLedger } from "./paper.js";

const snapshot = {
  ts: HOUR_MS, venue: "okx", symbol: "BTC", intervalHours: 8,
  fundingRate: 0.001, annualizedPct: 109.5, markPx: 100,
};
const impact = {
  ts: HOUR_MS, venue: "okx", symbol: "BTC", midPx: 100, spreadBps: 2,
  buyBps: [1, 2, 3], sellBps: [2, 3, 4],
};

test("both hourly archives roll back on failure and merge late samples without counting thin fills", () => {
  const store = new Store(":memory:");
  const { db } = store as unknown as { db: Database.Database };
  store.openPaperPosition({
    symbol: snapshot.symbol, shortVenue: snapshot.venue, longVenue: "hyperliquid",
    openedTs: HOUR_MS, notional: 4500, entryShortAnn: 109.5, entryLongAnn: -10,
    entryShortPx: 100, entryLongPx: 99, carryPnl: 1, lastAccrualTs: HOUR_MS + 1,
    lastShortAnn: 100, lastLongAnn: -10, feePaid: 5,
  });
  const positions = store.openPaperPositions();
  store.insert([snapshot]);
  store.insertImpacts([impact]);
  assert.equal(store.prune(2 * HOUR_MS), 0);
  assert.deepEqual(db.prepare("SELECT n, avg_mark_px FROM funding_hour").all(), [{ n: 1, avg_mark_px: 100 }]);
  const cutoff = 2 * HOUR_MS;
  const now = cutoff + 720 * HOUR_MS;
  store.insert([
    { ...snapshot, ts: cutoff - 1, fundingRate: -0.001, annualizedPct: -109.5, markPx: null },
    { ...snapshot, ts: cutoff },
  ]);
  store.insertImpacts([
    { ...impact, ts: cutoff - 1, buyBps: [2, null, null] },
    { ...impact, ts: cutoff },
  ]);
  db.exec(`CREATE TRIGGER interrupt BEFORE DELETE ON book_impacts BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  assert.throws(() => store.prune(now), /interrupted/);
  assert.equal(db.prepare("SELECT COUNT(*) FROM funding_snapshots").pluck().get(), 3);
  assert.equal(db.prepare("SELECT n FROM funding_hour").pluck().get(), 1);
  db.exec("DROP TRIGGER interrupt");
  assert.equal(store.prune(now), 4);
  assert.equal(store.prune(now), 0);
  assert.deepEqual(store.openPaperPositions(), positions);
  assert.deepEqual(store.latest(), [{ ...snapshot, ts: cutoff }]);
  assert.deepEqual(store.latestImpacts(), [{ ...impact, ts: cutoff }]);
  assert.deepEqual(db.prepare(`
    SELECT n, min_funding_rate, max_funding_rate, avg_annualized_pct, n_mark_px, avg_mark_px FROM funding_hour
  `).all(), [{ n: 2, min_funding_rate: -0.001, max_funding_rate: 0.001, avg_annualized_pct: 0, n_mark_px: 1, avg_mark_px: 100 }]);
  store.insertImpacts([{ ...impact, buyBps: [3, 8, null] }]);
  assert.equal(store.prune(now), 1);
  assert.deepEqual(db.prepare(`
    SELECT n, min_buy_10k, max_buy_10k, avg_buy_10k, n_buy_100k, avg_buy_100k FROM impact_hour
  `).all(), [{ n: 3, min_buy_10k: 2, max_buy_10k: 8, avg_buy_10k: 5, n_buy_100k: 1, avg_buy_100k: 3 }]);
});

test("positive perp peaks survive a spot winner and paper gates, not missing or thin depth", () => {
  const store = new Store(":memory:");
  const { db } = store as unknown as { db: Database.Database };
  const paper = new PaperLedger(store, 10_000, 4, 4500);
  const long = { ...impact, venue: "hyperliquid" };
  function tick(ts: number, annualizedPct: number, books: BookImpact[] = [impact, long]) {
    const snaps = injectSpot([
      { ...snapshot, ts, annualizedPct },
      { ...snapshot, ts, venue: long.venue, annualizedPct: 200 },
    ]);
    const board = computeDispersion(snaps, books);
    paper.update(board, snaps, books, ts);
    return board[0];
  }
  tick(1, 1500, [impact]);
  tick(2, 1500, [impact, { ...long, sellBps: [null, null, null] }]);
  tick(3, 201);
  assert.deepEqual(db.prepare("SELECT * FROM opportunity_hour").all(), []);
  const peak = tick(4, 1000);
  assert.equal(peak.strategy, "spot");
  tick(5, 900);
  tick(6, 1000);
  assert.deepEqual(store.openPaperPositions(), []);
  assert.deepEqual(db.prepare("SELECT peak_ts, long_venue, net_ann FROM opportunity_hour").all(), [
    { peak_ts: 4, long_venue: long.venue, net_ann: peak.perp!.netAnnPct },
  ]);
});
