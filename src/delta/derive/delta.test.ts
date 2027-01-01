import assert from "node:assert/strict";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { HOUR_MS } from "../../hourly.js";
import { MAX_QUOTE_AGE_MS, MAX_QUOTE_SKEW_MS } from "../config.js";
import { Store } from "../store.js";
import type { Quote } from "../types.js";
import { EpisodeDetector } from "./episodes.js";
import { PaperLedger } from "./paper.js";
import { computeBoard } from "./spreads.js";

const start = 1_700_000_000_000;
const chains = ["ethereum", "arbitrum"];
const sizes = [1_000, 10_000];
const route = "USDC/USDT ethereum→arbitrum";

function local(chain: string, ts: number, size: number, buy: number, sell: number): Quote[] {
  const quote = (tokenIn: string, tokenOut: string, price: number): Quote => ({
    ts, chain, venue: "kyberswap", tokenIn, tokenOut, amountIn: size,
    amountOut: size * price, price, bps: (price - 1) * 10_000,
  });
  return [quote("USDC", "USDT", buy), quote("USDT", "USDC", sell)];
}

const entry = [
  ...local("ethereum", start, 1_000, 1.008, 0.992),
  ...local("ethereum", start, 10_000, 1.002, 0.998),
  ...local("arbitrum", start, 1_000, 1, 1),
  ...local("arbitrum", start, 10_000, 1, 1),
];
const board = computeBoard(entry, chains, sizes, start);
const opening = board.find((c) => c.from === "ethereum" && c.size === 10_000)!;
const arrival = start + opening.minutes * 60_000;

function destination(ts: number) {
  return [
    ...local("arbitrum", ts, 1_000, 0.996, 1.004),
    ...local("arbitrum", ts, 10_000, 1.0002, 0.9997),
  ];
}

test("board rejects stale, future, skewed, one-sided, crossed and size-mismatched stable quotes", () => {
  const src = local("ethereum", start, 1_000, 1.008, 0.992);
  const dest = local("arbitrum", start, 1_000, 1, 1);
  const valid = [...src, ...dest];
  assert.ok(computeBoard(valid, chains, sizes, start).some((c) => c.netBps > 0));
  assert.deepEqual(computeBoard(valid, chains, sizes, start + MAX_QUOTE_AGE_MS + 1), []);
  assert.deepEqual(computeBoard(valid, chains, sizes, start - 1), []);
  for (const quotes of [
    [...src, ...local("arbitrum", start - MAX_QUOTE_SKEW_MS - 1, 1_000, 1, 1)],
    [src[0], ...dest],
    [...src, ...local("arbitrum", start, 10_000, 1, 1)],
    [...local("ethereum", start, 1_000, 1.008, 0.999), ...dest],
    [...src, ...local("arbitrum", start, 1_000, 1, 1.0001)],
    [...src, ...local("arbitrum", start, 1_000, NaN, 1)],
  ]) assert.deepEqual(computeBoard(quotes, chains, sizes, start), []);
});

test("a crossed reference disqualifies larger sizes and a partial sweep cannot reuse a missing leg", () => {
  const crossed = [...local("ethereum", start, 1_000, 1.008, 1), ...entry.slice(2)];
  assert.deepEqual(computeBoard(crossed, chains, sizes, start), []);
  const store = new Store(":memory:");
  store.insert(entry);
  assert.deepEqual(computeBoard(store.latest(start), chains, sizes, start), board);
  store.insert(destination(start + 1));
  assert.deepEqual(computeBoard(store.latest(start + 1), chains, sizes, start + 1), []);
  store.insert([]);
  assert.deepEqual(store.latest(start + 1), []);
  assert.ok(store.quotesSince(start).some((q) => q.chain === "ethereum"));
});

test("expiry keeps the boundary hour, drains by timestamp, and allows reused latest ids", () => {
  const store = new Store(":memory:");
  const { db } = store as unknown as { db: Database.Database };
  const cutoff = Math.floor(start / HOUR_MS) * HOUR_MS;
  const now = cutoff + 720 * HOUR_MS + 1;
  const quote = (ts: number, price: number) => ({
    ...entry[0], ts, price, bps: (price - 1) * 10_000,
  });
  store.insert([
    quote(cutoff - 1, 1), quote(cutoff - HOUR_MS - 1, 1),
    quote(cutoff, 1), quote(cutoff - HOUR_MS, 1.5),
  ]);
  store.insert([]);
  assert.equal(store.prune(now), 1);
  assert.equal(store.prune(now), 2);
  assert.equal(store.prune(now), 0);
  assert.deepEqual(store.quotesSince(0).map(q => q.ts), [cutoff]);
  assert.deepEqual(db.prepare(`
    SELECT n, min_price, max_price, avg_price, avg_bps FROM quote_hour ORDER BY hour
  `).all(), [
    { n: 1, min_price: 1, max_price: 1, avg_price: 1, avg_bps: 0 },
    { n: 2, min_price: 1, max_price: 1.5, avg_price: 1.25, avg_bps: 2500 },
  ]);
  assert.equal(store.prune(now + HOUR_MS), 1);
  assert.deepEqual(store.latest(now + HOUR_MS), []);
  store.insert([quote(now + HOUR_MS, 1)]);
  assert.deepEqual(store.latest(now + HOUR_MS).map(q => q.ts), [now + HOUR_MS]);
});

test("only the peak executable positive quote per size survives alongside paper and episodes", () => {
  const store = new Store(":memory:");
  const { db } = store as unknown as { db: Database.Database };
  const weaker = { ...opening, netBps: 1, netUsd: 1 };
  store.insert(entry, [
    weaker, { ...opening, indicative: true, size: 2000 },
    { ...opening, size: 3000, netBps: 0 }, { ...opening, size: 4000, netBps: -1 },
  ], start);
  assert.deepEqual(db.prepare("SELECT net_bps FROM opportunity_hour").all(), [{ net_bps: 1 }]);
  store.insert(entry, board, start + 1);
  store.insert(entry, [weaker], start + 2);
  new EpisodeDetector(store, 3, 1).update(board, start);
  new PaperLedger(store, 3).update(board, start, entry);
  assert.equal(store.prune(start + 721 * HOUR_MS), 3 * entry.length);
  assert.deepEqual(db.prepare(`
    SELECT peak_ts, net_bps, net_usd FROM opportunity_hour WHERE route = ? AND size = ?
  `).all(route, opening.size), [{ peak_ts: start + 1, net_bps: opening.netBps, net_usd: opening.netUsd }]);
  assert.equal(store.openEpisodes()[0].route, route);
  assert.equal(store.pendingPaperEntries()[0].route, route);
});

test("explicit backfill retains the previous paper and episode history alongside the original quotes", () => {
  const store = new Store(":memory:");
  store.insert(entry);
  new EpisodeDetector(store, 3, 1).update(board, start);
  new PaperLedger(store, 3).update(board, start, entry);
  const archive = store.archiveForBackfill();
  const { db } = store as unknown as { db: Database.Database };
  for (const table of ["episodes", "paper_entries"]) {
    assert.deepEqual(db.prepare(`SELECT route FROM ${table}_${archive}`).all(), [{ route }]);
  }
  assert.deepEqual(store.openEpisodes(), []);
  assert.deepEqual(store.pendingPaperEntries(), []);
  assert.deepEqual(computeBoard(store.latest(start), chains, sizes, start), board);
});

test("an assumed CEX rail stays visible but cannot open an episode, fire alerts or earn paper gains", () => {
  const store = new Store(":memory:");
  const quotes = [...local("base", start, 1_000, 1.008, 0.992), ...local("arbitrum", start, 1_000, 1, 1)];
  const cells = computeBoard(quotes, ["base", "arbitrum"], sizes, start);
  assert.ok(cells.some((c) => c.indicative && c.netBps > 3));
  const detector = new EpisodeDetector(store, 3, 1, { onOpen: () => assert.fail("indicative alert") });
  detector.update(cells, start);
  new PaperLedger(store, 3).update(cells, start, quotes);
  assert.deepEqual(store.openEpisodes(), []);
  assert.deepEqual(store.pendingPaperEntries(), []);
});

test("alert peaks use the bps and dollars of one size and disappear on a quote gap", () => {
  const store = new Store(":memory:");
  const detector = new EpisodeDetector(store, 3, 1);
  detector.update(board, start);
  const [ep] = store.openEpisodes();
  assert.equal(ep.peakSize, 10_000);
  assert.equal(ep.peakBps, opening.netBps);
  assert.equal(ep.peakUsd, opening.netUsd);
  detector.update([], start + 60_000);
  assert.deepEqual(store.openEpisodes(), []);
  assert.equal(store.recentEpisodes(1)[0].closedTs, start);
});

test("settlement keeps the entry buy and cost, even when the best size and source price change", () => {
  const store = new Store(":memory:");
  new PaperLedger(store, 3).update(board, start, entry);
  const [pending] = store.pendingPaperEntries();
  assert.equal(pending.size, 10_000);
  const quotes = [
    ...local("ethereum", arrival, 1_000, 1.0035, 0.9965),
    ...local("ethereum", arrival, 10_000, 1.0005, 0.9995),
    ...destination(arrival),
  ];
  const cells = computeBoard(quotes, chains, sizes, arrival);
  new PaperLedger(store, 3).update(cells, arrival, quotes);
  const [e] = store.recentPaperEntries(1);
  const net = (1.002 * 0.9997 - 1) * 10_000 - opening.costBps;
  assert.equal(e.realizedNetBps, net);
  assert.ok(Math.abs(e.realizedUsd! - net) < 1e-9);
  assert.equal(e.settledTs, arrival);
});

test("only a valid same-size destination sale after transit is required, even without a fresh source", () => {
  const store = new Store(":memory:");
  const ledger = new PaperLedger(store, 3);
  ledger.update(board, start, entry);
  ledger.update([], arrival, destination(arrival - 1));
  ledger.update([], arrival + 1, destination(arrival + 1).slice(0, 2));
  ledger.update([], arrival + 2, [...destination(arrival + 2).slice(0, 2), ...local("arbitrum", arrival + 2, 10_000, 1.001, 1)]);
  assert.equal(store.paperStats().pending, 1);
  ledger.update([], arrival + 3, destination(arrival + 3));
  assert.equal(store.recentPaperEntries(1)[0].realizedNetBps, (1.002 * 0.9997 - 1) * 10_000 - opening.costBps);
});

test("late quotes cannot rescue expired trades; null, sentinel and legacy repricings never affect stats", () => {
  const store = new Store(":memory:");
  const ledger = new PaperLedger(store, 3);
  ledger.update(board, start, entry);
  const late = arrival + 16 * 60_000;
  ledger.update([], late, destination(late));
  const [expired] = store.recentPaperEntries(1);
  assert.equal(expired.realizedNetBps, null);
  assert.equal(expired.realizedUsd, null);
  for (const bps of [-9999, 800, -4]) {
    const legacy = bps !== -4;
    store.openPaperEntry({
      route, openedTs: start, size: 10_000, expectedNetBps: legacy ? 900 : 5, expectedUsd: legacy ? 900 : 5,
      entryBuy: legacy ? null : 1.001, entryCostBps: legacy ? null : opening.costBps,
    });
    store.settlePaperEntry(store.pendingPaperEntries()[0].id, arrival, bps, bps);
  }
  assert.deepEqual(store.paperStats(), {
    settled: 1, pending: 0, unfilled: 2, legacy: 1, meanExpectedBps: 5, meanRealizedBps: -4,
    meanSlippageBps: 9, hitRate: 0, realizedUsdTotal: -4,
  });
  assert.ok(store.recentPaperEntries(10).some((e) => e.realizedNetBps === -9999));
});
