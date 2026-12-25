import { IOT_LIMITS } from "../limits.js";

/**
 * The one global ingest limit across all sources (docs/design/iot.md §11.3):
 * a token bucket of `perSecond` refill and `burst` capacity. Messages above
 * it are dropped and counted; one warning per minute is logged.
 */
export interface IngestLimiter {
  /** True when the message may pass. */
  take(): boolean;
  /** Messages dropped in the last hour. */
  dropped(): number;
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
  /** Drop counts per minute, keyed by the minute's start, for the last hour. */
  const drops = new Map<number, number>();

  const prune = (t: number) => {
    for (const minute of drops.keys()) if (minute <= t - 3_600_000) drops.delete(minute);
  };

  return {
    take() {
      const t = now().getTime();
      tokens = Math.min(burst, tokens + ((t - last) / 1000) * perSecond);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return true;
      }
      const minute = Math.floor(t / 60_000) * 60_000;
      drops.set(minute, (drops.get(minute) ?? 0) + 1);
      prune(t);
      if (t - lastWarn >= 60_000) {
        lastWarn = t;
        warn(`[gardener] sensor ingest over ${perSecond} messages/s: dropping messages.`);
      }
      return false;
    },
    dropped() {
      prune(now().getTime());
      let n = 0;
      for (const c of drops.values()) n += c;
      return n;
    },
  };
}
