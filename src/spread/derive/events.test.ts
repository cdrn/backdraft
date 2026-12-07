import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cell } from "../types.js";
import { EventDetector, type SpreadEvent } from "./events.js";

const OPTS = { bps: 50, holdMs: 300_000, maxMs: 3_600_000 };
const T = 10_000;

function cell(route: string, netBps: number, flag = 0, size = 25_000, grossBps = netBps + 20): Cell {
  const [pair, legs] = [route.slice(0, route.indexOf(" ")), route.slice(route.indexOf(" ") + 1)];
  const [buy, sell] = legs.split("→");
  return {
    ts: 0, pair, kind: "dex→perp", buy, sell, route, size, buyPx: 1, sellPx: 1,
    grossBps, feeBps: 0, gasBps: 0, rebalBps: 0, costBps: 20, netBps, netUsd: (netBps / 1e4) * size, flag,
  };
}

function harness() {
  const opened: SpreadEvent[] = [];
  const closed: SpreadEvent[] = [];
  const rows = new Map<number, SpreadEvent>();
  let nextId = 1;
  const sink = {
    insertEvent: (ev: Omit<SpreadEvent, "id">) => {
      const id = nextId++;
      rows.set(id, { ...ev, id } as SpreadEvent);
      return id;
    },
    updateEvent: (ev: SpreadEvent) => void rows.set(ev.id, { ...ev }),
  };
  const det = new EventDetector(sink, OPTS, { onOpen: (e) => opened.push({ ...e }), onClose: (e) => closed.push({ ...e }) });
  return { det, opened, closed, rows };
}

test("an event opens on the first non-flagged cell ≥ bps and tracks the peak", () => {
  const { det, opened } = harness();
  assert.deepEqual(det.update([cell("ETH base/uni→okx", 49)], 0), { captureId: null, opened: false });
  const r = det.update([cell("BTC base/uni→hl-perp", 238), cell("ETH base/uni→okx", 60), cell("ETH arbitrum/uni→okx", 10)], T);
  assert.deepEqual(r, { captureId: 1, opened: true });
  assert.equal(opened.length, 1);
  const ev = opened[0];
  assert.equal(ev.peakBps, 238);
  assert.equal(ev.peakRoute, "BTC base/uni→hl-perp");
  assert.equal(ev.peakSize, 25_000);
  assert.ok(Math.abs(ev.peakUsd - 595) < 1e-9);
  assert.deepEqual(ev.routes.sort(), ["BTC base/uni→hl-perp", "ETH base/uni→okx"]);
  assert.deepEqual(ev.chains, ["base"]);
  assert.equal(ev.nCells, 2);
});

test("flagged cells never open an event, but are counted while one is open", () => {
  const { det, opened } = harness();
  assert.equal(det.update([cell("ETH base/uni→okx", 900, 1, 25_000, 1300)], 0).captureId, null);
  assert.equal(opened.length, 0);
  det.update([cell("ETH base/aero→okx", 80)], T);
  det.update([cell("ETH base/aero→okx", 70), cell("ETH base/uni→okx", 900, 1, 25_000, 1312), cell("ETH base/pcs→okx", 500, 1, 5000, 700)], 2 * T);
  const ev = det.open!;
  assert.equal(ev.nFlagged, 2);
  assert.equal(ev.maxFlaggedGross, 1312);
  assert.equal(ev.nCells, 4);
  assert.equal(ev.peakBps, 80, "flagged cells don't set the peak");
  assert.deepEqual(ev.routes, ["ETH base/aero→okx"]);
});

test("qualifying ticks extend; the hold tail stays open and captured; closes hold after the last one", () => {
  const { det, closed, rows } = harness();
  det.update([cell("ETH base/uni→okx", 60)], 0);
  det.update([cell("ETH base/uni→okx", 55)], 60_000); // extends
  // quiet ticks inside the hold are still captured
  for (let t = 70_000; t < 60_000 + OPTS.holdMs; t += T) {
    assert.equal(det.update([cell("ETH base/uni→okx", 10)], t).captureId, 1);
  }
  assert.equal(closed.length, 0);
  // a flagged cell doesn't extend it either
  const r = det.update([cell("ETH base/uni→okx", 999, 1)], 60_000 + OPTS.holdMs);
  assert.equal(r.captureId, null);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].lastTs, 60_000);
  assert.equal(closed[0].closedTs, 60_000 + OPTS.holdMs);
  assert.equal(rows.get(1)!.closedTs, 60_000 + OPTS.holdMs, "close persisted");
  assert.equal(det.open, null);
  // a fresh qualifying tick opens a new, captured event
  assert.deepEqual(det.update([cell("ETH base/uni→okx", 60)], 10 * 60_000), { captureId: 2, opened: true });
});

test("a long gap (restart, outage) closes at lastTs + hold, not at the late tick", () => {
  const { det, closed } = harness();
  det.update([cell("ETH base/uni→okx", 60)], 0);
  det.update([], 24 * 3_600_000);
  assert.equal(closed[0].closedTs, OPTS.holdMs);
});

test("max duration force-closes and splits into an uncaptured continuation", () => {
  const { det, opened, closed } = harness();
  let t = 0;
  for (; t < OPTS.maxMs; t += T) det.update([cell("AERO base/aero→okx", 250)], t);
  assert.equal(closed.length, 0);
  const r = det.update([cell("AERO base/aero→okx", 250)], t);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].id, 1);
  assert.equal(closed[0].closedTs, t);
  assert.equal(opened.length, 2);
  assert.equal(opened[1].continues, 1);
  assert.deepEqual(r, { captureId: null, opened: false }, "continuation is not captured");
  // ...nor is its own continuation
  for (t += T; t <= 2 * OPTS.maxMs + T; t += T) det.update([cell("AERO base/aero→okx", 250)], t);
  assert.equal(opened.length, 3);
  assert.equal(opened[2].continues, 2);
  assert.equal(det.update([cell("AERO base/aero→okx", 250)], t).captureId, null);
});

test("max duration with a quiet tick just closes", () => {
  const { det, opened, closed } = harness();
  for (let t = 0; t < OPTS.maxMs; t += 200_000) det.update([cell("ETH base/uni→okx", 60)], t);
  det.update([], OPTS.maxMs);
  assert.equal(closed.length, 1);
  assert.equal(opened.length, 1);
  assert.equal(det.open, null);
});
