export const SIZES_USD = [1_000, 10_000, 100_000, 1_000_000];

// Pairs quoted on every chain that lists both legs; both directions.
// Cross-chain routes only form where the pair exists on both ends —
// single-chain pairs (USDC.e) still record venue-health data.
export const PAIRS: { base: string; quote: string }[] = [
  { base: "USDC", quote: "USDT" },
  { base: "USDC", quote: "DAI" },
  { base: "USDC", quote: "USDe" },
  { base: "USDC", quote: "PYUSD" },
  { base: "USDC", quote: "USDC.e" },
  { base: "USDC", quote: "USDG" },
  // USDG/USDe is the only stable/stable pair on Robinhood Chain (no bridged
  // USDC/USDT there). It also lists on mainnet, so this pair forms the
  // cross-venue USDG basis (Hood v4 vs mainnet) off the shared USDe leg.
  { base: "USDG", quote: "USDe" },
];

// Episode detection thresholds (net bps after cost model)
export const EPISODE_OPEN_BPS = Number(process.env.EPISODE_OPEN_BPS ?? 3);
export const EPISODE_CLOSE_BPS = Number(process.env.EPISODE_CLOSE_BPS ?? 1);

export const POLL_INTERVAL_MS = Number(
  process.env.DELTA_POLL_INTERVAL_MS ?? 60_000,
);

// A full sequential sweep can take most of a poll. The two directions of
// one pair are much closer together and must agree within half a poll.
export const MAX_QUOTE_AGE_MS = Math.min(90_000, 2 * POLL_INTERVAL_MS);
export const MAX_QUOTE_SKEW_MS = Math.min(30_000, POLL_INTERVAL_MS / 2);

// A swap leg whose price degrades more than this from the smallest size to
// the quoted size is treated as a thin pool (no real liquidity), not a
// tradeable dislocation. Keeps deep depegs, drops empty-pool fantasy.
export const MAX_IMPACT_BPS = Number(process.env.DELTA_MAX_IMPACT_BPS ?? 75);

// Absolute sanity bound on a cross-chain round-trip. A stable/stable cycle
// showing more gross than this is a broken/garbage quote (a single mispriced
// leg routing through an empty pool), not a real dislocation — drop it before
// it reaches the episode catalog or paper ledger. Genuine depegs net far less
// than 2% on a round trip; the leaks we've seen are 25%+ (2500bps).
export const MAX_GROSS_BPS = Number(process.env.DELTA_MAX_GROSS_BPS ?? 200);

export const DB_PATH = process.env.DELTA_DB_PATH ?? "delta.db";

export const PORT = Number(process.env.DELTA_PORT ?? 4747);

export const PUBLIC_DIR = process.env.DELTA_PUBLIC_DIR ?? "public/delta";

export interface EvmToken {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
}

export interface EvmChainConfig {
  name: string;
  rpcUrl: string;
  quoterV2: `0x${string}`;
  feeTiers: number[];
  tokens: Record<string, EvmToken>;
}

export const EVM_CHAINS: EvmChainConfig[] = [
  {
    name: "ethereum",
    rpcUrl: process.env.ETH_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    feeTiers: [100, 500],
    tokens: {
      USDC: {
        symbol: "USDC",
        address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        decimals: 6,
      },
      USDT: {
        symbol: "USDT",
        address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
        decimals: 6,
      },
      DAI: {
        symbol: "DAI",
        address: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
        decimals: 18,
      },
      USDe: {
        symbol: "USDe",
        address: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3",
        decimals: 18,
      },
      PYUSD: {
        symbol: "PYUSD",
        address: "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8",
        decimals: 6,
      },
      // Paxos Global Dollar — Robinhood's chosen stablecoin (Robinhood Earn
      // lends USDG). Verified on-chain: symbol USDG, 6 decimals. Deep mainnet
      // DEX liquidity via Kyber (flat ~1.0000 to $1M). This mainnet leg is the
      // reference for the Robinhood Chain USDG basis; the Hood leg needs its
      // own quote source (no keyless aggregator indexes chain 4663 yet).
      USDG: {
        symbol: "USDG",
        address: "0xe343167631d89B6Ffc58B88d6b7fB0228795491D",
        decimals: 6,
      },
    },
  },
  {
    name: "base",
    rpcUrl: process.env.BASE_RPC_URL ?? "https://mainnet.base.org",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    feeTiers: [100, 500],
    tokens: {
      USDC: {
        symbol: "USDC",
        address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        decimals: 6,
      },
      USDT: {
        symbol: "USDT",
        address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
        decimals: 6,
      },
      DAI: {
        symbol: "DAI",
        address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
        decimals: 18,
      },
      USDe: {
        symbol: "USDe",
        address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34",
        decimals: 18,
      },
    },
  },
  {
    name: "arbitrum",
    rpcUrl: process.env.ARB_RPC_URL ?? "https://arb1.arbitrum.io/rpc",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    feeTiers: [100, 500],
    tokens: {
      USDC: {
        symbol: "USDC",
        address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
        decimals: 6,
      },
      USDT: {
        symbol: "USDT",
        address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
        decimals: 6,
      },
      DAI: {
        symbol: "DAI",
        address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
        decimals: 18,
      },
      USDe: {
        symbol: "USDe",
        address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34",
        decimals: 18,
      },
      "USDC.e": {
        symbol: "USDC.e",
        address: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
        decimals: 6,
      },
    },
  },
];

export const SOLANA_TOKENS: Record<string, { mint: string; decimals: number }> =
  {
    USDC: {
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      decimals: 6,
    },
    USDT: {
      mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
      decimals: 6,
    },
    PYUSD: {
      mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
      decimals: 6,
    },
  };

export const JUPITER_QUOTE_URL = "https://lite-api.jup.ag/swap/v1/quote";

// Robinhood Chain (chain 4663) — no keyless aggregator indexes it yet
// (Kyber/Odos both 404), so we quote its Uniswap v4 pools directly on-chain
// via the free public RPC. v4 is a singleton PoolManager; a swap is quoted
// through the V4Quoter with the pool's full PoolKey (fee/tickSpacing/hooks).
// Addresses verified on-chain 2026-07-03 (all have code; PoolManager custodies
// ~$2.4M USDG + $630k USDe). Pool configs discovered via V4Quoter probe.
export interface HoodPoolKey {
  fee: number;
  tickSpacing: number;
  hooks: `0x${string}`;
}

export const HOOD_CONFIG = {
  name: "robinhood",
  rpcUrl: process.env.HOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
  v4Quoter: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94" as `0x${string}`,
  tokens: {
    USDG: {
      symbol: "USDG",
      address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as `0x${string}`,
      decimals: 6,
    },
    USDe: {
      symbol: "USDe",
      address: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34" as `0x${string}`,
      decimals: 18,
    },
  } as Record<string, EvmToken>,
  // Keyed by unordered "SYM/SYM"; the quoter checks both orderings.
  pools: {
    "USDG/USDe": {
      fee: 100,
      tickSpacing: 1,
      hooks: "0x0000000000000000000000000000000000000000",
    },
  } as Record<string, HoodPoolKey>,
};

export const CHAIN_NAMES = [
  ...EVM_CHAINS.map((c) => c.name),
  "solana",
  HOOD_CONFIG.name,
];
