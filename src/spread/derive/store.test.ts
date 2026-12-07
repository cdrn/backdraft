import assert from "node:assert/strict";
import { test } from "node:test";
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
  store.rebuildRollups();
  assert.deepEqual(store.routeAgg(now - 3_600_000, 5000).map((a) => a.route), ["ETH base/uni→okx"]);
  assert.deepEqual(Object.keys(store.routeSeries(60, 5000)), ["ETH base/uni→okx"]);
  const board = store.latestCells();
  assert.equal(board.find((c) => c.route === "ETH base/aero→okx")!.flag, 1);
  assert.equal(board.find((c) => c.route === "ETH base/uni→okx")!.flag, 0);
});

test("flagged queries use the partial index", () => {
  const store = new Store(":memory:");
  // reach in for the plan: it must be a SEARCH on idx_cells_flag_ts, never a SCAN
  const db = (store as unknown as { db: { prepare(s: string): { all(...a: unknown[]): { detail: string }[] } } }).db;
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN SELECT ts FROM cells INDEXED BY idx_cells_flag_ts WHERE flag = 1 AND ts >= ? ORDER BY ts DESC LIMIT 5`)
    .all(0)
    .map((r) => r.detail)
    .join(" | ");
  assert.match(plan, /idx_cells_flag_ts/);
  assert.doesNotMatch(plan, /SCAN cells\b(?! USING)/);
});

test("event + ticks round-trip, resume, and prune with the rollup retention", () => {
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
  // raw retention doesn't touch events; rollup retention does
  store.prune(base + 3_600_000, 0);
  assert.equal(store.eventById(id)!.nTicks, 4);
  store.prune(base + 3_600_000, base + 3_600_000);
  assert.equal(store.eventById(id), null);
  assert.equal(store.recentEvents(10).length, 0);
});

test("backfill re-links a capture to the rebuilt event covering it", () => {
  const store = new Store(":memory:");
  const opts = { bps: 50, holdMs: 30_000, maxMs: 3_600_000 };
  const base = 1_000_000_000_000;
  const live = new EventDetector(store, opts);
  const id = live.update([cell(base, "ETH base/uni→okx", 120)], base).captureId!;
  store.insertEventTicks(id, [{ ts: base - 10_000, payload: "{}" }, { ts: base, payload: "{}" }]);
  live.update([], base + 60_000);
  store.clearEventsSince(base - 5_000);
  const rebuilt = new EventDetector(store, opts);
  rebuilt.update([cell(base, "ETH base/uni→okx", 120)], base);
  rebuilt.update([], base + 60_000);
  const link = store.relinkEventTicks();
  assert.deepEqual(link, { relinked: 1, orphaned: [] });
  const ev = store.recentEvents(1)[0];
  assert.ok(ev.id > id, "AUTOINCREMENT: ids are never reused");
  assert.equal(ev.nTicks, 2);
});

test("migration adds the flag column to an existing cells table", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const Database = (await import("better-sqlite3")).default;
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
    assert.equal(store.latestCells()[0].flag, 0);
    store.insertCells([cell(2, "ETH base/uni→okx", 900, 1)]);
    assert.equal(store.flaggedCount(0), 1);
    new Store(path); // idempotent
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
