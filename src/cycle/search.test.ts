import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBlock } from './rpc.js';
import { search, reprice, sizes, type Quote } from './search.js';
import { Store, type Scan } from './store.js';

const costs = { gasPerSwap: .05, tipBps: 1, bufferBps: 2 };
const input = 1_000_000_000n;
const eth = 505_555_555_555_555_555n;
const btc = 1_000_009n;
const quote: Quote = async requests => requests.map(({ from, to, amount, only }) => {
  if (from === 'USDC' && to === 'WETH' && amount === input) return [{ pool: 'a', out: eth }, { pool: 'b', out: eth - 1n }];
  if (from === 'WETH' && to === 'USDC') return [{ pool: 'a', out: input + 5_000_000n }, { pool: 'b', out: input + 3_399_999n }];
  if (from === 'WETH' && to === 'WBTC' && amount === eth) return [{ pool: 'c', out: btc }];
  if (from === 'WBTC' && to === 'USDC' && amount === btc) return [{ pool: 'd', out: input + (only ? 1n : 7_000_000n) }];
  return [];
});
const routes = await search(['WETH', 'WBTC'], 1000, quote, costs);

test('triangles preserve wei and satoshis, charge all legs and follow the same pools', async () => {
  assert.deepEqual(routes[0].amounts, [input, eth, btc, input + 7_000_000n].map(String));
  assert.deepEqual(routes[0].pools, ['a', 'c', 'd']);
  assert.equal(routes[0].net, 6.55);
  const later = await reprice(routes[0], quote, costs);
  assert.equal(later?.gross, .000001);
  assert.equal(await reprice(routes[0], async req => req.map(() => []), costs), null);
});
test('best return can require second-best entry; never reuse a pool', () => {
  assert.deepEqual(routes.slice(1).map(r => r.pools), [['b', 'a'], ['a', 'b']]);
  assert.equal(routes[1].net, 4.6);
  assert.ok(routes[2].net < 3);
});
test('all six clips feed exact initial USDC amounts; absent depth yields no cycle', async () => {
  const amounts: bigint[] = [];
  for (const size of sizes) {
    const empty = await search(['DAI'], size, async req => req.map(r => { amounts.push(r.amount); return []; }), costs);
    assert.deepEqual(empty, []);
  }
  assert.deepEqual(amounts, [250n,500n,1000n,2500n,5000n,9000n].map(n => n * 1_000_000n));
});
const ts = Date.now();
const block = { number: 1, hash: 'block-a', timestamp: ts };
const scan: Scan = { chain: 'base', size: 1000, block, routes, landed: null };
test('reject changed, stale and future headers', () => {
  assert.throws(() => checkBlock(block, 'block-b', ts), /changed/);
  assert.throws(() => checkBlock(block, block.hash, ts + 26000), /Stale/);
  assert.throws(() => checkBlock(block, block.hash, ts - 6000), /Stale/);
});
test('one bankroll: below floor ignored, outlier flagged, only best followed across chains', () => {
  const store = new Store(':memory:');
  const suspect = { ...routes[0], gross: 100, net: 99 };
  const edge = { ...routes[1], net: 3 };
  store.record([scan, { ...scan, chain: 'arbitrum', routes: [suspect, edge] }], ts, 3, 30000);
  assert.equal(store.pending()?.chain, 'base');
  assert.deepEqual(store.snapshot().signals.map(s => s.status), ['observed', 'flagged', 'observed', 'pending']);
  store.record([{ ...scan, block: { ...block, hash: 'b', number: 2 }, landed: edge, routes: [] }], ts+11000, 3, 30000);
  assert.equal(store.pending(), undefined);
  assert.equal(store.snapshot().signals.at(-1)?.status, 'survived');
});
test('a long gap preserves qualifying routes and hourly history beyond the dashboard window', () => {
  const store = new Store(':memory:');
  const old = ts - 100 * 86400000;
  store.record([scan], old, 3, 30000);
  store.record([], ts, 3, 30000);
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.signals.map(s => s.status), ['observed', 'unavailable']);
  assert.deepEqual(snapshot.totals, []);
  assert.equal(store['db'].prepare('SELECT hits FROM totals').pluck().get(), 2);
});
test('a stale, missing, same-block or faded quote never counts as surviving', () => {
  for (const [delay, number, landed, status] of [[40000,2,routes[0],'unavailable'],[10000,2,null,'unavailable'],[10000,1,routes[0],'unavailable'],[10000,2,routes[2],'faded']] as const) {
    const store = new Store(':memory:');
    store.record([scan], ts, 3, 30000);
    store.record([{ ...scan, block: { ...block, number }, landed, routes: [] }], ts+delay, 3, 30000);
    assert.equal(store.snapshot().signals.at(-1)?.status, status);
  }
});
