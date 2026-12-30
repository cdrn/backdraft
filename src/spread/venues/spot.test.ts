import assert from "node:assert/strict";
import { test } from "node:test";
import { BinanceVenue } from "./binance.js";
import { CoinbaseVenue } from "./coinbase.js";
import { OkxVenue } from "./okx.js";

const NOW = Date.parse("2026-12-19T09:00:00Z");
const depth = { bids: [["99", "2"]], asks: [["101", "3"]] };
const healthy = { ...depth, sequence: 7, auction_mode: false, auction: null, time: new Date(NOW - 120).toISOString() };

test("Coinbase gates each book on this poll's shared product status, including limit-only reopening", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const products = [
    { id: "ETH-USD", status: "online" },
    { id: "BTC-USD", status: "offline" },
    ...["trading_disabled", "cancel_only", "post_only", "auction_mode", "limit_only"].map((flag) => ({
      id: flag, status: "online", [flag]: true,
    })),
  ];
  let polls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/products")) {
      polls++;
      return Response.json(products);
    }
    return Response.json({ ...healthy, sequence: polls });
  });
  const venue = new CoinbaseVenue();
  const books = await Promise.all(products.map((p) => venue.fetchBook(p.id)));
  assert.equal(polls, 1);
  assert.deepEqual(books.filter(Boolean).map((b) => b?.symbol), ["ETH-USD"]);
  assert.equal(books[0]?.ts, NOW - 120);
  products[0].status = "offline";
  assert.equal(await venue.fetchBook("ETH-USD"), null);
  assert.equal(polls, 2);
});

test("Coinbase rejects stale, frozen, crossed and indicative depth even when status says online", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const snapshots = [
    healthy,
    { ...healthy, time: new Date(NOW).toISOString() },
    { ...healthy, sequence: 8, time: new Date(NOW - 60_000).toISOString() },
    { ...healthy, sequence: 9, time: undefined },
    { ...healthy, sequence: 10, bids: [["102", "1"]] },
    { ...healthy, sequence: 11, auction_mode: true },
    { ...healthy, sequence: 12, auction: { auction_state: "opening" } },
    { ...healthy, sequence: 13, bids: [["100", "1"]] },
  ];
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(
    url.endsWith("/products") ? [{ id: "ETH-USD", status: "online" }] : snapshots.shift(),
  ));
  const venue = new CoinbaseVenue();
  assert.equal((await venue.fetchBook("ETH-USD"))?.bids[0][0], 99);
  for (let i = 0; i < 6; i++) assert.equal(await venue.fetchBook("ETH-USD"), null);
  assert.equal((await venue.fetchBook("ETH-USD"))?.bids[0][0], 100);
});

test("OKX requires continuous trading and uses exchange milliseconds rather than receipt time", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const instruments = [
    { instId: "ETH-USDC", state: "live" },
    { instId: "BTC-USDC", state: "suspend" },
    { instId: "ARB-USDC", state: "live", contTdSwTime: String(NOW + 10_000) },
  ];
  let ts = NOW - 750;
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json({
    code: "0", data: url.includes("/instruments?") ? instruments : [{ ...depth, ts: String(ts), seqId: ts }],
  }));
  const venue = new OkxVenue();
  assert.equal((await venue.fetchBook("ETH-USDC"))?.ts, ts);
  assert.equal(await venue.fetchBook("BTC-USDC"), null);
  assert.equal(await venue.fetchBook("ARB-USDC"), null);
  ts = NOW - 60_000;
  assert.equal(await venue.fetchBook("ETH-USDC"), null);
});

test("Binance rejects a frozen update id and a cached depth response", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  let ts = NOW - 1_000;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...depth, lastUpdateId: ts }, {
    headers: { date: new Date(ts).toUTCString() },
  }));
  const venue = new BinanceVenue();
  assert.equal((await venue.fetchBook("ETHUSDC"))?.ts, ts);
  assert.equal(await venue.fetchBook("ETHUSDC"), null);
  ts = NOW - 60_000;
  assert.equal(await venue.fetchBook("ETHUSDC"), null);
});
