import Database from 'better-sqlite3';
import type { Block } from './rpc.js';
import type { Route } from './search.js';

export interface Scan {
  chain: string;
  block: Block;
  size: number;
  routes: Route[];
  landed: Route | null;
}
interface Pending { id: number; chain: string; block: number; size: number; ts: number; route: Route; threshold: number }
const DAY = 86_400_000;

// Record all qualifying quotes, but follow only the single highest net
// across both chains. Observations are alternatives, not additive P&L.
export class Store {
  private db: Database.Database;
  private lastPrune = 0;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS board (
        chain TEXT, size INTEGER, ts INTEGER, block INTEGER, hash TEXT,
        two INTEGER, three INTEGER, best TEXT, triangle TEXT, PRIMARY KEY(chain,size));
      CREATE TABLE IF NOT EXISTS totals (
        hour INTEGER, chain TEXT, size INTEGER, scans INTEGER, two INTEGER, three INTEGER,
        hits INTEGER, flagged INTEGER, PRIMARY KEY(hour,chain,size));
      CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY, ts INTEGER, chain TEXT, size INTEGER, block INTEGER, hash TEXT,
        route TEXT, threshold REAL, status TEXT, checked INTEGER, laterHash TEXT, laterBlock INTEGER, laterRoute TEXT);
      CREATE INDEX IF NOT EXISTS signals_ts ON signals(ts);
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON signals(status) WHERE status='pending';
    `);
  }

  pending(): Pending | undefined {
    const row = this.db.prepare(`SELECT id,ts,chain,block,size,route,threshold FROM signals WHERE status='pending'`).get() as
      (Omit<Pending,'route'> & {route:string}) | undefined;
    if (row) return { ...row, route: JSON.parse(row.route) };
  }

  record(scans: Scan[], ts: number, minNet: number, maxDelay: number) {
    const db = this.db;
    db.transaction(() => {
      const pending = this.pending();
      if (pending) {
        const scan = scans.find(s => s.chain === pending.chain);
        const fresh = scan && scan.block.number > pending.block && ts - pending.ts <= maxDelay;
        const later = fresh ? scan!.landed : null;
        const status = !later ? 'unavailable' : later.gross > pending.size * 0.03 ? 'flagged' :
          later.net >= pending.threshold ? 'survived' : 'faded';
        db.prepare('UPDATE signals SET status=?, checked=?, laterBlock=?, laterHash=?, laterRoute=? WHERE id=?')
          .run(status, ts, scan?.block.number ?? null, scan?.block.hash ?? null, later && JSON.stringify(later), pending.id);
      }
      let winner: number | undefined;
      let high = -Infinity;
      const signal = db.prepare('INSERT INTO signals(ts,chain,size,block,hash,route,threshold,status) VALUES (?,?,?,?,?,?,?,?)');
      for (const { chain, block, size, routes } of scans) {
        const two = routes.filter(r => r.pools.length === 2).length;
        const three = routes.length - two;
        let hits = 0, flagged = 0;
        const valid = routes.filter(r => r.gross <= size * 0.03);
        for (const r of routes) {
          if (r.net < minNet) break;
          const suspect = r.gross > size * 0.03;
          const id = signal.run(ts, chain, size, block.number, block.hash, JSON.stringify(r), minNet, suspect ? 'flagged' : 'observed');
          if (suspect) { flagged++; continue; }
          hits++;
          if (r.net > high) { high = r.net; winner = Number(id.lastInsertRowid); }
        }
        const top = (n: number) => JSON.stringify(valid.find(r => r.pools.length === n) ?? null);
        db.prepare('INSERT OR REPLACE INTO board VALUES (?,?,?,?,?,?,?,?,?)')
          .run(chain, size, ts, block.number, block.hash, two, three, top(2), top(3));
        db.prepare(`INSERT INTO totals VALUES (?,?,?,1,?,?,?,?) ON CONFLICT(hour,chain,size) DO UPDATE SET
          scans=scans+1,two=two+excluded.two,three=three+excluded.three,hits=hits+excluded.hits,flagged=flagged+excluded.flagged`)
          .run(Math.floor(ts / 3600000), chain, size, two, three, hits, flagged);
      }
      if (winner) db.prepare("UPDATE signals SET status='pending' WHERE id=?").run(winner);
      if (ts - this.lastPrune >= 3600000) {
        db.prepare('DELETE FROM totals WHERE hour < ?').run(Math.floor((ts - 90 * DAY) / 3600000));
        db.prepare('DELETE FROM signals WHERE ts < ? OR id <= (SELECT max(id)-50000 FROM signals)').run(ts - 30 * DAY);
        this.lastPrune = ts;
      }
    })();
  }

  snapshot() {
    const board = this.db.prepare('SELECT * FROM board ORDER BY chain,size').all() as Array<{best:string;triangle:string}>;
    const signals = this.db.prepare('SELECT * FROM signals ORDER BY id DESC LIMIT 50').all() as Array<{status:string;route:string;laterRoute:string|null}>;
    return {
      board: board.map(r => ({ ...r, best: JSON.parse(r.best), triangle: JSON.parse(r.triangle) })),
      signals: signals.map(r => ({ ...r, route: JSON.parse(r.route), laterRoute: r.laterRoute && JSON.parse(r.laterRoute) })),
      totals: this.db.prepare(`SELECT chain,size,sum(scans) scans,sum(two) two,sum(three) three,sum(hits) hits,sum(flagged) flagged
        FROM totals WHERE hour>=? GROUP BY chain,size ORDER BY chain,size`).all(Math.floor(Date.now() / 3600000) - 167),
    };
  }
}

