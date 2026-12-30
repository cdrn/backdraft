import { BaseError, createPublicClient, encodeFunctionData, http, parseAbi } from 'viem';
import { EVM_CHAINS } from '../delta/config.js';
import { ALL_DEXES, ALL_PAIRS, type ChainConfig, type EvmToken } from '../spread/config.js';
import { buildCall } from '../spread/quoters/evm.js';
import type { Fill, Quote } from './search.js';

// Read-only eth_call to Multicall3; no wallet client or transaction path.
const abi = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] results)']);
const MAX_AGE = 25_000;
export interface Block { number: number; hash: string; timestamp: number }

export function checkBlock(block: Block, hash: string, now: number) {
  if (block.hash !== hash) throw new Error('Block changed during quotes');
  if (now - block.timestamp > MAX_AGE || block.timestamp > now + 3000) throw new Error('Stale RPC block');
}

export function market(config: ChainConfig) {
  const stable = EVM_CHAINS.find(c => c.name === config.name)!.tokens;
  const tokens = new Map<string, EvmToken>();
  for (const token of [config.usdc, stable.USDT, stable.DAI, stable.USDe,
    ...ALL_PAIRS.filter(p => p.pair === 'ETH' || p.pair === 'BTC').map(p => p.tokens[config.name])]) {
    tokens.set(token.symbol, token);
  }
  const assets = [...tokens.keys()].filter(t => t !== 'USDC');
  const dexes = ALL_DEXES.filter(d => d.chain === config.name);
  const pools = dexes.flatMap(dex => dex.tiers.map(tier => ({ dex, tier, id: `${dex.id}:${tier}` })));
  // Keep cycle fan-out off Spread's endpoints. These can have independent
  // quotas and must serve recent historical eth_call requests.
  const rpc = config.name === 'arbitrum'
    ? process.env.CYCLE_ARB_RPC_URL ?? 'https://arbitrum.drpc.org'
    : process.env.CYCLE_BASE_RPC_URL ?? 'https://base-rpc.publicnode.com';
  const client = createPublicClient({ chain: config.chain, cacheTime: 0, transport: http(rpc, { timeout: 6000, retryCount: 0 }) });
  const address = config.chain.contracts!.multicall3!.address;
  // Cache only *reverted pool probes*, never a price. A transport failure
  // rejects the whole block, rather than being interpreted as a missing pool.
  const unavailable = new Map<string, number>();
  let verified = false;
  async function atHead<T>(run: (quote: Quote, block: Block) => Promise<T>) {
    if (!verified) {
      if (await client.getChainId() !== config.chain.id) throw new Error('RPC chain mismatch');
      verified = true;
    }
    const head = await client.getBlock({ blockTag: 'latest' });
    const block = { number: Number(head.number), hash: head.hash, timestamp: Number(head.timestamp) * 1000 };
    checkBlock(block, head.hash, Date.now());
    const quote: Quote = async requests => {
      const results: Fill[][] = requests.map(() => []);
      const jobs = requests.flatMap(({ from, to, amount, only, exclude }, index) => {
        const input = tokens.get(from)!;
        const output = tokens.get(to)!;
        const pair = [from, to].sort().join('/');
        return pools.flatMap(({ dex, tier, id }) => {
          const pool = `${id}:${pair}`;
          const key = `${pool}:${from}`;
          if (pool === exclude || (only ? pool !== only : (unavailable.get(key) ?? 0) > block.timestamp)) return [];
          // WETH is always ERC-20 here; do not silently substitute native ETH.
          const call = buildCall(dex, config, input, output, amount, tier, 'cycle');
          if (!call) return [];
          return [{ index, key, pool, target: call.address, callData: encodeFunctionData(call) }];
        });
      });
      // Bound provider concurrency even on cold discovery. All quoter ABIs
      // return amountOut as their first uint256, including V4 and Slipstream.
      // Large batches amortize the public RPC request quota. Split only
      // when a particular set of pools hits the provider's gas ceiling.
      const chunk = 48;
      const batch = async (start: number, end: number): Promise<void> => {
        const part = jobs.slice(start, end);
        let rows;
        try {
          rows = await client.readContract({ address, abi, functionName: 'aggregate3', blockNumber: head.number,
            args: [part.map(({ target, callData }) => ({ target, callData, allowFailure: true }))] });
        } catch (err) {
          // Tick crossings can exhaust the RPC's eth_call gas cap even for
          // a small batch. Isolate only that failure, on the very same block.
          if (!(err instanceof BaseError) || !/out of gas/i.test(err.details ?? '')) throw err;
          if (part.length === 1) return;
          const mid = start + Math.floor(part.length / 2);
          await batch(start, mid);
          await batch(mid, end);
          return;
        }
        for (const [j, { success, returnData }] of rows.entries()) {
          const { index, key, pool } = part[j];
          if (!success || returnData.length < 66) {
            unavailable.set(key, block.timestamp + 15 * 60_000);
            continue;
          }
          unavailable.delete(key);
          const out = BigInt(returnData.slice(0, 66));
          if (out > 0n) results[index].push({ pool, out });
        }
      };
      for (let i = 0; i < jobs.length; i += 2 * chunk) {
        checkBlock(block, head.hash, Date.now());
        await Promise.all([
          batch(i, Math.min(i + chunk, jobs.length)),
          i + chunk < jobs.length ? batch(i + chunk, Math.min(i + 2 * chunk, jobs.length)) : undefined,
        ]);
      }
      for (const row of results) row.sort((a, b) => a.out === b.out ? a.pool.localeCompare(b.pool) : a.out > b.out ? -1 : 1);
      return results;
    };
    const result = await run(quote, block);
    const after = await client.getBlock({ blockNumber: head.number });
    checkBlock(block, after.hash, Date.now());
    return { block, result };
  }
  return { assets, atHead };
}
