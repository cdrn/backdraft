import type { Episode } from "./derive/episodes.js";
import type { SpreadEvent } from "./derive/events.js";

const fmtSize = (s: number) => (s >= 1e6 ? `$${s / 1e6}M` : `$${s / 1e3}k`);
const fmtBps = (b: number) => `${b >= 0 ? "+" : ""}${b.toFixed(0)}`;
const fmtDur = (ms: number) => {
  const sec = Math.round(ms / 1000);
  return sec >= 120 ? `${(sec / 60).toFixed(1)} min` : `${sec}s`;
};

// Same bot/chat as the other seismographs (TG_BOT_TOKEN / TG_CHAT_ID).
export class SpreadAlert {
  private botToken = process.env.TG_BOT_TOKEN || "";
  private chatId = process.env.TG_CHAT_ID || "";
  // True while a market-wide event is open: per-episode alerts flood during a
  // crash (dozens of routes flapping), the event open/close replaces them.
  suppressed = false;
  // episodes whose open was swallowed; their close is swallowed too
  private quiet = new Set<number>();

  get enabled(): boolean {
    return this.botToken !== "" && this.chatId !== "";
  }

  private async send(text: string) {
    if (!this.enabled) return;
    try {
      await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: this.chatId,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      });
    } catch (err) {
      console.error("[spread:telegram] failed:", err);
    }
  }

  async alertOpen(ep: Episode) {
    if (this.suppressed) {
      this.quiet.add(ep.id);
      return;
    }
    await this.send(
      [
        `⚡ <b>Spread OPEN — ${ep.route}</b>`,
        ``,
        `<b>Net:</b> +${ep.peakBps.toFixed(1)} bps`,
        `<b>Best size:</b> $${ep.peakSize.toLocaleString()}`,
        `<b>Est:</b> $${ep.peakUsd.toFixed(2)}/clip`,
      ].join("\n"),
    );
  }

  async alertClose(ep: Episode, ts: number) {
    if (this.quiet.delete(ep.id) || this.suppressed) return;
    const sec = Math.round((ts - ep.openedTs) / 1000);
    await this.send(
      [
        `· <b>Spread closed — ${ep.route}</b>`,
        ``,
        `<b>Lasted:</b> ${sec >= 120 ? `${(sec / 60).toFixed(1)} min` : `${sec}s`}`,
        `<b>Peak:</b> +${ep.peakBps.toFixed(1)} bps · $${ep.peakUsd.toFixed(2)}/clip @ $${ep.peakSize.toLocaleString()}`,
      ].join("\n"),
    );
  }

  async alertEventOpen(ev: SpreadEvent, eventBps: number) {
    const cont = ev.continues ? ` (continues #${ev.continues} past the max duration; not captured)` : "";
    await this.send(
      [
        `🚨 <b>EVENT #${ev.id}</b>  ${ev.peakRoute} ${fmtBps(ev.peakBps)} bps @ ${fmtSize(ev.peakSize)} ($${ev.peakUsd.toFixed(0)}/clip)`,
        `${ev.routes.length} route${ev.routes.length === 1 ? "" : "s"} ≥${eventBps} bps · chains: ${ev.chains.join(", ") || "none (cex only)"}` +
          (ev.nFlagged ? ` · ${ev.nFlagged} flagged (max gross ${fmtBps(ev.maxFlaggedGross ?? 0)})` : ""),
        `Per-route episode alerts muted until it closes.${cont}`,
      ].join("\n"),
    );
  }

  async alertEventClose(ev: SpreadEvent) {
    await this.send(
      [
        `· <b>EVENT #${ev.id} closed</b> — lasted ${fmtDur(ev.lastTs - ev.openedTs)} (+${fmtDur((ev.closedTs ?? ev.lastTs) - ev.lastTs)} hold)`,
        `<b>Peak:</b> ${ev.peakRoute} ${fmtBps(ev.peakBps)} bps @ ${fmtSize(ev.peakSize)} ($${ev.peakUsd.toFixed(0)}/clip)`,
        `<b>Routes:</b> ${ev.routes.length} · <b>cells:</b> ${ev.nCells} · <b>flagged:</b> ${ev.nFlagged}` +
          (ev.nFlagged ? ` (max gross ${fmtBps(ev.maxFlaggedGross ?? 0)} bps)` : ""),
        `Ticks: /api/events/${ev.id}/ticks`,
      ].join("\n"),
    );
  }
}
