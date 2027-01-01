import { statfsSync, statSync } from 'node:fs';
import { Telegram } from './telegram.js';

type Space = { blocks: number; bfree: number; bavail: number; bsize: number };

// Use unprivileged available space (like df), not free blocks reserved for root.
export class DiskGuard {
  private level = 0;
  private pending = '';
  private sending = false;
  private retryAt = 0;

  constructor(private readonly notify: (text: string) => Promise<boolean>) {}

  check(space: Space, now: number): boolean {
    const used = space.blocks - space.bfree;
    const percent = 100 * used / (used + space.bavail);
    const prev = this.level;
    // A pause needs real headroom to resume. Re-arm warnings two points
    // below their thresholds so a WAL checkpoint cannot flap notifications.
    if (percent >= 95 || (prev === 95 && percent >= 90)) this.level = 95;
    else if (percent >= 90 || (prev === 90 && percent >= 88)) this.level = 90;
    else if (percent >= 85 || (prev >= 85 && percent >= 83)) this.level = 85;
    else this.level = 0;
    if (prev !== this.level) {
      const action = this.level === 95 ? 'Collection paused. Free space to resume below 90%.'
        : prev === 95 ? 'Collection resumed.'
        : this.level > prev ? `${this.level}% warning. Collection pauses at 95%.` : 'Disk pressure eased.';
      this.pending = `Backdraft disk: ${percent.toFixed(1)}% used, ${(space.bavail * space.bsize / 2 ** 30).toFixed(2)} GiB available. ${action}`;
      console.warn('[storage]', this.pending);
      this.retryAt = 0;
    }
    if (this.pending && !this.sending && now >= this.retryAt) {
      const message = this.pending;
      this.sending = true;
      this.retryAt = now + 60_000;
      void this.notify(message).then(ok => {
        if (ok && this.pending === message) this.pending = '';
      }).finally(() => { this.sending = false; });
    }
    return this.level !== 95;
  }
}

// One monitor per filesystem, even when all four stores share a volume.
const monitors = new Map<number, () => boolean>();

export function guardStorage(path: string, prune?: (now: number) => number): () => boolean {
  const device = statSync(path).dev;
  let allowed = monitors.get(device);
  if (!allowed) {
    const telegram = new Telegram();
    const guard = new DiskGuard(text => telegram.send(text));
    allowed = () => {
      try {
        return guard.check(statfsSync(path), Date.now());
      } catch (error) {
        console.error('[storage] cannot measure disk, skipping writes', error);
        return false;
      }
    };
    monitors.set(device, allowed);
    setInterval(allowed, 30_000).unref();
  }
  if (prune) {
    const maintain = () => {
      let delay = 60_000;
      try {
        // Yield between transactions during catch-up, and stop maintenance
        // as well as ingestion at 95%: DELETE also needs WAL headroom.
        if (allowed() && prune(Date.now()) > 0) delay = 1000;
      } catch (error) {
        console.error('[storage] retention failed for', path, error);
      }
      setTimeout(maintain, delay).unref();
    };
    setTimeout(maintain, 5000).unref();
  }
  return allowed;
}
