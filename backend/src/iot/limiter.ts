import { IOT_LIMITS } from "../limits.js";

/**
 * The one global ingest limit across all sources (docs/design/iot.md §11.3):
 * a token bucket of `perSecond` refill and `burst` capacity. Messages above
 * it are dropped and counted; one warning per minute is logged.
 */
export interface IngestLimiter {
  /** True when the message may pass; `source` only labels the drop count (the bucket is shared). */
  take(source?: string): boolean;
  /** Messages dropped in the last hour, of one source or of all. */
  dropped(source?: string): number;
}

export function createIngestLimiter({
  now,
  perSecond = IOT_LIMITS.ingestPerSecond,
  burst = IOT_LIMITS.ingestBurst,
  warn = (msg: string) => console.warn(msg),
}: {
  now: () => Date;
  perSecond?: number;
  burst?: number;
  warn?: (msg: string) => void;
}): IngestLimiter {
  let tokens = burst;
  let last = now().getTime();
  let lastWarn = -Infinity;
  /** Drop counts per source and minute (keyed `source minuteStart`), for the last hour. */
  const drops = new Map<string, { minute: number; source: string; n: number }>();

  const prune = (t: number) => {
    for (const [k, d] of drops) if (d.minute <= t - 3_600_000) drops.delete(k);
  };

  return {
    take(source = "") {
      const t = now().getTime();
      tokens = Math.min(burst, tokens + ((t - last) / 1000) * perSecond);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return true;
      }
      const minute = Math.floor(t / 60_000) * 60_000;
      const key = `${source} ${minute}`;
      const d = drops.get(key);
      if (d) d.n++;
      else drops.set(key, { minute, source, n: 1 });
      prune(t);
      if (t - lastWarn >= 60_000) {
        lastWarn = t;
        warn(`[gardener] sensor ingest over ${perSecond} messages/s: dropping messages.`);
      }
      return false;
    },
    dropped(source?: string) {
      prune(now().getTime());
      let n = 0;
      for (const d of drops.values()) if (source === undefined || d.source === source) n += d.n;
      return n;
    },
  };
}
