import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../store.js";
import type { Cell } from "../types.js";
import { PaperLedger } from "./paper.js";

function cell(ts: number, route: string, netBps: number, size = 5000, kind: Cell["kind"] = "dex→cex"): Cell {
  return {
    ts, route, pair: "ETH", kind, buy: "base/uni", sell: kind === "dex→dex" ? "base/pcs" : "okx", size,
    buyPx: 1, sellPx: 1, grossBps: netBps, feeBps: 0, gasBps: 0, rebalBps: 0, costBps: 0,
    netBps, netUsd: size * netBps / 10_000, flag: 0,
  };
}

test("a crossing survives settlement, missing quotes and restart; replay reproduces the same entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "spread-paper-"));
  const path = join(dir, "s.db");
  try {
    const ticks: Cell[][] = [
      [cell(0, "A", 5)], [cell(10, "A", 7)], [],
      [cell(30, "A", 8), cell(30, "A", 1, 1000)],
      [cell(40, "A", 4)], [cell(50, "A", 8)], [cell(60, "A", 6)],
    ];
    const ledger = new PaperLedger(new Store(path), 5, 10, 10);
    ledger.update(ticks[0], 0);
    ledger.update(ticks[1], 10);
    const store = new Store(path);
    const resumed = new PaperLedger(store, 5, 10, 10);
    for (let i = 2; i < ticks.length; i++) resumed.update(ticks[i], i * 10);
    const live = store.recentPaperEntries(10);
    assert.deepEqual(live.map((e) => e.openedTs), [50, 0]);
    assert.equal(store.paperStats().pending, 0);

    const output = Store.createReplay(join(dir, "replay.db"));
    const replay = new PaperLedger(output, 5, 10, 10);
    ticks.forEach((cells, i) => replay.update(cells, i * 10));
    assert.deepEqual(output.recentPaperEntries(10), live);
    assert.equal(output.paperStats().pending, 0);
    store.prune(6 * 86_400_000);
    assert.deepEqual(store.recentPaperEntries(10), live);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fills require the current unflagged clip within the inclusive latency and grace window", () => {
  const store = new Store(":memory:");
  const ledger = new PaperLedger(store, 5, 10, 10);
  ledger.update([cell(0, "A", 10)], 0);
  ledger.update([cell(9, "A", 9)], 9);
  ledger.update([cell(9, "A", 9), cell(10, "A", 8, 1000), { ...cell(10, "A", 300), flag: 1 }], 10);
  assert.equal(store.paperStats().pending, 1);
  ledger.update([cell(20, "A", -2)], 20);
  ledger.update([cell(30, "A", 15)], 30);
  ledger.update([cell(51, "A", 60)], 51);
  assert.deepEqual(store.recentPaperEntries(2).map((e) => e.realizedNetBps), [null, -2]);
  assert.deepEqual(store.paperStats(), {
    settled: 2, filled: 1, unfillable: 1, pending: 0, meanExpectedBps: 10,
    meanRealizedBps: -2, latencyTaxBps: 12, hitRate: 0, realizedUsdTotal: -1,
  });
});

test("inventory needs both legs; atomic clips share the same $10k across routes and pending ticks", () => {
  const store = new Store(":memory:");
  const ledger = new PaperLedger(store, 5, 10, 10);
  ledger.update([
    cell(0, "inventory", 100, 6000), // too large even on its own
    cell(0, "inventory", 10, 4000),
    cell(0, "inventory", 10, 2000),
    cell(0, "atomic", 20, 6000, "dex→dex"),
  ], 0);
  assert.deepEqual(Object.fromEntries(store.pendingPaperEntries().map((e) => [e.route, [e.size, e.reservedUsd]])), {
    atomic: [6000, 6000], inventory: [2000, 4000],
  });
  const resumed = new PaperLedger(store, 5, 10, 10);
  resumed.update([cell(5, "missed", 20, 1000)], 5);
  assert.equal(store.paperStats().pending, 2);
  resumed.update([cell(20, "missed", 20, 1000)], 20);
  assert.equal(store.paperStats().unfillable, 2);
  assert.equal(store.paperStats().pending, 0, "a missed crossing cannot enter just because funds are released");
  resumed.update([cell(21, "missed", 1, 1000)], 21);
  resumed.update([cell(22, "missed", 20, 5000)], 22);
  assert.equal(store.pendingPaperEntries()[0].reservedUsd, 10_000);
});
