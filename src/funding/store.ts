import Database from "better-sqlite3";
import { HOUR_MS, hourlyRetention } from "../hourly.js";
import type { Strategy } from "./derive/dispersion.js";
import type { BookImpact } from "./derive/impact.js";
import type { PaperPosition, PaperStats } from "./derive/paper.js";
import type { FundingSnapshot } from "./types.js";

// Raw funding snapshots are the source of truth — everything (annualized %,
// dispersion board, future carry ledger) is recomputable from these, so a
// model/interval change is a re-derive, never a re-collect.
export class Store {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private opportunity: Database.Statement;
  readonly prune: (now: number) => number;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS funding_snapshots (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        venue TEXT NOT NULL,
        symbol TEXT NOT NULL,
        funding_rate REAL NOT NULL,
        interval_hours REAL NOT NULL,
        annualized_pct REAL NOT NULL,
        mark_px REAL
      );
      CREATE INDEX IF NOT EXISTS idx_funding_ts ON funding_snapshots(ts);
      CREATE INDEX IF NOT EXISTS idx_funding_sym_ts ON funding_snapshots(symbol, ts);
      CREATE TABLE IF NOT EXISTS paper_positions (
        id INTEGER PRIMARY KEY,
        symbol TEXT NOT NULL,
        short_venue TEXT NOT NULL,
        long_venue TEXT NOT NULL,
        opened_ts INTEGER NOT NULL,
        notional REAL NOT NULL,
        entry_short_ann REAL NOT NULL,
        entry_long_ann REAL NOT NULL,
        entry_short_px REAL NOT NULL,
        entry_long_px REAL NOT NULL,
        carry_pnl REAL NOT NULL,
        last_accrual_ts INTEGER NOT NULL,
        last_short_ann REAL NOT NULL,
        last_long_ann REAL NOT NULL,
        fee_paid REAL NOT NULL,
        closed_ts INTEGER,
        exit_short_px REAL,
        exit_long_px REAL,
        basis_pnl REAL,
        total_fee REAL,
        total_pnl REAL,
        realized_ann_pct REAL
      );
      CREATE INDEX IF NOT EXISTS idx_paper_open ON paper_positions(closed_ts);
      CREATE TABLE IF NOT EXISTS book_impacts (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        venue TEXT NOT NULL,
        symbol TEXT NOT NULL,
        mid_px REAL,
        spread_bps REAL,
        buy_1k REAL, buy_10k REAL, buy_100k REAL,
        sell_1k REAL, sell_10k REAL, sell_100k REAL
      );
      CREATE INDEX IF NOT EXISTS idx_impact_ts ON book_impacts(ts);
      CREATE INDEX IF NOT EXISTS idx_impact_vs_ts ON book_impacts(venue, symbol, ts);
      CREATE TABLE IF NOT EXISTS opportunity_hour (
        hour INTEGER NOT NULL, symbol TEXT NOT NULL,
        short_venue TEXT NOT NULL, long_venue TEXT NOT NULL, notional REAL NOT NULL,
        peak_ts INTEGER NOT NULL, short_ann REAL NOT NULL, long_ann REAL NOT NULL,
        gross_ann REAL NOT NULL, fee_ann REAL NOT NULL, net_ann REAL NOT NULL,
        hold_days REAL NOT NULL, min_hold_profitable INTEGER NOT NULL,
        PRIMARY KEY (hour, symbol, short_venue, long_venue, notional)
      ) WITHOUT ROWID;
    `);
    const expireFunding = hourlyRetention(this.db, "funding_snapshots", "funding_hour", {
      venue: "TEXT", symbol: "TEXT", interval_hours: "REAL",
    }, ["funding_rate", "annualized_pct", "mark_px"]);
    const expireImpact = hourlyRetention(this.db, "book_impacts", "impact_hour", {
      venue: "TEXT", symbol: "TEXT",
    }, ["mid_px", "spread_bps", "buy_1k", "buy_10k", "buy_100k", "sell_1k", "sell_10k", "sell_100k"]);
    this.prune = this.db.transaction((now: number) => expireFunding(now) + expireImpact(now)).immediate;
    this.opportunity = this.db.prepare(`
      INSERT INTO opportunity_hour VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET
        peak_ts = excluded.peak_ts, short_ann = excluded.short_ann, long_ann = excluded.long_ann,
        gross_ann = excluded.gross_ann, fee_ann = excluded.fee_ann, net_ann = excluded.net_ann,
        hold_days = excluded.hold_days, min_hold_profitable = excluded.min_hold_profitable
      WHERE excluded.net_ann > net_ann
    `);
    this.insertStmt = this.db.prepare(`
      INSERT INTO funding_snapshots
        (ts, venue, symbol, funding_rate, interval_hours, annualized_pct, mark_px)
      VALUES
        (@ts, @venue, @symbol, @fundingRate, @intervalHours, @annualizedPct, @markPx)
    `);
  }

  insert(snaps: FundingSnapshot[]): void {
    const tx = this.db.transaction((rows: FundingSnapshot[]) => {
      for (const row of rows) this.insertStmt.run(row);
    });
    tx(snaps);
  }

  // Most recent snapshot per (venue, symbol) — feeds the live board.
  latest(): FundingSnapshot[] {
    return this.db
      .prepare(
        `SELECT f.ts, f.venue, f.symbol, f.funding_rate AS fundingRate,
                f.interval_hours AS intervalHours, f.annualized_pct AS annualizedPct,
                f.mark_px AS markPx
         FROM funding_snapshots f
         JOIN (
           SELECT venue, symbol, MAX(ts) AS max_ts
           FROM funding_snapshots GROUP BY venue, symbol
         ) m ON f.venue = m.venue AND f.symbol = m.symbol AND f.ts = m.max_ts`,
      )
      .all() as FundingSnapshot[];
  }

  series(minutes: number): FundingSnapshot[] {
    return this.db
      .prepare(
        `SELECT ts, venue, symbol, funding_rate AS fundingRate,
                interval_hours AS intervalHours, annualized_pct AS annualizedPct,
                mark_px AS markPx
         FROM funding_snapshots WHERE ts >= ? ORDER BY ts ASC`,
      )
      .all(Date.now() - minutes * 60_000) as FundingSnapshot[];
  }

  recordOpportunity(
    ts: number, symbol: string, trade: Strategy, notional: number, holdDays: number, minHoldProfitable: boolean,
  ): void {
    this.opportunity.run(
      Math.floor(ts / HOUR_MS), symbol, trade.shortVenue, trade.longVenue, notional, ts,
      trade.shortAnnPct, trade.longAnnPct, trade.grossAnnPct, trade.feeAnnPct, trade.netAnnPct,
      holdDays, Number(minHoldProfitable),
    );
  }

  // ---- paper ledger ----

  private rowToPosition(r: Record<string, unknown>): PaperPosition {
    return {
      id: r.id as number,
      symbol: r.symbol as string,
      shortVenue: r.short_venue as string,
      longVenue: r.long_venue as string,
      openedTs: r.opened_ts as number,
      notional: r.notional as number,
      entryShortAnn: r.entry_short_ann as number,
      entryLongAnn: r.entry_long_ann as number,
      entryShortPx: r.entry_short_px as number,
      entryLongPx: r.entry_long_px as number,
      carryPnl: r.carry_pnl as number,
      lastAccrualTs: r.last_accrual_ts as number,
      lastShortAnn: r.last_short_ann as number,
      lastLongAnn: r.last_long_ann as number,
      feePaid: r.fee_paid as number,
      closedTs: r.closed_ts as number | null,
      exitShortPx: r.exit_short_px as number | null,
      exitLongPx: r.exit_long_px as number | null,
      basisPnl: r.basis_pnl as number | null,
      totalFee: r.total_fee as number | null,
      totalPnl: r.total_pnl as number | null,
      realizedAnnPct: r.realized_ann_pct as number | null,
    };
  }

  openPaperPosition(
    p: Omit<
      PaperPosition,
      | "id"
      | "closedTs"
      | "exitShortPx"
      | "exitLongPx"
      | "basisPnl"
      | "totalFee"
      | "totalPnl"
      | "realizedAnnPct"
    >,
  ): void {
    this.db
      .prepare(
        `INSERT INTO paper_positions
          (symbol, short_venue, long_venue, opened_ts, notional,
           entry_short_ann, entry_long_ann, entry_short_px, entry_long_px,
           carry_pnl, last_accrual_ts, last_short_ann, last_long_ann, fee_paid)
         VALUES
          (@symbol, @shortVenue, @longVenue, @openedTs, @notional,
           @entryShortAnn, @entryLongAnn, @entryShortPx, @entryLongPx,
           @carryPnl, @lastAccrualTs, @lastShortAnn, @lastLongAnn, @feePaid)`,
      )
      .run(p as never);
  }

  openPaperPositions(): PaperPosition[] {
    return (
      this.db
        .prepare(`SELECT * FROM paper_positions WHERE closed_ts IS NULL`)
        .all() as Record<string, unknown>[]
    ).map((r) => this.rowToPosition(r));
  }

  accruePaperPosition(
    id: number,
    carryPnl: number,
    lastAccrualTs: number,
    lastShortAnn: number,
    lastLongAnn: number,
  ): void {
    this.db
      .prepare(
        `UPDATE paper_positions
         SET carry_pnl = ?, last_accrual_ts = ?, last_short_ann = ?, last_long_ann = ?
         WHERE id = ?`,
      )
      .run(carryPnl, lastAccrualTs, lastShortAnn, lastLongAnn, id);
  }

  closePaperPosition(
    id: number,
    c: {
      closedTs: number;
      exitShortPx: number;
      exitLongPx: number;
      basisPnl: number;
      totalFee: number;
      totalPnl: number;
      realizedAnnPct: number;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE paper_positions
         SET closed_ts = ?, exit_short_px = ?, exit_long_px = ?,
             basis_pnl = ?, total_fee = ?, total_pnl = ?, realized_ann_pct = ?
         WHERE id = ?`,
      )
      .run(
        c.closedTs,
        c.exitShortPx,
        c.exitLongPx,
        c.basisPnl,
        c.totalFee,
        c.totalPnl,
        c.realizedAnnPct,
        id,
      );
  }

  recentClosedPaperPositions(limit: number): PaperPosition[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM paper_positions WHERE closed_ts IS NOT NULL
           ORDER BY closed_ts DESC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.rowToPosition(r));
  }

  paperStats(): PaperStats {
    const open = this.openPaperPositions();
    const closed = (
      this.db
        .prepare(`SELECT * FROM paper_positions WHERE closed_ts IS NOT NULL`)
        .all() as Record<string, unknown>[]
    ).map((r) => this.rowToPosition(r));

    // open unrealized: carry so far minus the full round trip you'd pay to
    // realize it. Basis is excluded — it's unpriced without current marks.
    const openUnrealizedUsd = open.reduce(
      (s, p) => s + (p.carryPnl - 2 * p.feePaid),
      0,
    );

    const n = closed.length;
    const mean = (a: number[]) =>
      a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
    return {
      open: open.length,
      closed: n,
      openUnrealizedUsd,
      closedCarryUsd: closed.reduce((s, p) => s + p.carryPnl, 0),
      closedBasisUsd: closed.reduce((s, p) => s + (p.basisPnl ?? 0), 0),
      closedFeesUsd: closed.reduce((s, p) => s + (p.totalFee ?? 0), 0),
      closedNetUsd: closed.reduce((s, p) => s + (p.totalPnl ?? 0), 0),
      meanRealizedAnnPct: mean(closed.map((p) => p.realizedAnnPct ?? 0)),
      meanHoldDays: mean(
        closed.map((p) => ((p.closedTs ?? 0) - p.openedTs) / 86_400_000),
      ),
      winRate: n ? closed.filter((p) => (p.totalPnl ?? 0) > 0).length / n : 0,
    };
  }

  // ---- book impacts (depth / slippage) ----

  insertImpacts(imps: BookImpact[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO book_impacts
        (ts, venue, symbol, mid_px, spread_bps, buy_1k, buy_10k, buy_100k, sell_1k, sell_10k, sell_100k)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const tx = this.db.transaction((rows: BookImpact[]) => {
      for (const i of rows)
        stmt.run(
          i.ts, i.venue, i.symbol, i.midPx, i.spreadBps,
          i.buyBps[0], i.buyBps[1], i.buyBps[2],
          i.sellBps[0], i.sellBps[1], i.sellBps[2],
        );
    });
    tx(imps);
  }

  latestImpacts(): BookImpact[] {
    const rows = this.db
      .prepare(
        `SELECT b.* FROM book_impacts b
         JOIN (SELECT venue, symbol, MAX(ts) AS max_ts FROM book_impacts GROUP BY venue, symbol) m
           ON b.venue = m.venue AND b.symbol = m.symbol AND b.ts = m.max_ts`,
      )
      .all() as Record<string, number>[];
    return rows.map((r) => ({
      ts: r.ts,
      venue: r.venue as unknown as string,
      symbol: r.symbol as unknown as string,
      midPx: r.mid_px ?? null,
      spreadBps: r.spread_bps ?? null,
      buyBps: [r.buy_1k ?? null, r.buy_10k ?? null, r.buy_100k ?? null],
      sellBps: [r.sell_1k ?? null, r.sell_10k ?? null, r.sell_100k ?? null],
    }));
  }
}
