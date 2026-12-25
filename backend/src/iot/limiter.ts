import { IOT_LIMITS } from "../limits.js";

/**
 * The ingest limits (docs/design/iot.md §11.3): one token bucket per bucket
 * name (`perSecond` refill, `burst` capacity), so one source cannot starve
 * another: Home Assistant, MQTT states and MQTT discovery each have their
 * own. Messages above a bucket are dropped and counted per source; one
 * warning per minute is logged.
 */
export interface IngestLimiter {
  /**
   * True when the message may pass. `source` labels the drop count; `bucket`
   * (default: the source) names the token bucket it takes from; `cost`
   * (default 1) is how many tokens the message takes (MQTT discovery: its bytes).
   */
  take(source?: string, bucket?: string, cost?: number): boolean;
  /** Messages dropped in the last hour, of one source or of all. */
  dropped(source?: string): number;
}

export interface BucketSize {
  perSecond: number;
  burst: number;
}

export function createIngestLimiter({
  now,
  perSecond = IOT_LIMITS.ingestPerSecond,
  burst = IOT_LIMITS.ingestBurst,
  buckets = {},
  warn = (msg: string) => console.warn(msg),
}: {
  now: () => Date;
  /** The size of every bucket not named in `buckets`. */
  perSecond?: number;
  burst?: number;
  buckets?: Record<string, BucketSize>;
  warn?: (msg: string) => void;
}): IngestLimiter {
  const state = new Map<string, { tokens: number; last: number; size: BucketSize }>();
  let lastWarn = -Infinity;
  /** Drop counts per source and minute (keyed `source minuteStart`), for the last hour. */
  const drops = new Map<string, { minute: number; source: string; n: number }>();

  const prune = (t: number) => {
    for (const [k, d] of drops) if (d.minute <= t - 3_600_000) drops.delete(k);
  };

  return {
    take(source = "", bucket = source, cost = 1) {
      const t = now().getTime();
      let b = state.get(bucket);
      if (!b) {
        const size = Object.hasOwn(buckets, bucket) ? buckets[bucket] : { perSecond, burst };
        b = { tokens: size.burst, last: t, size };
        state.set(bucket, b);
      }
      b.tokens = Math.min(b.size.burst, b.tokens + (Math.max(0, t - b.last) / 1000) * b.size.perSecond);
      b.last = t;
      if (b.tokens >= cost) {
        b.tokens -= cost;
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
        warn(`[gardener] sensor ingest over its limit (${bucket || "all"}, ${b.size.perSecond}/s): dropping messages.`);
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
