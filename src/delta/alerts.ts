import type { Episode } from "./derive/episodes.js";

import { Telegram } from "../telegram.js";

export class DeltaAlert extends Telegram {
  async alertOpen(ep: Episode) {
    await this.send(
      [
        `<b>Delta paper episode OPEN — ${ep.route}</b>`,
        ``,
        `<b>Net:</b> +${ep.peakBps.toFixed(2)} bps`,
        `<b>Best size:</b> $${ep.peakSize.toLocaleString()}`,
        `<b>Est:</b> $${ep.peakUsd.toFixed(2)}/trip`,
      ].join("\n"),
    );
  }

  async alertClose(ep: Episode, ts: number) {
    const durMin = (ts - ep.openedTs) / 60_000;
    await this.send(
      [
        `<b>Delta paper episode closed — ${ep.route}</b>`,
        ``,
        `<b>Duration:</b> ${durMin >= 60 ? `${(durMin / 60).toFixed(1)} h` : `${Math.max(1, Math.round(durMin))} min`}`,
        `<b>Peak:</b> +${ep.peakBps.toFixed(2)} bps · $${ep.peakUsd.toFixed(2)}/trip @ $${ep.peakSize.toLocaleString()}`,
      ].join("\n"),
    );
  }
}
