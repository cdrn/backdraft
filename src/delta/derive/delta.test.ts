import assert from "node:assert/strict";
import { test } from "node:test";
import type Database from "better-sqlite3";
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
