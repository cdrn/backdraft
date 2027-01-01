import type Database from "better-sqlite3";

export const HOUR_MS = 3_600_000;
const RAW_HOURS = 30 * 24;

// Names come only from the stores' schema definitions. Compute each metric
// over its non-null samples: a thin book isn't a zero-cost fill.
export function hourlyRetention(
  db: Database.Database,
  raw: string,
  summary: string,
  keys: Record<string, "TEXT" | "REAL">,
  metrics: string[],
): (now: number) => number {
  const group = Object.keys(keys).join(", ");
  db.exec(`CREATE TABLE IF NOT EXISTS ${summary} (
    hour INTEGER NOT NULL,
    ${Object.entries(keys).map(([key, type]) => `${key} ${type} NOT NULL`).join(", ")},
    archived INTEGER NOT NULL, n INTEGER NOT NULL,
    ${metrics.map(m => `n_${m} INTEGER NOT NULL, min_${m} REAL, max_${m} REAL, avg_${m} REAL`).join(", ")},
    PRIMARY KEY (hour, ${group})
  ) WITHOUT ROWID`);

  const oldest = db.prepare(`SELECT ts FROM ${raw} ORDER BY ts LIMIT 1`).pluck();
  const latest = db.prepare(`SELECT MAX(hour) FROM ${summary}`).pluck();
  const clear = db.prepare(`DELETE FROM ${summary} WHERE hour = ? AND archived = 0`);
  const remove = db.prepare(`DELETE FROM ${raw} WHERE ts < ?`);
  // Recompute provisional summaries at expiry. Late rows for an already
  // archived hour must instead merge with those no longer present in raw.
  const rollup = db.prepare(`
    INSERT INTO ${summary}
    SELECT @hour, ${group}, @archived, COUNT(*),
      ${metrics.map(m => `COUNT(${m}), MIN(${m}), MAX(${m}), AVG(${m})`).join(", ")}
    FROM ${raw} WHERE ts >= @start AND ts < @end GROUP BY ${group}
    ON CONFLICT DO UPDATE SET n = n + excluded.n,
      ${metrics.map(m => `
        n_${m} = n_${m} + excluded.n_${m},
        min_${m} = CASE WHEN min_${m} IS NULL OR excluded.min_${m} < min_${m} THEN excluded.min_${m} ELSE min_${m} END,
        max_${m} = CASE WHEN max_${m} IS NULL OR excluded.max_${m} > max_${m} THEN excluded.max_${m} ELSE max_${m} END,
        avg_${m} = (COALESCE(avg_${m}, 0) * n_${m} + COALESCE(excluded.avg_${m}, 0) * excluded.n_${m})
                   / (n_${m} + excluded.n_${m})`).join(", ")}
  `);

  // Called within the store's transaction. Seek by ts and drain exactly one
  // expired UTC hour; the collector can yield between chunks on a large DB.
  return (now) => {
    const first = oldest.get() as number | undefined;
    if (first === undefined) return 0;
    const current = Math.floor(now / HOUR_MS);
    const hour = Math.floor(first / HOUR_MS);
    if (hour < current - RAW_HOURS) {
      const end = (hour + 1) * HOUR_MS;
      clear.run(hour);
      rollup.run({ hour, start: hour * HOUR_MS, end, archived: 1 });
      return remove.run(end).changes;
    }
    // Also publish the last completed hour during normal operation. This is
    // optional work, never a reason to rescan the entire retained window.
    const recent = current - 1;
    if (hour <= recent && ((latest.get() as number | null) ?? -Infinity) < recent) {
      rollup.run({ hour: recent, start: recent * HOUR_MS, end: current * HOUR_MS, archived: 0 });
    }
    return 0;
  };
}
