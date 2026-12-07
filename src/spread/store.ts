import Database from "better-sqlite3";
import type { Episode } from "./derive/episodes.js";
import type { SpreadEvent } from "./derive/events.js";
import type { PaperEntry, PaperStats } from "./derive/paper.js";
import type { Book, Cell, ChainTick, DexQuote, Kind, PerpMark } from "./types.js";

export interface RouteAgg {
  route: string;
  pair: string;
  kind: Kind;
  ticks: number;
  positiveShare: number;
  p50Bps: number;
  p90Bps: number;
  maxBps: number;
  currentNetBps: number | null;
}

// Raw books + raw DEX quotes are the source of truth; cells, episodes and
// paper entries are derived and can be rebuilt (npm run spread:backfill).

export class Store {
  private db: Database.Database;
  private insBook: Database.Statement;
  private insQuote: Database.Statement;
  private insChainTick: Database.Statement;
  private insMark: Database.Statement;
  private insCell: Database.Statement;
  private upHour: Database.Statement;
  private upHist: Database.Statement;
  private insEvent: Database.Statement;
  private upEvent: Database.Statement;
  private insEventTick: Database.Statement;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS books (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        venue TEXT NOT NULL,
        symbol TEXT NOT NULL,
        bids TEXT NOT NULL,
        asks TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_books_ts ON books(ts);
      CREATE TABLE IF NOT EXISTS dex_quotes (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        chain TEXT NOT NULL,
        dex TEXT NOT NULL DEFAULT '',
        pair TEXT NOT NULL,
        dir TEXT NOT NULL,
        amount_in REAL NOT NULL,
        amount_out REAL NOT NULL,
        fee_tier INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dex_quotes_ts ON dex_quotes(ts);
      CREATE TABLE IF NOT EXISTS chain_ticks (
        ts INTEGER NOT NULL, chain TEXT NOT NULL, block_number INTEGER NOT NULL, block_ts INTEGER NOT NULL, lag_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chain_ticks_ts ON chain_ticks(ts);
      CREATE TABLE IF NOT EXISTS perp_marks (
        ts INTEGER NOT NULL, venue TEXT NOT NULL, pair TEXT NOT NULL, mark REAL NOT NULL, oracle REAL NOT NULL, funding_hourly REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_perp_marks_ts ON perp_marks(ts);
    `);
    this.migrate();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cells (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        pair TEXT NOT NULL,
        kind TEXT NOT NULL,
        buy TEXT NOT NULL,
        sell TEXT NOT NULL,
        route TEXT NOT NULL,
        size REAL NOT NULL,
        buy_px REAL NOT NULL,
        sell_px REAL NOT NULL,
        gross_bps REAL NOT NULL,
        fee_bps REAL NOT NULL,
        gas_bps REAL NOT NULL,
        rebal_bps REAL NOT NULL,
        cost_bps REAL NOT NULL,
        net_bps REAL NOT NULL,
        net_usd REAL NOT NULL,
        flag INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_cells_ts ON cells(ts);
      -- Partial: only flagged cells are in it, so /api/flagged and the 24h
      -- count never touch the 26M normal rows. Building it on an existing DB
      -- is one sequential pass over cells (once, at the first start).
      CREATE INDEX IF NOT EXISTS idx_cells_flag_ts ON cells(ts) WHERE flag = 1;
      CREATE INDEX IF NOT EXISTS idx_cells_route_size_ts ON cells(route, size, ts);
      -- Hourly rollups of cells, maintained on insert. Stats read these, never
      -- the cells table: a week of cells is ~8M rows and the box has 1 GB.
      CREATE TABLE IF NOT EXISTS cell_hour (
        route TEXT NOT NULL, size REAL NOT NULL, hour INTEGER NOT NULL,
        pair TEXT NOT NULL, kind TEXT NOT NULL,
        n INTEGER NOT NULL, pos INTEGER NOT NULL, max_bps REAL NOT NULL,
        PRIMARY KEY (route, size, hour)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS cell_hist (
        route TEXT NOT NULL, size REAL NOT NULL, hour INTEGER NOT NULL, bucket INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (route, size, hour, bucket)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY,
        route TEXT NOT NULL,
        opened_ts INTEGER NOT NULL,
        closed_ts INTEGER,
        peak_bps REAL NOT NULL,
        peak_size REAL NOT NULL,
        peak_usd REAL NOT NULL,
        last_ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_opened ON episodes(opened_ts);
      CREATE TABLE IF NOT EXISTS paper_entries (
        id INTEGER PRIMARY KEY,
        opened_ts INTEGER NOT NULL,
        route TEXT NOT NULL,
        size REAL NOT NULL,
        expected_net_bps REAL NOT NULL,
        expected_usd REAL NOT NULL,
        settled_ts INTEGER,
        realized_net_bps REAL,
        realized_usd REAL
      );
      CREATE INDEX IF NOT EXISTS idx_paper_settled ON paper_entries(settled_ts);
      -- Market-wide events (derive/events.ts). AUTOINCREMENT so a backfill that
      -- rebuilds events never reuses an id that event_ticks still points at.
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        opened_ts INTEGER NOT NULL,
        closed_ts INTEGER,
        last_ts INTEGER NOT NULL,
        peak_bps REAL NOT NULL,
        peak_route TEXT NOT NULL,
        peak_size REAL NOT NULL,
        peak_usd REAL NOT NULL,
        n_cells INTEGER NOT NULL,
        n_flagged INTEGER NOT NULL,
        max_flagged_gross REAL,
        routes TEXT NOT NULL,
        chains TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_opened ON events(opened_ts);
      -- Raw inputs of every tick while an event is open (+ pre-roll). Raw, not
      -- derived: a backfill can't recreate these, so it never deletes them.
      -- A rowid table, not WITHOUT ROWID: payloads are ~100s of KB and SQLite
      -- recommends WITHOUT ROWID only for rows well under a page. payload is
      -- the last column so a scan on (event_id, ts) never reads its overflow.
      CREATE TABLE IF NOT EXISTS event_ticks (
        event_id INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (event_id, ts)
      );
    `);
    this.ensureRollups();
    this.insBook = this.db.prepare(
      `INSERT INTO books (ts, venue, symbol, bids, asks) VALUES (?, ?, ?, ?, ?)`,
    );
    this.insQuote = this.db.prepare(
      `INSERT INTO dex_quotes (ts, chain, dex, pair, dir, amount_in, amount_out, fee_tier)
       VALUES (@ts, @chain, @dex, @pair, @dir, @amountIn, @amountOut, @feeTier)`,
    );
    this.insChainTick = this.db.prepare(
      `INSERT INTO chain_ticks (ts, chain, block_number, block_ts, lag_ms) VALUES (@ts, @chain, @blockNumber, @blockTs, @lagMs)`,
    );
    this.insMark = this.db.prepare(
      `INSERT INTO perp_marks (ts, venue, pair, mark, oracle, funding_hourly) VALUES (@ts, @venue, @pair, @mark, @oracle, @fundingHourly)`,
    );
    this.upHour = this.db.prepare(
      `INSERT INTO cell_hour (route, size, hour, pair, kind, n, pos, max_bps) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT DO UPDATE SET n = n + 1, pos = pos + excluded.pos, max_bps = MAX(max_bps, excluded.max_bps)`,
    );
    this.upHist = this.db.prepare(
      `INSERT INTO cell_hist (route, size, hour, bucket, n) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT DO UPDATE SET n = n + 1`,
    );
    this.insCell = this.db.prepare(
      `INSERT INTO cells (ts, pair, kind, buy, sell, route, size, buy_px, sell_px,
         gross_bps, fee_bps, gas_bps, rebal_bps, cost_bps, net_bps, net_usd, flag)
       VALUES (@ts, @pair, @kind, @buy, @sell, @route, @size, @buyPx, @sellPx,
         @grossBps, @feeBps, @gasBps, @rebalBps, @costBps, @netBps, @netUsd, @flag)`,
    );
    this.insEvent = this.db.prepare(
      `INSERT INTO events (opened_ts, closed_ts, last_ts, peak_bps, peak_route, peak_size, peak_usd, n_cells, n_flagged, max_flagged_gross, routes, chains)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.upEvent = this.db.prepare(
      `UPDATE events SET closed_ts = ?, last_ts = ?, peak_bps = ?, peak_route = ?, peak_size = ?, peak_usd = ?,
         n_cells = ?, n_flagged = ?, max_flagged_gross = ?, routes = ?, chains = ? WHERE id = ?`,
    );
    this.insEventTick = this.db.prepare(
      `INSERT OR IGNORE INTO event_ticks (event_id, ts, payload) VALUES (?, ?, ?)`,
    );
  }

  // Schema v1 (2026-11-02) had chain/cex/dir cells and no `dex` on quotes.
  // Raw tables are the source of truth, so: add the column, tag old quotes
  // as Uniswap (the only DEX v1 quoted), and drop every derived table —
  // routes are keyed differently now. `npm run spread:backfill` rebuilds.
  private migrate(): void {
    const cols = (t: string) =>
      (this.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols("dex_quotes").includes("dex")) {
      this.db.exec(`ALTER TABLE dex_quotes ADD COLUMN dex TEXT NOT NULL DEFAULT ''`);
    }
    this.db.exec(`UPDATE dex_quotes SET dex = chain || '/uni' WHERE dex = ''`);
    const cellCols = cols("cells");
    if (cellCols.length && !cellCols.includes("kind")) {
      console.warn("[spread:store] v1 cells schema found — dropping derived tables; run spread:backfill");
      this.db.exec(`DROP TABLE cells; DROP TABLE IF EXISTS episodes; DROP TABLE IF EXISTS paper_entries;`);
    } else if (cellCols.length && !cellCols.includes("flag")) {
      // Schema-only in SQLite (constant default): instant on an 11 GB table.
      this.db.exec(`ALTER TABLE cells ADD COLUMN flag INTEGER NOT NULL DEFAULT 0`);
    }
  }

  // Rollups are derived; an older DB has cells but no rollups.
  private ensureRollups(): void {
    const hasRollup = (this.db.prepare(`SELECT 1 FROM cell_hour LIMIT 1`).get() as unknown) !== undefined;
    const hasCells = (this.db.prepare(`SELECT 1 FROM cells LIMIT 1`).get() as unknown) !== undefined;
    if (hasCells && !hasRollup) {
      console.log("[spread:store] building hourly rollups from cells (one-off, minutes on a small box)");
      const t = Date.now();
      this.rebuildRollups();
      console.log(`[spread:store] rollups built in ${Math.round((Date.now() - t) / 1000)}s`);
    }
  }

  private static HOUR_MS = 3_600_000;
  // floor(net_bps) in SQL (CAST truncates toward zero)
  private static BUCKET_SQL = "CAST(net_bps AS INTEGER) - (net_bps < CAST(net_bps AS INTEGER))";

  rebuildRollups(): void {
    this.db.exec(`
      DELETE FROM cell_hour; DELETE FROM cell_hist;
      INSERT INTO cell_hour SELECT route, size, ts / ${Store.HOUR_MS}, MIN(pair), MIN(kind), COUNT(*), SUM(net_bps > 0), MAX(net_bps)
        FROM cells WHERE flag = 0 GROUP BY route, size, ts / ${Store.HOUR_MS};
      INSERT INTO cell_hist SELECT route, size, ts / ${Store.HOUR_MS}, ${Store.BUCKET_SQL}, COUNT(*)
        FROM cells WHERE flag = 0 GROUP BY route, size, ts / ${Store.HOUR_MS}, ${Store.BUCKET_SQL};
    `);
  }

  private addCell(c: Cell): void {
    this.insCell.run(c);
    if (c.flag) return; // stored for the record, never in the stats
    const hour = Math.floor(c.ts / Store.HOUR_MS);
    this.upHour.run(c.route, c.size, hour, c.pair, c.kind, c.netBps > 0 ? 1 : 0, c.netBps);
    this.upHist.run(c.route, c.size, hour, Math.floor(c.netBps));
  }

  insertTick(books: Book[], quotes: DexQuote[], cells: Cell[], chainTicks: ChainTick[] = [], marks: PerpMark[] = []): void {
    this.db.transaction(() => {
      for (const b of books)
        this.insBook.run(b.ts, b.venue, b.symbol, JSON.stringify(b.bids), JSON.stringify(b.asks));
      for (const q of quotes) this.insQuote.run(q);
      for (const t of chainTicks) this.insChainTick.run(t);
      for (const m of marks) this.insMark.run(m);
      for (const c of cells) this.addCell(c);
    })();
  }

  insertCells(cells: Cell[]): void {
    this.db.transaction(() => {
      for (const c of cells) this.addCell(c);
    })();
  }

  clearCells(): void {
    this.db.exec(`DELETE FROM cells; DELETE FROM cell_hour; DELETE FROM cell_hist`);
  }

  // ---- raw replay ----
  // Streamed one tick at a time: a day of raw books is hundreds of MB
  // parsed, and the VPS has 1 GB. Buckets are round(ts / pollMs).

  tickBuckets(pollMs: number): number[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT CAST(ROUND(CAST(ts AS REAL) / ?) AS INTEGER) AS b FROM dex_quotes ORDER BY b`,
        )
        .all(pollMs) as { b: number }[]
    ).map((r) => r.b);
  }

  rawBetween(fromTs: number, toTs: number): { books: Book[]; quotes: DexQuote[]; chainTicks: ChainTick[]; marks: PerpMark[] } {
    const books = (
      this.db
        .prepare(`SELECT ts, venue, symbol, bids, asks FROM books WHERE ts >= ? AND ts < ? ORDER BY ts`)
        .all(fromTs, toTs) as { ts: number; venue: string; symbol: string; bids: string; asks: string }[]
    ).map((r) => ({
      ts: r.ts,
      venue: r.venue,
      symbol: r.symbol,
      bids: JSON.parse(r.bids),
      asks: JSON.parse(r.asks),
    }));
    const quotes = this.db
      .prepare(
        `SELECT ts, chain, dex, pair, dir, amount_in AS amountIn, amount_out AS amountOut, fee_tier AS feeTier
         FROM dex_quotes WHERE ts >= ? AND ts < ? ORDER BY ts`,
      )
      .all(fromTs, toTs) as DexQuote[];
    const chainTicks = this.db
      .prepare(`SELECT ts, chain, block_number AS blockNumber, block_ts AS blockTs, lag_ms AS lagMs FROM chain_ticks WHERE ts >= ? AND ts < ?`)
      .all(fromTs, toTs) as ChainTick[];
    const marks = this.db
      .prepare(`SELECT ts, venue, pair, mark, oracle, funding_hourly AS fundingHourly FROM perp_marks WHERE ts >= ? AND ts < ?`)
      .all(fromTs, toTs) as PerpMark[];
    return { books, quotes, chainTicks, marks };
  }

  // ---- cells ----

  private rowToCell(r: Record<string, unknown>): Cell {
    return {
      ts: r.ts as number,
      pair: r.pair as string,
      kind: r.kind as Cell["kind"],
      buy: r.buy as string,
      sell: r.sell as string,
      route: r.route as string,
      size: r.size as number,
      buyPx: r.buy_px as number,
      sellPx: r.sell_px as number,
      grossBps: r.gross_bps as number,
      feeBps: r.fee_bps as number,
      gasBps: r.gas_bps as number,
      rebalBps: r.rebal_bps as number,
      costBps: r.cost_bps as number,
      netBps: r.net_bps as number,
      netUsd: r.net_usd as number,
      flag: (r.flag as number) ?? 0,
    };
  }

  // Latest cell per (route, size), flagged ones included (flag set) so the
  // dashboard can grey them; anything ranking them must skip flag = 1.
  latestCells(): Cell[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM cells c
         JOIN (SELECT route, size, MAX(ts) AS max_ts FROM cells GROUP BY route, size) m
           ON c.route = m.route AND c.size = m.size AND c.ts = m.max_ts`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToCell(r));
  }

  cellsSince(ts: number, size?: number): Cell[] {
    const rows = (
      size === undefined
        ? this.db.prepare(`SELECT * FROM cells WHERE ts >= ? ORDER BY ts`).all(ts)
        : this.db
            .prepare(`SELECT * FROM cells WHERE ts >= ? AND size = ? ORDER BY ts`)
            .all(ts, size)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.rowToCell(r));
  }

  // Retention. Freed pages are reused by SQLite; the file never shrinks
  // without a VACUUM, which needs the new size free on disk.
  prune(beforeTs: number, rollupBeforeTs: number): { books: number; quotes: number; cells: number } {
    const h = Math.floor(rollupBeforeTs / Store.HOUR_MS);
    this.db.prepare(`DELETE FROM cell_hour WHERE hour < ?`).run(h);
    this.db.prepare(`DELETE FROM cell_hist WHERE hour < ?`).run(h);
    // events + their raw capture live as long as the rollups
    this.db.prepare(`DELETE FROM event_ticks WHERE ts < ?`).run(rollupBeforeTs);
    this.db.prepare(`DELETE FROM events WHERE opened_ts < ? AND closed_ts IS NOT NULL`).run(rollupBeforeTs);
    this.db.prepare(`DELETE FROM chain_ticks WHERE ts < ?`).run(beforeTs);
    this.db.prepare(`DELETE FROM perp_marks WHERE ts < ?`).run(beforeTs);
    return {
      books: this.db.prepare(`DELETE FROM books WHERE ts < ?`).run(beforeTs).changes,
      quotes: this.db.prepare(`DELETE FROM dex_quotes WHERE ts < ?`).run(beforeTs).changes,
      cells: this.db.prepare(`DELETE FROM cells WHERE ts < ?`).run(beforeTs).changes,
    };
  }

  // Per-route aggregates at one size over a window, from the hourly rollups.
  // Quantiles come from 1-bps histogram buckets (bucket midpoint), which is
  // all the dashboard needs and keeps a 30-day window at a few ms.
  routeAgg(sinceTs: number, size: number): RouteAgg[] {
    const fromHour = Math.floor(sinceTs / Store.HOUR_MS);
    const hours = this.db
      .prepare(
        `SELECT route, MIN(pair) AS pair, MIN(kind) AS kind, SUM(n) AS ticks, SUM(pos) AS pos, MAX(max_bps) AS maxBps
         FROM cell_hour WHERE hour >= ? AND size = ? GROUP BY route`,
      )
      .all(fromHour, size) as { route: string; pair: string; kind: Kind; ticks: number; pos: number; maxBps: number }[];
    const hist = this.db
      .prepare(
        `SELECT route, bucket, SUM(n) AS n FROM cell_hist WHERE hour >= ? AND size = ?
         GROUP BY route, bucket ORDER BY route, bucket`,
      )
      .all(fromHour, size) as { route: string; bucket: number; n: number }[];
    const byRoute = new Map<string, { bucket: number; n: number }[]>();
    for (const h of hist) (byRoute.get(h.route) ?? byRoute.set(h.route, []).get(h.route)!).push(h);
    const quantile = (route: string, total: number, q: number): number => {
      const target = Math.min(total - 1, Math.floor(q * total));
      let seen = 0;
      for (const b of byRoute.get(route) ?? []) {
        seen += b.n;
        if (seen > target) return b.bucket + 0.5;
      }
      return NaN;
    };
    const latest = this.db.prepare(`SELECT MAX(ts) AS ts FROM cells WHERE size = ?`).get(size) as { ts: number | null };
    const current = new Map(
      latest.ts === null
        ? []
        : (
            this.db.prepare(`SELECT route, MAX(net_bps) AS netBps FROM cells WHERE ts = ? AND size = ? AND flag = 0 GROUP BY route`).all(latest.ts, size) as {
              route: string;
              netBps: number;
            }[]
          ).map((r) => [r.route, r.netBps]),
    );
    return hours.map((h) => ({
      route: h.route,
      pair: h.pair,
      kind: h.kind,
      ticks: h.ticks,
      positiveShare: h.ticks ? h.pos / h.ticks : 0,
      p50Bps: quantile(h.route, h.ticks, 0.5),
      p90Bps: quantile(h.route, h.ticks, 0.9),
      maxBps: h.maxBps,
      currentNetBps: current.get(h.route) ?? null,
    }));
  }

  latestMarks(): PerpMark[] {
    return this.db
      .prepare(
        `SELECT ts, venue, pair, mark, oracle, funding_hourly AS fundingHourly FROM perp_marks
         WHERE ts = (SELECT MAX(ts) FROM perp_marks)`,
      )
      .all() as PerpMark[];
  }

  // Per-route net series at one size: best net per tick.
  routeSeries(minutes: number, size: number): Record<string, { ts: number; netBps: number }[]> {
    const rows = this.db
      .prepare(
        `SELECT route, ts, MAX(net_bps) AS netBps FROM cells
         WHERE ts >= ? AND size = ? AND flag = 0 GROUP BY route, ts ORDER BY ts`,
      )
      .all(Date.now() - minutes * 60_000, size) as { route: string; ts: number; netBps: number }[];
    const out: Record<string, { ts: number; netBps: number }[]> = {};
    for (const r of rows) (out[r.route] ??= []).push({ ts: r.ts, netBps: r.netBps });
    return out;
  }

  tickCount(sinceTs: number): number {
    return (
      this.db.prepare(`SELECT COUNT(DISTINCT ts) c FROM cells WHERE ts >= ?`).get(sinceTs) as {
        c: number;
      }
    ).c;
  }

  // ---- flagged (implausible) cells ----
  // INDEXED BY pins the partial index: without stats the planner could pick
  // idx_cells_ts and walk every cell in the window.

  flaggedCount(sinceTs: number): number {
    return (
      this.db.prepare(`SELECT COUNT(*) c FROM cells INDEXED BY idx_cells_flag_ts WHERE flag = 1 AND ts >= ?`).get(sinceTs) as { c: number }
    ).c;
  }

  flaggedSince(sinceTs: number, limit: number): { ts: number; route: string; size: number; grossBps: number; netBps: number }[] {
    return this.db
      .prepare(
        `SELECT ts, route, size, gross_bps AS grossBps, net_bps AS netBps FROM cells INDEXED BY idx_cells_flag_ts
         WHERE flag = 1 AND ts >= ? ORDER BY ts DESC LIMIT ?`,
      )
      .all(sinceTs, limit) as { ts: number; route: string; size: number; grossBps: number; netBps: number }[];
  }

  // ---- events ----

  insertEvent(ev: Omit<SpreadEvent, "id">): number {
    const info = this.insEvent.run(
      ev.openedTs, ev.closedTs, ev.lastTs, ev.peakBps, ev.peakRoute, ev.peakSize, ev.peakUsd,
      ev.nCells, ev.nFlagged, ev.maxFlaggedGross, JSON.stringify(ev.routes), JSON.stringify(ev.chains),
    );
    return Number(info.lastInsertRowid);
  }

  updateEvent(ev: SpreadEvent): void {
    this.upEvent.run(
      ev.closedTs, ev.lastTs, ev.peakBps, ev.peakRoute, ev.peakSize, ev.peakUsd,
      ev.nCells, ev.nFlagged, ev.maxFlaggedGross, JSON.stringify(ev.routes), JSON.stringify(ev.chains), ev.id,
    );
  }

  // One transaction per tick (or per pre-roll flush), like insertTick.
  insertEventTicks(eventId: number, ticks: { ts: number; payload: string }[]): void {
    this.db.transaction(() => {
      for (const t of ticks) this.insEventTick.run(eventId, t.ts, t.payload);
    })();
  }

  private rowToEvent(r: Record<string, unknown>): SpreadEvent & { nTicks?: number } {
    return {
      id: r.id as number,
      openedTs: r.opened_ts as number,
      closedTs: r.closed_ts as number | null,
      lastTs: r.last_ts as number,
      peakBps: r.peak_bps as number,
      peakRoute: r.peak_route as string,
      peakSize: r.peak_size as number,
      peakUsd: r.peak_usd as number,
      nCells: r.n_cells as number,
      nFlagged: r.n_flagged as number,
      maxFlaggedGross: r.max_flagged_gross as number | null,
      routes: JSON.parse(r.routes as string),
      chains: JSON.parse(r.chains as string),
      ...(r.n_ticks !== undefined ? { nTicks: r.n_ticks as number } : {}),
    };
  }

  openEvent(): SpreadEvent | null {
    const r = this.db.prepare(`SELECT * FROM events WHERE closed_ts IS NULL ORDER BY id DESC LIMIT 1`).get() as Record<string, unknown> | undefined;
    return r ? this.rowToEvent(r) : null;
  }

  recentEvents(limit: number): (SpreadEvent & { nTicks?: number })[] {
    return (
      this.db
        .prepare(
          `SELECT e.*, (SELECT COUNT(*) FROM event_ticks t WHERE t.event_id = e.id) AS n_ticks
           FROM events e ORDER BY opened_ts DESC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.rowToEvent(r));
  }

  eventById(id: number): (SpreadEvent & { nTicks: number; firstTickTs: number | null; lastTickTs: number | null }) | null {
    const r = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    const t = this.eventTickInfo(id);
    if (!r && !t.nTicks) return null;
    // an event row can be gone while its capture survives (backfill rebuilt
    // events with different thresholds): still serve the ticks
    return { ...(r ? this.rowToEvent(r) : ({ id } as SpreadEvent)), ...t };
  }

  eventTickInfo(id: number): { nTicks: number; firstTickTs: number | null; lastTickTs: number | null } {
    return this.db
      .prepare(`SELECT COUNT(*) AS nTicks, MIN(ts) AS firstTickTs, MAX(ts) AS lastTickTs FROM event_ticks WHERE event_id = ?`)
      .get(id) as { nTicks: number; firstTickTs: number | null; lastTickTs: number | null };
  }

  // One tick after `afterTs`, by PK seek. The server pages through a capture
  // with this rather than holding an iterator open: an open better-sqlite3
  // iterator locks the connection the collector writes on.
  nextEventTick(id: number, afterTs: number): { ts: number; payload: string } | undefined {
    return this.db
      .prepare(`SELECT ts, payload FROM event_ticks WHERE event_id = ? AND ts > ? ORDER BY ts LIMIT 1`)
      .get(id, afterTs) as { ts: number; payload: string } | undefined;
  }

  // Backfill: drop derived events in the replayed window (older ones can't be
  // rebuilt — their cells are past raw retention — so they stay).
  clearEventsSince(ts: number): void {
    this.db.prepare(`DELETE FROM events WHERE opened_ts >= ?`).run(ts);
  }

  // Backfill: captures whose event row was rebuilt under a new id get
  // re-pointed at the rebuilt event that covers them. Returns orphans left.
  relinkEventTicks(): { relinked: number; orphaned: number[] } {
    const orphans = this.db
      .prepare(
        `SELECT event_id AS id, MIN(ts) AS lo, MAX(ts) AS hi FROM event_ticks
         WHERE event_id NOT IN (SELECT id FROM events) GROUP BY event_id`,
      )
      .all() as { id: number; lo: number; hi: number }[];
    let relinked = 0;
    const orphaned: number[] = [];
    const find = this.db.prepare(
      `SELECT id FROM events WHERE opened_ts <= ? AND COALESCE(closed_ts, last_ts) >= ? ORDER BY opened_ts DESC LIMIT 1`,
    );
    const move = this.db.prepare(`UPDATE OR IGNORE event_ticks SET event_id = ? WHERE event_id = ?`);
    for (const o of orphans) {
      const hit = find.get(o.hi, o.lo) as { id: number } | undefined;
      if (hit) {
        move.run(hit.id, o.id);
        relinked++;
      } else orphaned.push(o.id);
    }
    return { relinked, orphaned };
  }

  // ---- episodes ----

  private rowToEpisode(r: Record<string, unknown>): Episode {
    return {
      id: r.id as number,
      route: r.route as string,
      openedTs: r.opened_ts as number,
      closedTs: r.closed_ts as number | null,
      peakBps: r.peak_bps as number,
      peakSize: r.peak_size as number,
      peakUsd: r.peak_usd as number,
      lastTs: r.last_ts as number,
    };
  }

  openEpisodes(): Episode[] {
    return (
      this.db.prepare(`SELECT * FROM episodes WHERE closed_ts IS NULL`).all() as Record<
        string,
        unknown
      >[]
    ).map((r) => this.rowToEpisode(r));
  }

  recentEpisodes(limit: number): Episode[] {
    return (
      this.db
        .prepare(`SELECT * FROM episodes ORDER BY opened_ts DESC LIMIT ?`)
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.rowToEpisode(r));
  }

  episodesSince(ts: number): Episode[] {
    return (
      this.db
        .prepare(`SELECT * FROM episodes WHERE opened_ts >= ? ORDER BY opened_ts ASC`)
        .all(ts) as Record<string, unknown>[]
    ).map((r) => this.rowToEpisode(r));
  }

  openEpisode(ep: Omit<Episode, "id" | "closedTs">): Episode {
    const info = this.db
      .prepare(
        `INSERT INTO episodes (route, opened_ts, peak_bps, peak_size, peak_usd, last_ts)
         VALUES (@route, @openedTs, @peakBps, @peakSize, @peakUsd, @lastTs)`,
      )
      .run(ep as never);
    return { ...ep, id: Number(info.lastInsertRowid), closedTs: null };
  }

  updateEpisodePeak(ep: Episode): void {
    this.db
      .prepare(`UPDATE episodes SET peak_bps = ?, peak_size = ?, peak_usd = ?, last_ts = ? WHERE id = ?`)
      .run(ep.peakBps, ep.peakSize, ep.peakUsd, ep.lastTs, ep.id);
  }

  touchEpisode(id: number, ts: number): void {
    this.db.prepare(`UPDATE episodes SET last_ts = ? WHERE id = ?`).run(ts, id);
  }

  closeEpisode(id: number, ts: number): void {
    this.db.prepare(`UPDATE episodes SET closed_ts = ? WHERE id = ?`).run(ts, id);
  }

  clearEpisodes(): void {
    this.db.exec(`DELETE FROM episodes`);
  }

  // ---- paper ledger ----

  private rowToPaper(r: Record<string, unknown>): PaperEntry {
    return {
      id: r.id as number,
      openedTs: r.opened_ts as number,
      route: r.route as string,
      size: r.size as number,
      expectedNetBps: r.expected_net_bps as number,
      expectedUsd: r.expected_usd as number,
      settledTs: r.settled_ts as number | null,
      realizedNetBps: r.realized_net_bps as number | null,
      realizedUsd: r.realized_usd as number | null,
    };
  }

  openPaperEntry(
    e: Pick<PaperEntry, "openedTs" | "route" | "size" | "expectedNetBps" | "expectedUsd">,
  ): void {
    this.db
      .prepare(
        `INSERT INTO paper_entries (opened_ts, route, size, expected_net_bps, expected_usd)
         VALUES (@openedTs, @route, @size, @expectedNetBps, @expectedUsd)`,
      )
      .run(e as never);
  }

  pendingPaperEntries(): PaperEntry[] {
    return (
      this.db.prepare(`SELECT * FROM paper_entries WHERE settled_ts IS NULL`).all() as Record<
        string,
        unknown
      >[]
    ).map((r) => this.rowToPaper(r));
  }

  // realized null = unfillable (route vanished before we could land it)
  settlePaperEntry(
    id: number,
    settledTs: number,
    realizedNetBps: number | null,
    realizedUsd: number | null,
  ): void {
    this.db
      .prepare(
        `UPDATE paper_entries SET settled_ts = ?, realized_net_bps = ?, realized_usd = ? WHERE id = ?`,
      )
      .run(settledTs, realizedNetBps, realizedUsd, id);
  }

  recentPaperEntries(limit: number): PaperEntry[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM paper_entries WHERE settled_ts IS NOT NULL ORDER BY opened_ts DESC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.rowToPaper(r));
  }

  clearPaperEntries(): void {
    this.db.exec(`DELETE FROM paper_entries`);
  }

  paperStats(sinceTs = 0): PaperStats {
    const settled = this.db
      .prepare(`SELECT * FROM paper_entries WHERE settled_ts IS NOT NULL AND opened_ts >= ?`)
      .all(sinceTs) as Record<string, unknown>[];
    const pending = (
      this.db.prepare(`SELECT COUNT(*) c FROM paper_entries WHERE settled_ts IS NULL`).get() as {
        c: number;
      }
    ).c;
    const filled = settled.filter((r) => r.realized_net_bps !== null);
    const n = filled.length;
    const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
    const exp = filled.map((r) => r.expected_net_bps as number);
    const real = filled.map((r) => r.realized_net_bps as number);
    return {
      settled: settled.length,
      filled: n,
      unfillable: settled.length - n,
      pending,
      meanExpectedBps: mean(exp),
      meanRealizedBps: mean(real),
      latencyTaxBps: mean(exp) - mean(real),
      hitRate: n ? real.filter((x) => x > 0).length / n : 0,
      realizedUsdTotal: filled.reduce((s, r) => s + (r.realized_usd as number), 0),
    };
  }
}
