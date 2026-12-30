export const sizes = [250, 500, 1000, 2500, 5000, 9000];

export interface Request {
  from: string;
  to: string;
  amount: bigint;
  only?: string;
  exclude?: string;
}
export interface Fill { pool: string; out: bigint }
export type Quote = (requests: Request[]) => Promise<Fill[][]>;
export interface Route {
  tokens: string[];
  pools: string[];
  amounts: string[]; // exact token units, including initial and final USDC
  gross: number;
  cost: number;
  net: number;
}
export interface Costs { gasPerSwap: number; bufferBps: number; tipBps: number }

function price(tokens: string[], fills: Fill[], input: bigint, costs: Costs): Route {
  const gross = Number(fills[fills.length - 1].out - input) / 1e6;
  const cost = fills.length * costs.gasPerSwap + Number(input) / 1e10 * (costs.bufferBps + costs.tipBps);
  return {
    tokens, pools: fills.map(f => f.pool), amounts: [String(input), ...fills.map(f => String(f.out))],
    gross, cost, net: gross - cost,
  };
}

// Distinct pairs in a triangle cannot reuse a pool. AMM output is monotone
// in input, so keep the best prefix. For A→B→A keep two first pools: the
// best one can be the one we need to use on the way back.
export async function search(assets: string[], size: number, quote: Quote, costs: Costs): Promise<Route[]> {
  const input = BigInt(size) * 1_000_000n;
  const starts = await quote(assets.map(to => ({ from: 'USDC', to, amount: input })));
  const hops: Request[] = [];
  const prefixes: Fill[] = [];
  for (const [i, fills] of starts.entries()) {
    const from = assets[i];
    for (const f of fills.slice(0, 2)) {
      hops.push({ from, to: 'USDC', amount: f.out, exclude: f.pool });
      prefixes.push(f);
    }
    if (!fills.length) continue;
    for (const to of assets) {
      if (from === to) continue;
      hops.push({ from, to, amount: fills[0].out });
      prefixes.push(fills[0]);
    }
  }
  const middle = await quote(hops);
  const routes: Route[] = [];
  const returns: Request[] = [];
  const triangles: number[] = [];
  for (const [i, fills] of middle.entries()) {
    const { from, to } = hops[i];
    if (to === 'USDC') {
      for (const f of fills) {
        if (f.pool !== prefixes[i].pool) routes.push(price(['USDC', from, to], [prefixes[i], f], input, costs));
      }
    } else if (fills.length) {
      triangles.push(i);
      returns.push({ from: to, to: 'USDC', amount: fills[0].out });
    }
  }
  const ends = await quote(returns);
  for (const [j, fills] of ends.entries()) {
    const i = triangles[j];
    const { from, to } = hops[i];
    for (const f of fills) {
      routes.push(price(['USDC', from, to, 'USDC'], [prefixes[i], middle[i][0], f], input, costs));
    }
  }
  return routes.sort((a, b) => b.net - a.net);
}

// A later block must price the identical path, not the current winner.
export async function reprice(route: Route, quote: Quote, costs: Costs): Promise<Route | null> {
  const input = BigInt(route.amounts[0]);
  let amount = input;
  const fills: Fill[] = [];
  for (const [i, only] of route.pools.entries()) {
    const [[fill]] = await quote([{ from: route.tokens[i], to: route.tokens[i + 1], only, amount }]);
    if (!fill || fill.pool !== only) return null;
    fills.push(fill);
    amount = fill.out;
  }
  return price(route.tokens, fills, input, costs);
}
