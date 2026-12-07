import type { Cell } from "../types.js";
import { chainOf, isDexVenue } from "../types.js";

// Market-wide dislocation detector. Episodes are per route and fire on every
// route that clears +5 bps; in a crash that is dozens of routes flapping for
// half an hour. An event is the one thing that happened: it opens when ANY
// non-flagged cell clears `bps` net, every tick with such a cell extends it,
// and it closes `holdMs` after the last one. An event older than `maxMs` is
// force-closed and, if the tick still qualifies, a continuation is opened —
// marked `capture: false` so a broken pool (AERO's migration read +250 bps
// for hours) can't keep the raw capture running forever.
//
// Flagged (implausible) cells never open or extend an event, but while one
// is open they are counted, so the record says "and 37 cells were too big to
// believe, max +1312 bps gross".

export interface SpreadEvent {
  id: number;
  openedTs: number;
  closedTs: number | null;
  lastTs: number; // last tick with a qualifying (non-flagged) cell
  peakBps: number;
  peakRoute: string;
  peakSize: number;
  peakUsd: number; // netUsd of the peak cell
  nCells: number; // qualifying cells + flagged cells seen while open
  nFlagged: number;
  maxFlaggedGross: number | null;
  routes: string[]; // distinct qualifying routes
  chains: string[]; // distinct DEX chains on qualifying routes
  // in-memory only
  continues?: number | null; // id of the event this one was split from
  capture?: boolean; // whether ticks are captured for this event
}

export interface EventSink {
  insertEvent(ev: Omit<SpreadEvent, "id">): number;
  updateEvent(ev: SpreadEvent): void;
}

export interface EventHandlers {
  onOpen?: (ev: SpreadEvent) => void;
  onClose?: (ev: SpreadEvent) => void;
}

export interface EventOpts {
  bps: number;
  holdMs: number;
  maxMs: number;
}

export interface EventTickResult {
  // the event this tick's raw inputs belong to (null = don't capture)
  captureId: number | null;
  // true when the capturing event opened this tick (flush the pre-roll)
  opened: boolean;
}

interface Live {
  ev: SpreadEvent;
  routes: Set<string>;
  chains: Set<string>;
}

export class EventDetector {
  private cur: Live | null = null;

  constructor(
    private sink: EventSink | null,
    private opts: EventOpts,
    private handlers: EventHandlers = {},
    resume: SpreadEvent | null = null,
  ) {
    if (resume) this.cur = { ev: { capture: true, continues: null, ...resume }, routes: new Set(resume.routes), chains: new Set(resume.chains) };
  }

  get open(): SpreadEvent | null {
    return this.cur?.ev ?? null;
  }

  update(cells: Cell[], ts: number): EventTickResult {
    const { bps, holdMs, maxMs } = this.opts;
    let qualifying = false;
    for (const c of cells) if (!c.flag && c.netBps >= bps) { qualifying = true; break; }

    let continues: number | null = null;
    if (this.cur) {
      const ev = this.cur.ev;
      if (ts - ev.lastTs >= holdMs) {
        // hold expired — or a gap (restart, outage) longer than the hold, in
        // which case a qualifying tick now is a new event, not this one
        this.close(Math.min(ts, ev.lastTs + holdMs));
      } else if (ts - ev.openedTs >= maxMs) {
        this.close(ts);
        continues = ev.id;
      }
    }

    let opened = false;
    if (!this.cur && qualifying) {
      const ev: SpreadEvent = {
        id: 0,
        openedTs: ts,
        closedTs: null,
        lastTs: ts,
        peakBps: -Infinity,
        peakRoute: "",
        peakSize: 0,
        peakUsd: 0,
        nCells: 0,
        nFlagged: 0,
        maxFlaggedGross: null,
        routes: [],
        chains: [],
        continues,
        capture: continues === null,
      };
      this.cur = { ev, routes: new Set(), chains: new Set() };
      this.absorb(cells, ts);
      ev.id = this.sink ? this.sink.insertEvent(ev) : (continues ?? 0) + 1;
      opened = true;
      this.handlers.onOpen?.(ev);
    } else if (this.cur) {
      this.absorb(cells, ts);
      this.sink?.updateEvent(this.cur.ev);
    }

    const ev = this.cur?.ev;
    return { captureId: ev && ev.capture ? ev.id : null, opened: opened && !!ev?.capture };
  }

  private absorb(cells: Cell[], ts: number): void {
    const live = this.cur!;
    const ev = live.ev;
    let routesChanged = false;
    for (const c of cells) {
      if (c.flag) {
        ev.nCells++;
        ev.nFlagged++;
        if (ev.maxFlaggedGross === null || c.grossBps > ev.maxFlaggedGross) ev.maxFlaggedGross = c.grossBps;
        continue;
      }
      if (c.netBps < this.opts.bps) continue;
      ev.nCells++;
      ev.lastTs = ts;
      if (c.netBps > ev.peakBps) {
        ev.peakBps = c.netBps;
        ev.peakRoute = c.route;
        ev.peakSize = c.size;
        ev.peakUsd = c.netUsd;
      }
      if (!live.routes.has(c.route)) {
        live.routes.add(c.route);
        routesChanged = true;
        for (const v of [c.buy, c.sell]) if (isDexVenue(v)) live.chains.add(chainOf(v));
      }
    }
    if (routesChanged) {
      ev.routes = [...live.routes];
      ev.chains = [...live.chains];
    }
  }

  private close(closedTs: number): void {
    const ev = this.cur!.ev;
    ev.closedTs = closedTs;
    this.sink?.updateEvent(ev);
    this.cur = null;
    this.handlers.onClose?.(ev);
  }
}
