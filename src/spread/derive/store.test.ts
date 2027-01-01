import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { POLL_INTERVAL_MS } from "../config.js";
import { Store } from "../store.js";
import { EventDetector } from "./events.js";
import type { Cell } from "../types.js";

function cell(ts: number, route: string, netBps: number, flag = 0): Cell {
  return {
    ts, pair: "ETH", kind: "dex→cex", buy: "base/uni", sell: "okx", route, size: 5000,
    buyPx: 1, sellPx: 1, grossBps: netBps + 20, feeBps: 10, gasBps: 0, rebalBps: 10, costBps: 20, netBps,
    netUsd: (netBps / 1e4) * 5000, flag,
  };
}

test("flagged cells are stored and queryable, but kept out of rollups, stats and series", () => {
  const store = new Store(":memory:");
  const now = Date.now();
  store.insertTick([], [], [cell(now - 20_000, "ETH base/uni→okx", 3), cell(now - 20_000, "ETH base/aero→okx", 1200, 1)]);
  store.insertTick([], [], [cell(now - 10_000, "ETH base/uni→okx", 4), cell(now - 10_000, "ETH base/aero→okx", 1100, 1)]);
  assert.equal(store.flaggedCount(now - 3_600_000), 2);
  const f = store.flaggedSince(now - 3_600_000, 10);
  assert.equal(f.length, 2);
  assert.equal(f[0].ts, now - 10_000, "newest first");
  assert.equal(f[0].route, "ETH base/aero→okx");
  assert.equal(f[0].grossBps, 1120);
  const agg = store.routeAgg(now - 3_600_000, 5000);
  assert.deepEqual(agg.map((a) => a.route), ["ETH base/uni→okx"]);
  assert.deepEqual(Object.keys(store.routeSeries(60, 5000)), ["ETH base/uni→okx"]);
  const board = store.latestCells();
  assert.equal(board.find((c) => c.route === "ETH base/aero→okx")!.flag, 1);
  assert.equal(board.find((c) => c.route === "ETH base/uni→okx")!.flag, 0);
});

test("board, current stats and marks only reflect the latest live tick, even when empty", () => {
  const store = new Store(":memory:");
  const now = Date.now();
  const mark = { ts: now - 100, venue: "hl-perp", pair: "ETH", mark: 1, oracle: 1, fundingHourly: 0 };
  store.insertTick([], [], [cell(now - 100, "A", 30)], [], [mark]);
  assert.deepEqual(store.latestMarks(), [mark]);
  store.insertTick([], [], [{ ...cell(now, "B", 7), size: 1000 }]);
  assert.deepEqual(store.latestCells().map((c) => c.route), ["B"]);
  assert.equal(store.routeAgg(now - 1000, 5000)[0].currentNetBps, null);
  assert.deepEqual(store.latestMarks(), []);
  store.insertTick([], [], []);
  assert.deepEqual(store.latestCells(), []);
  assert.equal(store.routeAgg(now - 1000, 1000)[0].currentNetBps, null);
  assert.equal(store.cellsSince(now - 1000).length, 2);
});

test("collector stalls and historical replay cannot publish stale prices", () => {
  const store = new Store(":memory:");
  const ts = Date.now() - 3 * POLL_INTERVAL_MS;
  store.insertTick([], [], [cell(ts, "A", 30)], [], [
    { ts, venue: "hl-perp", pair: "ETH", mark: 1, oracle: 1, fundingHourly: 0 },
  ]);
  assert.deepEqual(store.latestMarks(), []);
  assert.deepEqual(store.latestCells(), []);
  assert.equal(store.routeAgg(ts, 5000)[0].currentNetBps, null);
  store.insertCells([cell(Date.now(), "A", 20)]);
  assert.deepEqual(store.latestCells(), []);
  assert.equal(store.routeAgg(ts, 5000)[0].currentNetBps, null);
});

test("flagged queries use the partial index", () => {
  const store = new Store(":memory:");
  // reach in for the plan: it must be a SEARCH on idx_cells_flag_ts, never a SCAN
  const plan = store["db"]
    .prepare<[number], { detail: string }>(`EXPLAIN QUERY PLAN SELECT ts FROM cells INDEXED BY idx_cells_flag_ts WHERE flag = 1 AND ts >= ? ORDER BY ts DESC LIMIT 5`)
    .all(0)
    .map((r) => r.detail)
    .join(" | ");
  assert.match(plan, /idx_cells_flag_ts/);
  assert.doesNotMatch(plan, /SCAN cells\b(?! USING)/);
});

test("event + ticks round-trip, resume and survive raw expiry", () => {
  const store = new Store(":memory:");
  const det = new EventDetector(store, { bps: 50, holdMs: 30_000, maxMs: 3_600_000 });
  const base = 1_000_000_000_000;
  const r = det.update([cell(base, "ETH base/uni→okx", 120), cell(base, "ETH base/aero→okx", 1500, 1)], base);
  assert.ok(r.opened && r.captureId !== null);
  const id = r.captureId!;
  store.insertEventTicks(id, [
    { ts: base - 20_000, payload: JSON.stringify({ books: [], quotes: [], chainTicks: [], marks: [], cells: [] }) },
    { ts: base - 10_000, payload: "{}" },
    { ts: base, payload: JSON.stringify({ cells: [{ route: "ETH base/uni→okx" }] }) },
  ]);
  // open event survives a restart
  const resumed = store.openEvent()!;
  assert.equal(resumed.id, id);
  assert.equal(resumed.nFlagged, 1);
  assert.equal(resumed.maxFlaggedGross, 1520);
  assert.deepEqual(resumed.routes, ["ETH base/uni→okx"]);
  assert.deepEqual(resumed.chains, ["base"]);
  const det2 = new EventDetector(store, { bps: 50, holdMs: 30_000, maxMs: 3_600_000 }, {}, resumed);
  assert.equal(det2.update([cell(base + 10_000, "ETH base/uni→okx", 200)], base + 10_000).captureId, id);
  store.insertEventTicks(id, [{ ts: base + 10_000, payload: "{}" }]);
  det2.update([], base + 60_000); // past the hold → closed
  const ev = store.eventById(id)!;
  assert.equal(ev.peakBps, 200);
  assert.equal(ev.closedTs, base + 10_000 + 30_000);
  assert.equal(ev.nTicks, 4);
  assert.equal(ev.firstTickTs, base - 20_000);
  assert.equal(ev.lastTickTs, base + 10_000);
  assert.equal(store.openEvent(), null);
  const list = store.recentEvents(10);
  assert.equal(list.length, 1);
  assert.equal(list[0].nTicks, 4);
  // paging through the capture in ts order
  const seen: number[] = [];
  for (let t = store.nextEventTick(id, -Infinity); t; t = store.nextEventTick(id, t.ts)) seen.push(t.ts);
  assert.deepEqual(seen, [base - 20_000, base - 10_000, base, base + 10_000]);
  store.prune(base + 400 * 86_400_000);
  assert.deepEqual(store.eventById(id), ev);
  assert.deepEqual(store.recentEvents(10), list);
});

test("backfill refuses to replace existing history", () => {
  const dir = mkdtempSync(join(tmpdir(), "spread-replay-"));
  try {
    const path = join(dir, "live.db");
    const live = new Store(path);
    live.insertCells([cell(1, "live", 5)]);
    assert.throws(() => Store.createReplay(path), { code: "EEXIST" });
    const replay = Store.createReplay(join(dir, "output.db"));
    replay.insertCells([cell(1, "replayed", -1)]);
    assert.deepEqual(live.cellsSince(0), [cell(1, "live", 5)]);
    assert.deepEqual(replay.cellsSince(0), [cell(1, "replayed", -1)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only complete hours past five days expire; unflagged profits and history survive", () => {
  const store = new Store(":memory:");
  const db = store["db"];
  const cutoff = Date.UTC(2000, 11, 5, 12);
  const now = cutoff + 5 * 86_400_000 + 3_599_999;
  for (const ts of [cutoff - 1, cutoff]) {
    store.insertTick(
      [{ ts, venue: "okx", symbol: "ETH", bids: [], asks: [] }],
      [{ ts, chain: "base", dex: "base/uni", pair: "ETH", dir: "buy", amountIn: 100, amountOut: 1, feeTier: 500 }],
      [cell(ts, "profit", 0.01), cell(ts, "flat", 0), cell(ts, "loss", -1), cell(ts, "flagged", 900, 1)],
      [{ ts, chain: "base", blockNumber: 1, blockTs: ts, lagMs: 0 }],
      [{ ts, venue: "hl-perp", pair: "ETH", mark: 1, oracle: 1, fundingHourly: 0 }],
    );
  }
  const ep = store.openEpisode({ route: "profit", openedTs: cutoff - 1, lastTs: cutoff - 1, peakBps: 5, peakUsd: 2.5, peakSize: 5000 });
  store.closeEpisode(ep.id, cutoff);
  const history = store.routeAgg(0, 5000);
  const evidence = db.prepare("SELECT * FROM cells WHERE ts < ? AND route = 'profit'").get(cutoff);
  assert.equal(store.prune(now), 8);
  assert.equal(store.prune(now), 0);
  for (const rows of Object.values(store.rawBetween(0, now))) assert.deepEqual(rows.map((r) => r.ts), [cutoff]);
  assert.deepEqual(store.cellsSince(0).map((c) => c.ts), [cutoff, cutoff, cutoff, cutoff]);
  assert.deepEqual(db.prepare("SELECT * FROM cell_opportunities").all(), [evidence]);
  assert.equal(store.prune(now + 1), 8);
  assert.deepEqual(db.prepare("SELECT ts FROM cell_opportunities ORDER BY ts").pluck().all(), [cutoff - 1, cutoff]);
  assert.deepEqual(store.routeAgg(0, 5000), history);
  assert.deepEqual(store.recentEpisodes(1), [{ ...ep, closedTs: cutoff }]);
});

test("expiry resumes within a single timestamp and rolls back if archiving fails", () => {
  const store = new Store(":memory:");
  const db = store["db"];
  const now = 6 * 86_400_000;
  store.insertCells(Array<Cell>(10_001).fill(cell(1, "profit", 1)));
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON cell_opportunities BEGIN SELECT RAISE(ABORT, 'archive unavailable'); END`);
  assert.throws(() => store.prune(now), /archive unavailable/);
  db.exec("DROP TRIGGER fail");
  assert.equal(store.prune(now), 10_000);
  assert.equal(store.prune(now), 1);
  assert.equal(store.prune(now), 0);
  assert.equal(db.prepare("SELECT count(DISTINCT id) FROM cell_opportunities").pluck().get(), 10_001);
});

test("migration adds the flag column without replaying or publishing old cells", () => {
  const dir = mkdtempSync(join(tmpdir(), "spread-mig-"));
  const path = join(dir, "s.db");
  try {
    const old = new Database(path);
    old.exec(`CREATE TABLE cells (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, pair TEXT NOT NULL, kind TEXT NOT NULL, buy TEXT NOT NULL,
      sell TEXT NOT NULL, route TEXT NOT NULL, size REAL NOT NULL, buy_px REAL NOT NULL, sell_px REAL NOT NULL, gross_bps REAL NOT NULL,
      fee_bps REAL NOT NULL, gas_bps REAL NOT NULL, rebal_bps REAL NOT NULL, cost_bps REAL NOT NULL, net_bps REAL NOT NULL, net_usd REAL NOT NULL);
      INSERT INTO cells (ts, pair, kind, buy, sell, route, size, buy_px, sell_px, gross_bps, fee_bps, gas_bps, rebal_bps, cost_bps, net_bps, net_usd)
      VALUES (1, 'ETH', 'dex→cex', 'base/uni', 'okx', 'ETH base/uni→okx', 5000, 1, 1, 1, 0, 0, 0, 0, 1, 0.5);`);
    old.close();
    const store = new Store(path);
    assert.equal(store.cellsSince(0)[0].flag, 0);
    assert.deepEqual(store.latestCells(), []);
    assert.deepEqual(store.routeAgg(0, 5000), []);
    store.insertCells([cell(2, "ETH base/uni→okx", 900, 1)]);
    assert.equal(store.flaggedCount(0), 1);
    new Store(path); // idempotent
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 tables are archived before migration; old quotes replay without a history rewrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "spread-v1-"));
  const path = join(dir, "s.db");
  try {
    const old = new Database(path);
    old.exec(`
      CREATE TABLE dex_quotes (id INTEGER PRIMARY KEY, ts INTEGER, chain TEXT, pair TEXT,
        dir TEXT, amount_in REAL, amount_out REAL, fee_tier INTEGER);
      INSERT INTO dex_quotes VALUES (1, 10, 'base', 'ETH', 'buy', 100, 1, 500);
      CREATE TRIGGER protect_quotes BEFORE UPDATE ON dex_quotes BEGIN SELECT RAISE(ABORT, 'history rewritten'); END;
      CREATE TABLE cells (ts INTEGER, chain TEXT, cex TEXT, dir TEXT);
      CREATE INDEX idx_cells_ts ON cells(ts);
      INSERT INTO cells VALUES (10, 'base', 'okx', 'buy');
      CREATE TABLE paper_entries (id INTEGER PRIMARY KEY, settled_ts INTEGER);
      CREATE INDEX idx_paper_settled ON paper_entries(settled_ts);
      INSERT INTO paper_entries VALUES (1, 10);
    `);
    old.close();
    const store = new Store(path);
    assert.equal(store.rawBetween(0, 20).quotes[0].dex, "base/uni");
    store.insertCells([cell(20, "A", 5)]);
    const reopened = new Store(path);
    assert.equal(reopened.cellsSince(0)[0].route, "A");
    assert.equal(reopened.rawBetween(0, 20).quotes[0].dex, "base/uni");
    const db = new Database(path, { readonly: true });
    assert.equal(db.prepare("SELECT chain FROM cells_v1").pluck().get(), "base");
    assert.equal(db.prepare("SELECT settled_ts FROM paper_entries_v1").pluck().get(), 10);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uncapped paper history is retained but never settled, counted or replayed as current", () => {
  const dir = mkdtempSync(join(tmpdir(), "spread-paper-mig-"));
  const path = join(dir, "s.db");
  try {
    const old = new Database(path);
    old.exec(`
      CREATE TABLE paper_entries (id INTEGER PRIMARY KEY, opened_ts INTEGER, route TEXT, size REAL,
        expected_net_bps REAL, expected_usd REAL, settled_ts INTEGER, realized_net_bps REAL, realized_usd REAL);
      INSERT INTO paper_entries VALUES (1, 1, 'A', 100000, 10, 100, NULL, NULL, NULL);
      INSERT INTO paper_entries VALUES (2, 2, 'B', 100000, 10, 100, 3, 10, 100);
    `);
    old.close();
    const store = new Store(path);
    assert.deepEqual(store.pendingPaperEntries(), []);
    assert.deepEqual(store.recentPaperEntries(10), []);
    assert.equal(store.paperStats().pending, 0);
    assert.equal(store.paperStats().settled, 0);
    store.prune(6 * 86_400_000);
    const db = new Database(path, { readonly: true });
    assert.deepEqual(db.prepare("SELECT settled_ts FROM paper_entries ORDER BY id").pluck().all(), [null, 3]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
