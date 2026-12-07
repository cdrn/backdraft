# Backdraft

## Overview
Cross-venue dislocation seismographs: `delta` (stablecoin cross-chain basis), `funding` (perp funding basis), `spread` (cross-venue realizable spread: CEX↔DEX, same-chain DEX↔DEX, CEX↔CEX). One process (`src/seismograph.ts`), one Docker image, three SQLite DBs, three dashboards (:4747 / :4748 / :4750). Pattern everywhere: poll → store raw → derive net-of-cost board → episodes with hysteresis → paper ledger → Telegram on episode open/close.

The scanner/executor/honeypot-detector that this repo started as is retired (`archive/scanner-2026-11` branch). It was the entire Alchemy bill and had no proven edge. Do not resurrect it on master.

## Tech Stack
- TypeScript (ESM, `moduleResolution: bundler`), viem, better-sqlite3, tsx, node:test
- No paid RPC. Public HTTP RPCs only; on-chain quotes are `eth_call`s. `spread` batches a whole tick into a few chunked Multicall3 calls per chain (`multicallBatchBytes` per chain — Arbitrum's public RPC caps `eth_call` gas at ~10 quoter calls).
- Docker + GitHub Actions → ghcr.io → Watchtower on the VPS

## Conventions
- Never add Co-Authored-By lines on commits or PRs
- Token/venue addresses are hardcoded and must be verified on-chain (symbol + decimals; a quoter by calling it) before landing — a one-digit typo silently drops a whole pair's cells. They must also be EIP-55 checksummed: viem rejects a wrong-case address, cast doesn't, so a cast-verified address can still yield zero quotes
- Spread venue ids: CEX = its name (`coinbase`), DEX = `<chain>/<dex>` (`base/aero`), perp = `<name>-perp` (`hl-perp`, hedge leg only); a route is `<pair> <buy>→<sell>`. Kind is derived from the venue ids. dex→dex is computed same-chain only; →perp kinds are basis trades (spot round-tripped, perp opened+closed, exit impact in rebalBps, funding reported separately)
- Raw observations are the source of truth; cells/episodes/paper entries are derived and must be rebuildable (`npm run <module>:backfill`). Changing a threshold or cost model = backfill, never hand-edit derived tables
- Cost models are editable tables in `<module>/costs.ts` with pessimal defaults; every knob is env-overridable and documented in `.env.example`
- A paper entry whose route vanished settles as `null` (unfillable), never as a sentinel number that pollutes the mean
- New instruments follow the same shape: `config / venues|quoters / costs / derive / store / collector / server / alerts / main / backfill` + `public/<module>/index.html`
- `npm test` must pass; unit tests cover pure derive math, not network calls

## Gotchas
- Coinbase delisted `*-USDC` products (unified USD/USDC book) — use `ETH-USD`, `BTC-USD`
- Binance.com returns HTTP 451 from US IPs; it's opt-in via `SPREAD_CEX`
- Arbitrum WETH is `0x82aF…fBab1`; Base WETH is the `0x4200…0006` predeploy; both readable from `QuoterV2.WETH9()`
- The spread board is red in calm markets at retail fee tiers. That is the finding, not a bug. Set `SPREAD_TAKER_BPS_*` to the real tier before interpreting it
- Every chain tick records the block number/timestamp from Multicall3; a chain more than `SPREAD_MAX_BLOCK_LAG_MS` behind is marked stale and contributes no cells that tick (raw quotes are still stored). Before this, a stale public RPC in a crash was indistinguishable from DEXes lagging the CEX
- Spread pool discovery runs on the first tick (and hourly) and takes ~20s; that one tick overruns the 10s poll by design
- A mid-cap with no cells (DEGEN at $5k) is a pair whose impact exceeds `maxGrossBps`, not a missing pool
- A persistently positive CEX↔DEX route on one pair is a broken bridge, not an arb, until proven otherwise. AERO's Nov 2026 contract migration read as +250 bps for hours because the old contract kept trading on chain while CEXes priced the new one. Check for token migrations / halted deposits before believing a green cell. Likewise `BTC arbitrum/*→okx` going green for days (Nov 2026) was WBTC trading 10–20 bps under BTC — a wrapper basis, not a venue arb (the cbBTC route on Base stayed red)
- The box has 1 GB and no swap. Anything that materialises a window of raw rows or cells in JS (a backfill, a stats endpoint) OOMs it and takes SSH down for minutes. Stream ticks, aggregate in SQLite
- Coinbase `level=2` is the whole aggregated book (~100 KB). Books are trimmed to 2× the largest clip before storing; the raw spread DB hit 15 GB in two days before that. `SPREAD_RETENTION_DAYS` (10) prunes raw + cells hourly; `/api/stats` reads the `cell_hour`/`cell_hist` rollups maintained on insert (a window query over raw cells took 25 min for 7 days)
- Spread cells with gross ABOVE the pair's `maxGrossBps` are kept with `flag = 1`, not dropped (Dec 3–5 2026: Base pools traded 1.5–13% under CEX and the old filter threw away exactly the peak). Flagged cells are inserted into `cells` but excluded from `cell_hour`/`cell_hist` (and `rebuildRollups`), `routeAgg`'s current value, `routeSeries`, the episode detector, the paper ledger and the event trigger — filter with `cells.filter(c => !c.flag)` at every new call site. Gross BELOW `−maxGrossBps` is still dropped: never an edge, and the positive mirror route carries any real dislocation. Query flagged rows only through the partial index `idx_cells_flag_ts` (`INDEXED BY`); adding it to an existing DB is one pass over `cells` at first start
- Spread events (`derive/events.ts`): one market-wide record that opens when any non-flagged cell clears `SPREAD_EVENT_BPS` net (50), closes `SPREAD_EVENT_HOLD_MS` (5 min) after the last one, and is split at `SPREAD_EVENT_MAX_MS` (60 min). While open, every tick's raw inputs go to `event_ticks` (books trimmed at 20× the largest clip / ≥200 levels, plus a 6-tick pre-roll) — ~100–300 KB per tick, so a 60-min event is tens of MB. A split continuation is recorded and alerted but NOT captured, which is what stops a standing broken pool (AERO migration) from writing ~1.5 GB/day. `event_ticks` is raw and can't be recreated: `spread:backfill` rebuilds `events` only inside the raw-retention window and re-links captures, never deletes them. Events + ticks prune at `SPREAD_ROLLUP_RETENTION_DAYS`
- While an event is open, per-episode Telegram alerts are muted (`SpreadAlert.suppressed`) — a crash opens dozens of episodes; the event open/close messages replace them. Episodes still open and close in the DB as normal
- `/api/events/:id/ticks` pages one row at a time by PK seek; never hold a better-sqlite3 iterator open across an `await` — it locks the connection the collector writes on
- `npm test` is `tsx --test src/**/*.test.ts` unquoted: sh has no `**`, so if any test file exists at `src/*/x.test.ts` the shell expands the glob to just those and the rest silently don't run. Keep spread tests under `src/spread/derive/`
- `.scratch/` is gitignored; put ad-hoc scripts there (tsx resolves node_modules from the script's directory)

## Deployment
- Push to master → CI (tsc, tests, build) → image → Watchtower restarts `seismograph`
- Secrets in `.env` on the VPS, never in repo
