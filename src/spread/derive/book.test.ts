import assert from "node:assert/strict";
import { test } from "node:test";
import type { Book } from "../types.js";
import { BookHistory, buyFrom, mid, sellInto, trimLevels } from "./book.js";

test("sellInto walks bids and returns null when thin", () => {
  const bids: [number, number][] = [[100, 1], [99, 2]];
  assert.equal(sellInto(bids, 0.5), 50);
  assert.equal(sellInto(bids, 2), 100 + 99);
  assert.equal(sellInto(bids, 3), 100 + 198);
  assert.equal(sellInto(bids, 3.1), null);
});

test("buyFrom walks asks by USD", () => {
  const asks: [number, number][] = [[100, 1], [101, 1]];
  assert.equal(buyFrom(asks, 50), 0.5);
  assert.equal(buyFrom(asks, 100), 1);
  assert.ok(Math.abs(buyFrom(asks, 201)! - 2) < 1e-12);
  assert.equal(buyFrom(asks, 202), null);
});

test("mid", () => {
  assert.equal(mid([[99, 1]], [[101, 1]]), 100);
  assert.equal(mid([], [[101, 1]]), null);
});

test("replay rejects local re-stamps of a frozen book but not another symbol or changed depth at the same price", () => {
  const history = new BookHistory();
  const b: Book = { ts: 10_000, venue: "coinbase", symbol: "ETH-USD", bids: [[99, 1], [98, 1]], asks: [[101, 2]] };
  assert.ok(history.accept(b, b.ts));
  const frozen = { ...b, ts: 20_000 };
  assert.equal(history.accept(structuredClone(frozen), frozen.ts), false);
  assert.ok(history.accept({ ...frozen, symbol: "BTC-USD" }, frozen.ts));
  assert.ok(history.accept({ ...frozen, ts: 30_000, bids: [[99, 1], [98, 2]] }, 30_000));
});

test("trimLevels keeps the depth a clip can walk and at least minLevels", () => {
  const deep = Array.from({ length: 500 }, () => [100, 10] as [number, number]); // $1k per level
  const t = trimLevels(deep, 50_000, 20);
  assert.equal(t.length, 50); // 50 levels x ~$1k crosses the cap
  assert.equal(trimLevels(deep, 100, 20).length, 20);
  assert.equal(trimLevels(deep.slice(0, 5), 50_000, 20).length, 5); // thin book untouched
  assert.equal(buyFrom(trimLevels(deep, 50_000), 25_000), buyFrom(deep, 25_000)); // walk unchanged under the cap
});
