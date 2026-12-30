import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.js';
import { FUNDING_POLL_INTERVAL_MS, OPEN_CONFIRM_TICKS } from '../config.js';
import { computeDispersion, injectSpot } from './dispersion.js';
import { PaperLedger } from './paper.js';

function replay(annual: number, spot: boolean, depth: boolean, flip: boolean) {
  const store = new Store(':memory:');
  const paper = new PaperLedger(store, 10, 4, 4500);
  for (let tick = 0; tick < OPEN_CONFIRM_TICKS; tick++) {
    const ts = 1 + tick * FUNDING_POLL_INTERVAL_MS;
    const snaps = injectSpot(['ETH','BTC'].flatMap(symbol => ['okx','hyperliquid'].map((venue, i) => ({
      ts, symbol, venue, fundingRate: 0, intervalHours: 1, markPx: 2000,
      annualizedPct: spot || (flip && tick % 2 ? 1-i : i) ? annual : -1,
    }))));
    const impacts = depth ? snaps.filter(s => s.venue !== 'spot').map(({venue,symbol}) => ({ts,venue,symbol,midPx:2000,spreadBps:1,buyBps:[1,1,1],sellBps:[1,1,1]})) : [];
    paper.update(computeDispersion(snaps,impacts), snaps, impacts, ts);
  }
  return store.openPaperPositions();
}
test('require persistent identical venues, executable depth, fee recovery and room for both legs', () => {
  assert.equal(replay(60,false,true,false).length, 0);
  assert.equal(replay(1000,true,true,false).length, 0);
  assert.equal(replay(1000,false,false,false).length, 0);
  assert.equal(replay(1000,false,true,true).length, 0);
  assert.deepEqual(replay(1000,false,true,false).map(p => p.notional), [4500]);
});
