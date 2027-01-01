import Database from "better-sqlite3";
import { HOUR_MS, hourlyRetention } from "../hourly.js";
import { MAX_QUOTE_AGE_MS } from "./config.js";
import type { BoardCell, LatestQuote } from "./derive/spreads.js";
import type { Episode } from "./derive/episodes.js";
import type { PaperEntry, PaperStats } from "./derive/paper.js";
import type { Quote } from "./types.js";

export class Store {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private opportunity: Database.Statement;
  readonly prune: (now: number) => number;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quotes (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        chain TEXT NOT NULL,
        venue TEXT NOT NULL,
        token_in TEXT NOT NULL,
        token_out TEXT NOT NULL,
        amount_in REAL NOT NULL,
        amount_out REAL NOT NULL,
        price REAL NOT NULL,
        bps REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quotes_ts ON quotes(ts);
      CREATE INDEX IF NOT EXISTS idx_quotes_chain_ts ON quotes(chain, ts);
      CREATE TABLE IF NOT EXISTS latest_tick (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        previous_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS opportunity_hour (
        hour INTEGER NOT NULL, route TEXT NOT NULL, size REAL NOT NULL,
        peak_ts INTEGER NOT NULL, buy_price REAL NOT NULL, sell_price REAL NOT NULL,
        gross_bps REAL NOT NULL, cost_bps REAL NOT NULL, net_bps REAL NOT NULL,
        net_usd REAL NOT NULL, via TEXT NOT NULL, minutes REAL NOT NULL,
        PRIMARY KEY (hour, route, size)
      ) WITHOUT ROWID;
    `);
    this.ensureDerivedTables();
    const expire = hourlyRetention(this.db, "quotes", "quote_hour", {
      chain: "TEXT", venue: "TEXT", token_in: "TEXT", token_out: "TEXT", amount_in: "REAL",
    }, ["price", "bps"]);
    // INTEGER PRIMARY KEY ids can be reused when even the latest sweep expires.
    const clamp = this.db.prepare(`
      UPDATE latest_tick SET previous_id = MIN(previous_id, (SELECT COALESCE(MAX(id), 0) FROM quotes))
    `);
    this.prune = this.db.transaction((now: number) => {
      const deleted = expire(now);
      if (deleted) clamp.run();
      return deleted;
    }).immediate;
    this.opportunity = this.db.prepare(`
      INSERT INTO opportunity_hour VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET
        peak_ts = excluded.peak_ts, buy_price = excluded.buy_price, sell_price = excluded.sell_price,
        gross_bps = excluded.gross_bps, cost_bps = excluded.cost_bps, net_bps = excluded.net_bps,
        net_usd = excluded.net_usd, via = excluded.via, minutes = excluded.minutes
      WHERE excluded.net_bps > net_bps
    `);
    this.insertStmt = this.db.prepare(`
      INSERT INTO quotes (ts, chain, venue, token_in, token_out, amount_in, amount_out, price, bps)
      VALUES (@ts, @chain, @venue, @tokenIn, @tokenOut, @amountIn, @amountOut, @price, @bps)
    `);
  }

  private ensureDerivedTables(): void {
    this.db.exec(`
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
        entry_buy REAL,
        entry_cost_bps REAL,
        settled_ts INTEGER,
        realized_net_bps REAL,
        realized_usd REAL
      );
      CREATE INDEX IF NOT EXISTS idx_paper_settled ON paper_entries(settled_ts);
    `);
    // Leave old rows intact: their original buy and transfer cost are unknown.
    const columns = this.db.pragma("table_info(paper_entries)") as { name: string }[];
    for (const name of ["entry_buy", "entry_cost_bps"]) {
      if (!columns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE paper_entries ADD COLUMN ${name} REAL`);
      }
    }
  }

  // Only the explicit backfill command replaces the active derived tables.
  // Rename them in place so even an interrupted replay retains every row.
  archiveForBackfill(): string {
    const suffix = `before_${Date.now()}`;
    this.db.transaction(() => {
      this.db.exec(`
        DROP INDEX idx_episodes_opened;
        DROP INDEX idx_paper_settled;
        ALTER TABLE episodes RENAME TO episodes_${suffix};
        ALTER TABLE paper_entries RENAME TO paper_entries_${suffix};
      `);
      this.ensureDerivedTables();
    })();
    return suffix;
  }

  insert(quotes: Quote[], board?: BoardCell[], now = Date.now()): void {
    const tx = this.db.transaction((rows: Quote[]) => {
      // Never carry a missing leg over from a previous poll, even when the
      // last successful poll was recent. An empty sweep also advances this.
      this.db.prepare(`
        INSERT OR REPLACE INTO latest_tick (id, previous_id)
        VALUES (1, (SELECT COALESCE(MAX(id), 0) FROM quotes))
      `).run();
      for (const row of rows) this.insertStmt.run(row);
      // Save the best executable observation per size even below alert and
      // paper thresholds. Backfills never rewrite this live evidence.
      if (!board) return;
      const hour = Math.floor(now / HOUR_MS);
      for (const c of board) {
        if (c.indicative || !(c.netBps > 0)) continue;
        this.opportunity.run(
          hour, `${c.pair} ${c.from}→${c.to}`, c.size, now, c.buyPrice, c.sellPrice,
          c.grossBps, c.costBps, c.netBps, c.netUsd, c.via, c.minutes,
        );
      }
    });
    tx(quotes);
  }

  series(minutes: number, sizeUsd: number): unknown[] {
    return this.db
      .prepare(
        `SELECT ts, chain, venue, token_in AS tokenIn, token_out AS tokenOut,
                amount_in AS amountIn, price, bps
         FROM quotes
         WHERE ts >= ? AND amount_in = ?
         ORDER BY ts ASC`,
      )
      .all(Date.now() - minutes * 60_000, sizeUsd);
  }

  latest(now = Date.now()): LatestQuote[] {
    return this.db
      .prepare(
        `SELECT ts, chain, venue, token_in AS tokenIn, token_out AS tokenOut,
                amount_in AS amountIn, price, bps
         FROM quotes WHERE id > (SELECT previous_id FROM latest_tick WHERE id = 1)
         AND ts BETWEEN ? AND ?`,
      )
      .all(now - MAX_QUOTE_AGE_MS, now) as LatestQuote[];
  }

  quotesSince(
    ts: number,
  ): {
    ts: number;
    chain: string;
    tokenIn: string;
    tokenOut: string;
    amountIn: number;
    price: number;
  }[] {
    return this.db
      .prepare(
        `SELECT ts, chain, token_in AS tokenIn, token_out AS tokenOut,
                amount_in AS amountIn, price
         FROM quotes WHERE ts >= ? ORDER BY ts ASC`,
      )
      .all(ts) as never;
  }

  allQuotesOrdered(): ReturnType<Store["quotesSince"]> {
    return this.quotesSince(0);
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
      this.db
        .prepare(`SELECT * FROM episodes WHERE closed_ts IS NULL`)
        .all() as Record<string, unknown>[]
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
        .prepare(
          `SELECT * FROM episodes WHERE opened_ts >= ? ORDER BY opened_ts ASC`,
        )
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
      .prepare(
        `UPDATE episodes SET peak_bps = ?, peak_size = ?, peak_usd = ?, last_ts = ? WHERE id = ?`,
      )
      .run(ep.peakBps, ep.peakSize, ep.peakUsd, ep.lastTs, ep.id);
  }

  touchEpisode(id: number, ts: number): void {
    this.db.prepare(`UPDATE episodes SET last_ts = ? WHERE id = ?`).run(ts, id);
  }

  closeEpisode(id: number, ts: number): void {
    this.db
      .prepare(`UPDATE episodes SET closed_ts = ? WHERE id = ?`)
      .run(ts, id);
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
      entryBuy: r.entry_buy as number | null,
      entryCostBps: r.entry_cost_bps as number | null,
      settledTs: r.settled_ts as number | null,
      realizedNetBps: r.realized_net_bps as number | null,
      realizedUsd: r.realized_usd as number | null,
    };
  }

  openPaperEntry(
    e: Pick<
      PaperEntry,
      "openedTs" | "route" | "size" | "expectedNetBps" | "expectedUsd" | "entryBuy" | "entryCostBps"
    >,
  ): void {
    this.db
      .prepare(
        `INSERT INTO paper_entries (opened_ts, route, size, expected_net_bps, expected_usd, entry_buy, entry_cost_bps)
         VALUES (@openedTs, @route, @size, @expectedNetBps, @expectedUsd, @entryBuy, @entryCostBps)`,
      )
      .run(e as never);
  }

  pendingPaperEntries(): PaperEntry[] {
    return (
      this.db
        .prepare(`SELECT * FROM paper_entries WHERE settled_ts IS NULL`)
        .all() as Record<string, unknown>[]
    ).map((r) => this.rowToPaper(r));
  }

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
          `SELECT * FROM paper_entries WHERE settled_ts IS NOT NULL
           ORDER BY opened_ts DESC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.rowToPaper(r));
  }

  paperStats(): PaperStats {
    // Report only comparable fills. Legacy repricings and missing quotes
    // remain queryable, but neither is a measured gain or loss.
    return this.db.prepare(`
      WITH classified AS (
        SELECT *, CASE
          WHEN settled_ts IS NULL THEN 'pending'
          WHEN realized_net_bps IS NULL OR realized_net_bps = -9999 OR realized_usd IS NULL THEN 'unfilled'
          WHEN entry_buy IS NULL OR entry_cost_bps IS NULL THEN 'legacy'
          ELSE 'filled' END AS outcome
        FROM paper_entries
      )
      SELECT COUNT(*) FILTER (WHERE outcome = 'filled') AS settled,
             COUNT(*) FILTER (WHERE outcome = 'pending') AS pending,
             COUNT(*) FILTER (WHERE outcome = 'unfilled') AS unfilled,
             COUNT(*) FILTER (WHERE outcome = 'legacy') AS legacy,
             COALESCE(AVG(expected_net_bps) FILTER (WHERE outcome = 'filled'), 0) AS meanExpectedBps,
             COALESCE(AVG(realized_net_bps) FILTER (WHERE outcome = 'filled'), 0) AS meanRealizedBps,
             COALESCE(AVG(expected_net_bps - realized_net_bps) FILTER (WHERE outcome = 'filled'), 0) AS meanSlippageBps,
             COALESCE(AVG(realized_net_bps > 0) FILTER (WHERE outcome = 'filled'), 0) AS hitRate,
             TOTAL(realized_usd) FILTER (WHERE outcome = 'filled') AS realizedUsdTotal
      FROM classified
    `).get() as PaperStats;
  }
}
