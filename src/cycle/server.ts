import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { ATOMIC_TIP_BPS, CHAINS } from '../spread/config.js';
import { market } from './rpc.js';
import { search, reprice, sizes } from './search.js';
import { Store, type Scan } from './store.js';
import { guardStorage } from '../storage.js';

export function startCycle() {
  const port = Number(process.env.CYCLE_PORT ?? 4751);
  const interval = Number(process.env.CYCLE_INTERVAL_MS ?? 10_000);
  const minNet = Number(process.env.CYCLE_MIN_NET_USD ?? 3);
  const bufferBps = Number(process.env.CYCLE_BUFFER_BPS ?? 2);
  const markets = CHAINS.map(c => ({
    chain: c.name, ...market(c),
    costs: { bufferBps, gasPerSwap: c.gasUsdPerSwap, tipBps: ATOMIC_TIP_BPS },
    health: { block: 0, lastOk: 0, error: '', retryAt: 0 },
    cursor: 0,
  }));
  if (!Number.isFinite(interval) || interval < 2000 || !Number.isFinite(minNet) || minNet <= 0 ||
      markets.some(m => Object.values(m.costs).some(v => !Number.isFinite(v) || v < 0))) {
    throw new Error('Invalid cycle timing, minimum net or costs');
  }
  const path = process.env.CYCLE_DB_PATH ?? 'cycle.db';
  const store = new Store(path);
  const canCollect = guardStorage(path);
  const html = readFileSync('public/cycle/index.html');
  const tick = async () => {
    const start = Date.now();
    try {
      if (!canCollect()) return;
      const pending = store.pending();
      const scans: Scan[] = [];
      await Promise.all(markets.map(async market => {
        const { chain, costs, assets, atHead, health } = market;
        if (start < health.retryAt) return;
        const size = sizes[market.cursor++ % sizes.length];
        try {
          const { block, result } = await atHead(async (quote, head) => {
            if (head.number <= health.block) throw new Error('Non-advancing chain');
            const landed = pending?.chain === chain && head.number > pending.block ? await reprice(pending.route, quote, costs) : null;
            const routes = await search(assets, size, quote, costs);
            if (!routes.length) throw new Error('No complete cycles');
            return { routes, landed };
          });
          health.block = block.number;
          health.lastOk = Date.now();
          health.error = '';
          health.retryAt = 0;
          scans.push({ chain, size, block, ...result });
          console.log(`[cycle] ${chain} #${block.number} $${size} ${result.routes.length} routes; top net $${result.routes[0].net.toFixed(3)}`);
        } catch (e) {
          // viem errors can include an entire RPC URL and encoded calldata.
          if (e instanceof Error && /rate limit|too many requests|status: 429|exceeds defined limit/i.test(e.message)) {
            health.retryAt = Date.now() + 60_000;
            health.error = 'RPC rate limit · cooling down';
          } else {
            health.error = e instanceof Error ? (e.name === 'Error' ? e.message.split('\n')[0].slice(0, 100) : e.name) : 'RPC error';
          }
          console.warn(`[cycle] ${chain}: ${health.error}`);
        }
      }));
      if (canCollect()) store.record(scans, Date.now(), minNet, interval * 3);
    } catch (e) {
      console.error('[cycle] storage error', e instanceof Error ? e.message : e);
    } finally {
      setTimeout(tick, Math.max(1000, interval - (Date.now() - start)));
    }
  };
  createServer((req, res) => {
    const path = req.url?.split('?')[0];
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/' || path === '/index.html') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    if (path !== '/api/status') return res.writeHead(404).end();
    const status = { paperOnly: true, minNet, interval, sizes, now: Date.now(),
      markets: markets.map(({ chain, costs, assets, health }) => ({ chain, costs, assets, ...health })), ...store.snapshot() };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(status));
  }).listen(port, () => console.log(`[cycle] paper only on :${port}`));
  void tick();
}
