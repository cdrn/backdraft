import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Collector } from "./collector.js";
import {
  CEX_EXEC,
  CEX_VENUES,
  CHAIN_NAMES,
  DEXES,
  EPISODE_OPEN_BPS,
  EVENT_BPS,
  LATENCY_MS,
  MAX_GROSS_BPS,
  PAIRS,
  POLL_INTERVAL_MS,
  PORT,
  PUBLIC_DIR,
  ROUTE_KINDS,
  SIZES_USD,
} from "./config.js";
import { cexFeeBps } from "./costs.js";
import { routeStats } from "./derive/stats.js";
import { isPaperEligible } from "./derive/spreads.js";
import type { Store } from "./store.js";

function json(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// Stream an event's captured ticks as one JSON array, a row at a time with
// backpressure. Payloads are already JSON; they're spliced in, not re-parsed.
async function streamTicks(res: ServerResponse, store: Store, id: number): Promise<void> {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.write("[");
  let after = -Infinity;
  let first = true;
  for (;;) {
    const t = store.nextEventTick(id, after);
    if (!t) break;
    after = t.ts;
    const ok = res.write(`${first ? "" : ","}{"ts":${t.ts},"payload":${t.payload}}`);
    first = false;
    if (!ok) await new Promise((r) => res.once("drain", r));
    if (res.destroyed) return;
  }
  res.end("]");
}

export function startServer(store: Store, collector?: Collector): void {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const num = (k: string, d: number) => Number(url.searchParams.get(k) ?? d);

    if (url.pathname === "/api/board")
      return json(res, store.latestCells().map(c => ({ ...c, paperEligible: isPaperEligible(c) })));

    if (url.pathname === "/api/series")
      return json(res, store.routeSeries(num("minutes", 60), num("size", SIZES_USD[0]), url.searchParams.getAll("route").slice(0, 6)));

    if (url.pathname === "/api/stats")
      return json(res, routeStats(store, num("days", 7), num("size", SIZES_USD[0])));

    if (url.pathname === "/api/flagged") {
      const hours = num("hours", 24);
      return json(res, store.flaggedSince(Date.now() - hours * 3_600_000, Math.min(num("limit", 200), 5000)));
    }

    if (url.pathname === "/api/events") return json(res, store.recentEvents(Math.min(num("limit", 50), 500)));

    const evMatch = /^\/api\/events\/(\d+)(\/ticks)?$/.exec(url.pathname);
    if (evMatch) {
      const id = Number(evMatch[1]);
      if (evMatch[2]) {
        if (!store.eventTickInfo(id).nTicks && !store.eventById(id)) {
          res.writeHead(404);
          res.end("no such event");
          return;
        }
        streamTicks(res, store, id).catch((err) => {
          console.error(`[spread:server] event ${id} ticks: ${err instanceof Error ? err.message : err}`);
          res.destroy();
        });
        return;
      }
      const ev = store.eventById(id);
      if (!ev) {
        res.writeHead(404);
        res.end("no such event");
        return;
      }
      return json(res, ev);
    }

    if (url.pathname === "/api/episodes") return json(res, store.recentEpisodes(num("limit", 50)));

    if (url.pathname === "/api/paper")
      return json(res, {
        stats: store.paperStats(Date.now() - num("days", 7) * 86_400_000),
        entries: store.recentPaperEntries(num("limit", 50)),
      });

    if (url.pathname === "/api/status")
      return json(res, {
        pollIntervalMs: POLL_INTERVAL_MS,
        latencyMs: LATENCY_MS,
        sizes: SIZES_USD,
        chains: CHAIN_NAMES,
        kinds: ROUTE_KINDS,
        dexes: DEXES.map((d) => ({ id: d.id, label: d.label, quotes: collector?.dexQuoteCounts.get(d.id) ?? 0 })),
        cex: CEX_VENUES.map((v) => ({ name: v, feeBps: cexFeeBps(v) })),
        exec: CEX_EXEC,
        openBps: EPISODE_OPEN_BPS,
        openEpisodes: store.openEpisodes().length,
        eventBps: EVENT_BPS,
        openEvent: store.openEvent(),
        flagged24h: store.flaggedCount(Date.now() - 86_400_000),
        maxGross: Object.fromEntries(PAIRS.map((p) => [p.pair, p.maxGrossBps ?? MAX_GROSS_BPS])),
        ticks24h: store.tickCount(Date.now() - 86_400_000),
        health: collector ? [...collector.health.values()] : [],
        blocks: collector ? [...collector.blocks.values()] : [],
        marks: store.latestMarks().map((m) => ({ ...m, fundingApr: m.fundingHourly * 24 * 365 })),
      });

    if (url.pathname === "/" || url.pathname === "/index.html") {
      try {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(readFileSync(join(PUBLIC_DIR, "index.html")));
      } catch {
        res.writeHead(500);
        res.end(`missing ${PUBLIC_DIR}/index.html`);
      }
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });
  server.listen(PORT, () => console.log(`[spread:server] http://localhost:${PORT}`));
}
