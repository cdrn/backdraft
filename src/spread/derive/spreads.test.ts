import assert from "node:assert/strict";
import { test } from "node:test";
import { clipCost } from "../costs.js";
import type { Book, DexQuote } from "../types.js";
import { bestPerRoute, computeCells, signalCells, staleChains } from "./spreads.js";

const PAIRS = [{ pair: "ETH", cex: { coinbase: "ETH-USDC", okx: "ETH-USDC" } }];
const SIZE = 10_000;

function book(bid: number, ask: number, venue = "coinbase"): Book {
  return {
    ts: 1,
    venue,
    symbol: "ETH-USDC",
    bids: [[bid, 100]],
    asks: [[ask, 100]],
  };
}

function quotes(dexPx: number, refQty: number, dex = "base/uni"): DexQuote[] {
  const chain = dex.slice(0, dex.indexOf("/"));
  return [
    { ts: 1, chain, dex, pair: "ETH", dir: "buy", amountIn: SIZE, amountOut: SIZE / dexPx, feeTier: 500 },
    { ts: 1, chain, dex, pair: "ETH", dir: "sell", amountIn: refQty, amountOut: refQty * dexPx, feeTier: 500 },
  ];
}

test("dex→cex gross is the CEX bid over the DEX buy price", () => {
  // DEX sells ETH at 2000, CEX bids 2010 → gross +50bps
  const cells = computeCells([book(2010, 2011)], quotes(2000, SIZE / 2010), PAIRS, [SIZE], 1);
  const c = cells.find((x) => x.kind === "dex→cex")!;
  assert.ok(Math.abs(c.grossBps - 50) < 1e-6, `gross ${c.grossBps}`);
  assert.equal(c.route, "ETH base/uni→coinbase");
  assert.equal(c.buy, "base/uni");
  assert.equal(c.sell, "coinbase");
  const cost = clipCost("base/uni", "coinbase", SIZE);
  assert.ok(Math.abs(c.netBps - (50 - cost.totalBps)) < 1e-6);
  assert.ok(Math.abs(c.netUsd - (c.netBps / 1e4) * SIZE) < 1e-9);
});

test("cex→dex gross scales the reference sell quote to the walked qty", () => {
  // CEX asks 1990, DEX bids 2000 → gross ≈ +50bps
  const cells = computeCells([book(1989, 1990)], quotes(2000, SIZE / 1989.5), PAIRS, [SIZE], 1);
  const c = cells.find((x) => x.kind === "cex→dex")!;
  assert.ok(Math.abs(c.grossBps - (2000 / 1990 - 1) * 1e4) < 1e-6, `gross ${c.grossBps}`);
  assert.equal(c.route, "ETH coinbase→base/uni");
});

test("dex→dex is same-chain only, atomic: no fee, no rebalance, two swaps of gas", () => {
  const qs = [
    ...quotes(2000, SIZE / 2000, "base/uni"),
    ...quotes(2010, SIZE / 2000, "base/aero"),
    ...quotes(2020, SIZE / 2000, "arbitrum/uni"),
  ];
  const cells = computeCells([book(2005, 2006)], qs, PAIRS, [SIZE], 1);
  const dd = cells.filter((x) => x.kind === "dex→dex");
  assert.deepEqual(
    dd.map((c) => c.route).sort(),
    ["ETH base/aero→base/uni", "ETH base/uni→base/aero"],
    "no cross-chain dex→dex",
  );
  const c = dd.find((x) => x.route === "ETH base/uni→base/aero")!;
  assert.ok(Math.abs(c.grossBps - (2010 / 2000 - 1) * 1e4) < 1e-6, `gross ${c.grossBps}`);
  assert.equal(c.feeBps, 0);
  assert.equal(c.rebalBps, 0);
  const one = clipCost("base/uni", "coinbase", SIZE).gasBps;
  assert.ok(Math.abs(c.gasBps - 2 * one) < 1e-9, "two swaps of gas");
});

test("cex→cex walks asks on one book and bids on the other, pays both fees", () => {
  const cells = computeCells([book(2009, 2010, "coinbase"), book(2015, 2016, "okx")], [], PAIRS, [SIZE], 1);
  const cc = cells.filter((x) => x.kind === "cex→cex");
  assert.equal(cc.length, 2);
  const c = cc.find((x) => x.route === "ETH coinbase→okx")!;
  assert.ok(Math.abs(c.grossBps - (2015 / 2010 - 1) * 1e4) < 1e-6, `gross ${c.grossBps}`);
  assert.equal(c.feeBps, clipCost("coinbase", "okx", SIZE).feeBps);
  assert.ok(c.feeBps > clipCost("base/uni", "okx", SIZE).feeBps, "two CEX fees > one");
  assert.equal(c.gasBps, 0);
});

test("kinds filter drops unwanted routes", () => {
  const cells = computeCells(
    [book(2009, 2010, "coinbase"), book(2015, 2016, "okx")],
    quotes(2000, SIZE / 2010),
    PAIRS,
    [SIZE],
    1,
    ["dex→cex"],
  );
  assert.ok(cells.length > 0);
  assert.ok(cells.every((c) => c.kind === "dex→cex"));
});

test("gross above the sanity bound is kept and flagged, not dropped", () => {
  // DEX at 2000, CEX bids 3000: +5000 bps gross on dex→cex
  const cells = computeCells([book(3000, 3001)], quotes(2000, SIZE / 3000), PAIRS, [SIZE], 1);
  const up = cells.filter((x) => x.kind === "dex→cex");
  assert.equal(up.length, 1);
  assert.equal(up[0].flag, 1);
  assert.ok(up[0].grossBps > 300);
  assert.ok(Number.isFinite(up[0].netBps) && up[0].costBps > 0, "costs still computed");
  // the mirror route is hugely negative: still dropped (impact / broken quote, never an edge)
  assert.equal(cells.filter((x) => x.kind === "cex→dex").length, 0);
});

test("cells inside the bound are flag 0", () => {
  const cells = computeCells([book(2010, 2011)], quotes(2000, SIZE / 2010), PAIRS, [SIZE], 1);
  assert.ok(cells.length > 0);
  assert.ok(cells.every((c) => c.flag === 0));
});

test("per-pair maxGrossBps widens the sanity bound for thin pairs", () => {
  const wide = [{ ...PAIRS[0], maxGrossBps: 10_000 }];
  const cells = computeCells([book(3000, 3001)], quotes(2000, SIZE / 3000), wide, [SIZE], 1);
  const c = cells.filter((x) => x.kind === "dex→cex");
  assert.equal(c.length, 1);
  assert.equal(c[0].flag, 0);
});

test("thin book yields no cell", () => {
  const thin: Book = { ...book(2010, 2011), bids: [[2010, 0.001]] };
  const cells = computeCells([thin], quotes(2000, SIZE / 2010), PAIRS, [SIZE], 1);
  assert.equal(cells.filter((x) => x.kind === "dex→cex").length, 0);
});

test("bestPerRoute picks the highest net per route", () => {
  const cells = computeCells(
    [book(2010, 2011)],
    [...quotes(2000, SIZE / 2010), ...quotes(2005, 5000 / 2010).map((q) => ({ ...q, amountIn: q.dir === "buy" ? 5000 : q.amountIn, amountOut: q.dir === "buy" ? 5000 / 2005 : q.amountOut }))],
    PAIRS,
    [SIZE, 5000],
    1,
  );
  const best = bestPerRoute(cells).get("ETH base/uni→coinbase")!;
  assert.equal(best.size, SIZE);
});

test("→perp basis: gross is the spot discount to mark, both legs round-tripped, exit proxy in rebalBps", () => {
  const marks = [{ ts: 0, venue: "hl-perp", pair: "ETH", mark: 2020, oracle: 2020, fundingHourly: 0.00001 }];
  const cells = computeCells([book(1999, 2001)], quotes(2000, SIZE / 2000), PAIRS, [SIZE], 0, ["dex→perp", "cex→perp"], marks);
  const d = cells.find((c) => c.route === "ETH base/uni→hl-perp")!;
  const c = cells.find((c) => c.route === "ETH coinbase→hl-perp")!;
  assert.ok(d && c);
  assert.equal(d.kind, "dex→perp");
  assert.equal(c.kind, "cex→perp");
  assert.equal(d.sellPx, 2020);
  assert.ok(Math.abs(d.grossBps - ((SIZE / d.buyPx) * 2020 / SIZE - 1) * 1e4) < 1e-6);
  assert.equal(d.feeBps, 9); // two HL taker legs, no CEX
  assert.equal(c.feeBps, 2 * clipCost("coinbase", "base/uni", SIZE).feeBps + 9); // CEX fee twice + perp twice
  assert.ok(d.rebalBps >= 0 && c.rebalBps >= 0);
  assert.equal(d.costBps, d.feeBps + d.gasBps + d.rebalBps);
  // a perp is never the buy leg
  assert.ok(!cells.some((x) => x.buy === "hl-perp"));
});

test("invalid books do not seed cells or suppress a healthy second market", () => {
  const good = book(1999, 2001, "okx");
  const malformed: Book[] = [
    book(2002, 2001), book(2001, 2001), book(0, 2001),
    { ...book(1999, 2001), bids: [[1999, 1], [1998, -2]] },
    { ...book(1999, 2001), asks: [[2001, 1], [1990, 20]] },
    { ...book(1999, 2001), ts: -60_000 },
    { ...book(1999, 2001), ts: 60_000 },
  ];
  for (const bad of malformed) {
    const cells = computeCells([bad, good], quotes(2000, SIZE / 2000), PAIRS, [SIZE], 1);
    assert.deepEqual(cells.map((c) => c.route).sort(), ["ETH base/uni→okx", "ETH okx→base/uni"]);
  }
});

test("replay does not join opposite ends of a bucket or backfill missing sizes from an older batch", () => {
  const b = { ...book(1999, 2001), ts: 6_000 };
  const late = quotes(2000, SIZE / 2000).map((q) => ({ ...q, ts: 14_000 }));
  const opposite = { ...b, ts: 14_000, venue: "okx" };
  assert.deepEqual(computeCells([b], late, PAIRS, [SIZE], 10_000), []);
  assert.deepEqual(computeCells([b, opposite], [], PAIRS, [SIZE], 10_000), []);
  const newer = { ...late[0], ts: 14_100 };
  const cells = computeCells([opposite], [...late, newer], PAIRS, [SIZE], 10_000);
  assert.deepEqual(cells.map((c) => c.kind), ["dex→cex"]);
});

test("a missing sell cannot be manufactured from another size, including adjacent clips", () => {
  const qs = quotes(2010, SIZE / 2000);
  const sizes = [SIZE, SIZE + 10, SIZE * 5];
  const cells = computeCells([book(1999, 2001)], qs, PAIRS, sizes, 1, ["cex→dex"]);
  assert.deepEqual(cells.map((c) => c.size), [SIZE]);
  const other = quotes(2000, SIZE / 2000, "base/aero");
  const smallSell = { ...qs[1], amountIn: 1, amountOut: 2010 };
  assert.deepEqual(computeCells([], [other[0], smallSell], PAIRS, [SIZE], 1, ["dex→dex"]), []);
  const farBuy = { ...other[0], amountOut: 5.2 };
  assert.deepEqual(computeCells([book(1999, 2001)], [farBuy, qs[1]], PAIRS, [SIZE], 1, ["dex→dex"]), []);
});

test("wrapper and perp research stays on the board but out of profitable signals, not same-asset BTC routes", () => {
  const btc = [{ ...PAIRS[0], pair: "BTC" }];
  const qs = [...quotes(2000, 5), ...quotes(2010, 5, "base/aero")].map((q) => ({ ...q, pair: "BTC" }));
  const marks = [{ ts: 1, venue: "hl-perp", pair: "BTC", mark: 2040, oracle: 2040, fundingHourly: 0 }];
  const cells = computeCells([book(1999, 2001), book(2010, 2011, "okx")], qs, btc, [SIZE], 1, undefined, marks);
  for (const kind of ["dex→perp", "cex→perp", "dex→cex", "cex→dex"]) {
    assert.ok(cells.some((c) => c.kind === kind && !c.flag), `kept ${kind} for research`);
  }
  const flagged = { ...cells.find((c) => c.kind === "dex→dex")!, flag: 1 };
  const { eligible, events } = signalCells([...cells, flagged]);
  assert.deepEqual([...new Set(eligible.map((c) => c.kind))].sort(), ["cex→cex", "dex→dex"]);
  assert.ok(!eligible.includes(flagged));
  assert.deepEqual(events.filter((c) => !c.flag), eligible);
  assert.ok(events.includes(flagged));
  const spot = computeCells([book(2009, 2011)], quotes(2000, SIZE / 2010), PAIRS, [SIZE], 1);
  assert.deepEqual(signalCells(spot).eligible.map((c) => c.kind).sort(), ["cex→dex", "dex→cex"]);
});

test("staleChains flags only chains past the lag bound", () => {
  const ticks = [
    { ts: 0, chain: "base", blockNumber: 1, blockTs: 0, lagMs: 2_000 },
    { ts: 0, chain: "arbitrum", blockNumber: 1, blockTs: 0, lagMs: 45_000 },
  ];
  assert.deepEqual([...staleChains(ticks, 30_000)], ["arbitrum"]);
});
