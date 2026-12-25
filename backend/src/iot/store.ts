import type Database from "better-sqlite3";
import { CHANGE_STEP } from "./normalize.js";
import { stalenessLimit } from "./silent.js";
import type { SensorKind, SensorValueMode } from "./types.js";

/**
 * The recorder (docs/design/iot.md §5.3): raw rows on change and as a
 * 15-minute heartbeat, time-weighted hourly rows with carry-forward up to the
 * staleness limit, counters with a persisted baseline, and one transaction per
 * flush. Times are unix seconds. Everything takes `db` and the time from the
 * caller, so tests drive it without a source.
 */

const HOUR = 3600;
/** Minimum spacing of raw rows. */
const RAW_SPACING_S = 10;
/** A raw row is repeated when the value held this long and the sensor was seen meanwhile. */
const HEARTBEAT_S = 15 * 60;
/** The sensors row (latest, last seen, available) is written at most this often per sensor. */
const ROW_WRITE_S = 5 * 60;
/** Seen times kept per sensor for the interval median. */
const SEEN_KEEP = 2000;

export interface TrackConfig {
  sid: number;
  kind: SensorKind;
  valueMode: SensorValueMode;
  reportsUnchanged: boolean;
  expectedIntervalS: number | null;
  acceptedAt: number;
}

interface Track extends TrackConfig {
  /** The gauge accumulator's open segment: `value` holds from `since`, carried at most to `validUntil`. */
  cur?: { value: number; since: number; validUntil: number };
  /**
   * Time-weighted seconds are accounted up to here (a carry, a restart or a
   * purge). A new segment never starts before it: a value whose time lies
   * behind it (HA's clock behind the host, a value after the tick) would
   * otherwise count those seconds twice.
   */
  covered: number;
  lastWritten?: { value: number; ts: number };
  /** A change waiting for the 10 s spacing. */
  deferred: boolean;
  latest?: { value: number; ts: number };
  lastSeen: number | null;
  available: boolean | null;
  counterBase: number | null;
  seen: number[];
  /** When the sensors row was last written. */
  rowWrittenAt: number;
}

interface HourAcc {
  sid: number;
  hour: number;
  wsum: number;
  secs: number;
  min: number | null;
  max: number | null;
  last: number | null;
  n: number;
}

export interface TrackSnapshot {
  latest?: { value: number; ts: number };
  lastSeen: number | null;
  available: boolean | null;
  expectedIntervalS: number | null;
  counterBase: number | null;
  acceptedAt: number;
  reportsUnchanged: boolean;
  kind: SensorKind;
}

export interface FlushResult {
  ok: boolean;
  /** True when a batch was given up after 3 failed attempts. */
  dropped: boolean;
}

/**
 * The counter rule (§5.3): what fell between the base and a new counter
 * value, and the next base. A drop below half the base is a reset (meter
 * replaced, a daily total at midnight, a rollover): the new value fell since
 * then. A smaller drop is jitter (rounding, a meter going back slightly):
 * nothing fell and the base stays at the higher value. Shared by the hourly
 * rows and the irrigation runs (runs.ts).
 */
export function counterStep(base: number, value: number): { delta: number; base: number } {
  if (value >= base) return { delta: value - base, base: value };
  if (value < 0.5 * base) return { delta: value, base: value };
  return { delta: 0, base };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export class Recorder {
  private tracks = new Map<number, Track>();
  private raw = new Map<string, { sid: number; ts: number; value: number }>();
  private hourly = new Map<string, HourAcc>();
  private counterDirty = new Set<number>();
  private rowDirty = new Set<number>();
  private failures = 0;

  constructor(private readonly getDb: () => Database.Database) {}

  /** Buffered rows (raw + hourly), for the 1,000-row flush trigger. */
  get buffered(): number {
    return this.raw.size + this.hourly.size;
  }

  has(sid: number): boolean {
    return this.tracks.has(sid);
  }

  snapshot(sid: number): TrackSnapshot | undefined {
    const t = this.tracks.get(sid);
    if (!t) return undefined;
    return {
      latest: t.latest, lastSeen: t.lastSeen, available: t.available, expectedIntervalS: t.expectedIntervalS,
      counterBase: t.counterBase, acceptedAt: t.acceptedAt, reportsUnchanged: t.reportsUnchanged, kind: t.kind,
    };
  }

  /** The time of the last reading of a tracked sensor (the initial snapshot rule compares against it). */
  /**
   * The newest Home Assistant time this sensor was heard at: its last value
   * or a later message without one (an attribute-only update moves `lu`).
   * Restored from `last_seen` after a restart.
   */
  lastHeard(sid: number): number | null {
    const t = this.tracks.get(sid);
    if (!t) return null;
    const v = t.latest?.ts ?? null;
    if (t.lastSeen === null) return v;
    return v === null ? t.lastSeen : Math.max(v, t.lastSeen);
  }

  /**
   * Starts recording a sensor. `fresh`: just accepted, nothing before
   * `acceptedAt` is carried or written. Otherwise the state is restored from
   * the database: `cur` from the last value with `since = now` (downtime is a
   * gap), the counter base and the interval from the sensors row.
   */
  track(cfg: TrackConfig, now: number, fresh: boolean): void {
    const t: Track = { ...cfg, covered: fresh ? cfg.acceptedAt : now, deferred: false, lastSeen: null, available: null, counterBase: null, seen: [], rowWrittenAt: now };
    if (!fresh) {
      const db = this.getDb();
      const row = db
        .prepare("SELECT last_value, last_ts, last_seen, available, counter_base FROM sensors WHERE sid = ?")
        .get(cfg.sid) as { last_value: number | null; last_ts: number | null; last_seen: number | null; available: number | null; counter_base: number | null } | undefined;
      const lastRaw = db.prepare("SELECT ts, value FROM readings_raw WHERE sid = ? ORDER BY ts DESC LIMIT 1").get(cfg.sid) as
        | { ts: number; value: number }
        | undefined;
      if (lastRaw) t.lastWritten = { value: lastRaw.value, ts: lastRaw.ts };
      const fromRow = row?.last_value != null && row.last_ts != null ? { value: row.last_value, ts: row.last_ts } : undefined;
      t.latest = fromRow && (!lastRaw || fromRow.ts >= lastRaw.ts) ? fromRow : lastRaw ? { value: lastRaw.value, ts: lastRaw.ts } : undefined;
      t.lastSeen = row?.last_seen ?? t.latest?.ts ?? null;
      t.available = row?.available == null ? null : row.available === 1;
      t.counterBase = row?.counter_base ?? null;
      if (t.latest && t.valueMode === "gauge" && t.available !== false) {
        const confirmed = t.reportsUnchanged ? Math.max(t.lastSeen ?? t.latest.ts, t.latest.ts) : t.latest.ts;
        t.cur = { value: t.latest.value, since: now, validUntil: confirmed + stalenessLimit(t.reportsUnchanged, t.expectedIntervalS) };
      }
    }
    this.tracks.set(cfg.sid, t);
  }

  /** Stops recording (ignore): carries the open segment to `now`; buffered rows still flush. */
  untrack(sid: number, now: number): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    this.carry(t, now);
    this.rowDirty.add(sid);
    this.writeRows(now, [sid]);
    this.tracks.delete(sid);
  }

  /** A new value at `ts` (already clamped and normalized by the caller). */
  value(sid: number, ts: number, value: number): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    // Readings of one sensor never go back in time.
    if (t.latest && ts < t.latest.ts) ts = t.latest.ts;
    this.markSeen(t, ts);
    t.available = true;

    if (t.valueMode === "gauge") {
      if (t.cur) this.carry(t, ts);
      t.cur = { value, since: Math.max(ts, t.covered), validUntil: ts + stalenessLimit(t.reportsUnchanged, t.expectedIntervalS) };
      const acc = this.acc(sid, Math.floor(ts / HOUR));
      acc.min = acc.min === null ? value : Math.min(acc.min, value);
      acc.max = acc.max === null ? value : Math.max(acc.max, value);
      acc.last = value;
      acc.n++;
    } else if (t.valueMode === "counter") {
      if (t.counterBase === null) {
        // The first value after accept (or a purge) only sets the base.
        t.counterBase = value;
      } else {
        const step = counterStep(t.counterBase, value);
        t.counterBase = step.base;
        const delta = step.delta;
        const acc = this.acc(sid, Math.floor(ts / HOUR));
        acc.wsum += delta;
        acc.last = value;
        acc.n++;
      }
      this.counterDirty.add(sid);
    } else {
      const acc = this.acc(sid, Math.floor(ts / HOUR));
      acc.wsum += value;
      acc.last = value;
      acc.n++;
    }

    // Raw: on a change of at least the kind's step (10 s apart), or as a heartbeat.
    const lw = t.lastWritten;
    const changed = !lw || Math.abs(value - lw.value) >= CHANGE_STEP[t.kind] - 1e-9;
    if (changed) {
      // The same second as the last row replaces it (the last value of a second wins); 1–9 s later waits.
      if (!lw || ts === lw.ts || ts - lw.ts >= RAW_SPACING_S) this.writeRaw(t, ts, value);
      else t.deferred = true;
    } else {
      t.deferred = false;
      if (ts - lw.ts >= HEARTBEAT_S) this.writeRaw(t, ts, value);
    }
    t.latest = { value, ts };
    this.rowDirty.add(sid);
  }

  /**
   * A message without a new value. For sensors that report unchanged values
   * it confirms the current one (extends the staleness limit); for all it
   * moves `lastSeen` and may write the heartbeat.
   */
  seen(sid: number, ts: number): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    if (t.latest && ts < t.latest.ts) ts = t.latest.ts;
    this.markSeen(t, ts);
    if (t.reportsUnchanged && t.cur && t.available !== false) {
      t.cur.validUntil = Math.max(t.cur.validUntil, ts + stalenessLimit(true, t.expectedIntervalS));
    }
    if (t.latest && t.lastWritten && !t.deferred && ts - t.lastWritten.ts >= HEARTBEAT_S && t.available !== false) {
      this.writeRaw(t, ts, t.latest.value);
    }
    this.rowDirty.add(sid);
  }

  /** A gap (`unknown`, `unavailable`): the value is not carried past `ts`. */
  gap(sid: number, ts: number, unavailable: boolean): void {
    const t = this.tracks.get(sid);
    if (!t) return;
    if (t.latest && ts < t.latest.ts) ts = t.latest.ts;
    this.carry(t, ts);
    t.cur = undefined;
    this.markSeen(t, ts);
    if (unavailable) t.available = false;
    this.rowDirty.add(sid);
  }

  /** Carries every open segment to `now` (the hourly tick and stop). */
  carryAll(now: number): void {
    for (const t of this.tracks.values()) this.carry(t, now);
  }

  /**
   * Resets the in-memory state of purged sensors (§5.3): buffered rows go,
   * the counter base is cleared (the next value only sets it), the next value
   * is written to raw, and the accumulator restarts at `now`.
   */
  purge(sids: Iterable<number>, now: number): void {
    const set = new Set(sids);
    for (const [k, r] of this.raw) if (set.has(r.sid)) this.raw.delete(k);
    for (const [k, a] of this.hourly) if (set.has(a.sid)) this.hourly.delete(k);
    for (const sid of set) {
      this.counterDirty.delete(sid);
      const t = this.tracks.get(sid);
      if (!t) continue;
      t.counterBase = null;
      t.lastWritten = undefined;
      t.deferred = false;
      t.covered = Math.max(t.covered, now);
      if (t.cur) t.cur = { value: t.cur.value, since: Math.max(now, t.cur.since), validUntil: t.cur.validUntil };
    }
  }

  /**
   * The hourly maintenance: carry, and recompute the interval of sensors
   * accepted at least a day ago (median gap between seen times over 24 h).
   */
  hourlyTick(now: number): void {
    this.carryAll(now);
    for (const t of this.tracks.values()) {
      t.seen = t.seen.filter((s) => s > now - 24 * HOUR);
      if (now - t.acceptedAt < 24 * HOUR || t.seen.length < 3) continue;
      const gaps: number[] = [];
      for (let i = 1; i < t.seen.length; i++) if (t.seen[i] > t.seen[i - 1]) gaps.push(t.seen[i] - t.seen[i - 1]);
      if (gaps.length < 2) continue;
      const interval = Math.max(1, Math.round(median(gaps)));
      if (interval !== t.expectedIntervalS) {
        t.expectedIntervalS = interval;
        this.getDb().prepare("UPDATE sensors SET expected_interval_s = ? WHERE sid = ?").run(interval, t.sid);
      }
    }
  }

  /**
   * Writes the buffer in one transaction: raw rows (INSERT OR REPLACE),
   * hourly upserts (NULL-safe min/max), counter baselines, and sensors rows
   * due for an update (`force`: all of them, at stop). A failure keeps the
   * buffer for the next flush; the third failure in a row drops it.
   * `extra` writes more rows in the same transaction (the caller keeps them
   * until the result says written or dropped).
   */
  flush(now: number, force = false, extra?: { rows: number; write: (db: Database.Database) => void }): FlushResult {
    // Deferred changes whose spacing has passed; at stop (`force`) all of them, at their own time
    // (the last state before a shutdown must not be lost: a valve's close decides its run after a restart).
    for (const t of this.tracks.values()) {
      if (!t.deferred || !t.latest || !t.lastWritten) continue;
      if (now >= t.lastWritten.ts + RAW_SPACING_S) this.writeRaw(t, Math.max(t.latest.ts, t.lastWritten.ts + RAW_SPACING_S), t.latest.value);
      else if (force) this.writeRaw(t, Math.max(t.latest.ts, t.lastWritten.ts), t.latest.value);
    }
    const due = [...this.rowDirty].filter((sid) => {
      const t = this.tracks.get(sid);
      return t && (force || now - t.rowWrittenAt >= ROW_WRITE_S);
    });
    if (!this.raw.size && !this.hourly.size && !this.counterDirty.size && !due.length && !extra?.rows) return { ok: true, dropped: false };

    const db = this.getDb();
    try {
      const insRaw = db.prepare("INSERT OR REPLACE INTO readings_raw (sid, ts, value) VALUES (?, ?, ?)");
      const upHour = db.prepare(`
        INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sid, hour) DO UPDATE SET
          wsum = wsum + excluded.wsum,
          secs = secs + excluded.secs,
          min = min(coalesce(min, excluded.min), coalesce(excluded.min, min)),
          max = max(coalesce(max, excluded.max), coalesce(excluded.max, max)),
          last = coalesce(excluded.last, last),
          n = n + excluded.n`);
      const upBase = db.prepare("UPDATE sensors SET counter_base = ? WHERE sid = ?");
      db.transaction(() => {
        for (const r of this.raw.values()) insRaw.run(r.sid, r.ts, r.value);
        for (const a of this.hourly.values()) upHour.run(a.sid, a.hour, a.wsum, Math.round(a.secs), a.min, a.max, a.last, a.n);
        for (const sid of this.counterDirty) {
          const t = this.tracks.get(sid);
          if (t) upBase.run(t.counterBase, sid);
        }
        this.writeRows(now, due, db);
        // Irrigation runs (runs.ts) in the same transaction: a run's start and the valve row that opened it commit together.
        extra?.write(db);
      })();
    } catch (err) {
      this.failures++;
      console.error(`[gardener] sensor flush failed (attempt ${this.failures}): ${err instanceof Error ? err.message : String(err)}`);
      if (this.failures >= 3) {
        console.error(`[gardener] dropping ${this.buffered} buffered sensor rows after 3 failed flushes.`);
        this.clearBuffers(due);
        this.failures = 0;
        return { ok: false, dropped: true };
      }
      return { ok: false, dropped: false };
    }
    this.failures = 0;
    this.clearBuffers(due);
    return { ok: true, dropped: false };
  }

  private clearBuffers(rowsWritten: number[]) {
    this.raw.clear();
    this.hourly.clear();
    this.counterDirty.clear();
    for (const sid of rowsWritten) this.rowDirty.delete(sid);
  }

  /** Writes the sensors rows of `sids` (inside the flush transaction, or alone). */
  private writeRows(now: number, sids: number[], db = this.getDb()) {
    const st = db.prepare("UPDATE sensors SET last_value = ?, last_ts = ?, last_seen = ?, available = ? WHERE sid = ?");
    for (const sid of sids) {
      const t = this.tracks.get(sid);
      if (!t) continue;
      st.run(t.latest?.value ?? null, t.latest?.ts ?? null, t.lastSeen, t.available === null ? null : t.available ? 1 : 0, sid);
      t.rowWrittenAt = now;
    }
  }

  private markSeen(t: Track, ts: number) {
    t.lastSeen = t.lastSeen === null ? ts : Math.max(t.lastSeen, ts);
    t.seen.push(ts);
    if (t.seen.length > SEEN_KEEP) t.seen.splice(0, t.seen.length - SEEN_KEEP);
  }

  private writeRaw(t: Track, ts: number, value: number) {
    this.raw.set(`${t.sid}:${ts}`, { sid: t.sid, ts, value });
    t.lastWritten = { value, ts };
    t.deferred = false;
  }

  private acc(sid: number, hour: number): HourAcc {
    const key = `${sid}:${hour}`;
    let a = this.hourly.get(key);
    if (!a) {
      a = { sid, hour, wsum: 0, secs: 0, min: null, max: null, last: null, n: 0 };
      this.hourly.set(key, a);
    }
    return a;
  }

  /** Adds the segment [cur.since, min(to, validUntil)) of a gauge, split at hour boundaries. */
  private carry(t: Track, to: number) {
    const cur = t.cur;
    if (!cur) return;
    const end = Math.min(to, cur.validUntil);
    if (end <= cur.since) return;
    for (let from = cur.since; from < end; ) {
      const hour = Math.floor(from / HOUR);
      const stop = Math.min(end, (hour + 1) * HOUR);
      const secs = stop - from;
      const acc = this.acc(t.sid, hour);
      acc.wsum += cur.value * secs;
      acc.secs += secs;
      acc.min = acc.min === null ? cur.value : Math.min(acc.min, cur.value);
      acc.max = acc.max === null ? cur.value : Math.max(acc.max, cur.value);
      from = stop;
    }
    cur.since = end;
    t.covered = Math.max(t.covered, end);
  }
}

/**
 * Retention (§5.4): per sensor, raw rows older than `rawDays`, hourly rows
 * and irrigation runs older than `hourlyDays`, in chunks of 5,000 rows per
 * statement; ignored sensors lose all readings and runs 7 days after
 * "Ignore". Returns the rows deleted.
 */
export function applyRetention(db: Database.Database, now: number, rawDays: number, hourlyDays: number, chunk = 5000): number {
  const sensors = db.prepare("SELECT sid, status, ignored_at FROM sensors").all() as Array<{ sid: number; status: string; ignored_at: number | null }>;
  const delRaw = db.prepare("DELETE FROM readings_raw WHERE sid = ? AND ts IN (SELECT ts FROM readings_raw WHERE sid = ? AND ts < ? ORDER BY ts LIMIT ?)");
  const delHour = db.prepare("DELETE FROM readings_hourly WHERE sid = ? AND hour IN (SELECT hour FROM readings_hourly WHERE sid = ? AND hour < ? ORDER BY hour LIMIT ?)");
  const delRuns = db.prepare("DELETE FROM irrigation_runs WHERE sid = ? AND started IN (SELECT started FROM irrigation_runs WHERE sid = ? AND started < ? ORDER BY started LIMIT ?)");
  let total = 0;
  for (const s of sensors) {
    const gone = s.status === "ignored" && s.ignored_at !== null && now - s.ignored_at >= 7 * 86_400;
    const rawCut = gone ? Number.MAX_SAFE_INTEGER : now - rawDays * 86_400;
    const hourCut = gone ? Number.MAX_SAFE_INTEGER : Math.floor((now - hourlyDays * 86_400) / HOUR);
    for (;;) {
      const n = delRaw.run(s.sid, s.sid, rawCut, chunk).changes;
      total += n;
      if (n < chunk) break;
    }
    for (;;) {
      const n = delHour.run(s.sid, s.sid, hourCut, chunk).changes;
      total += n;
      if (n < chunk) break;
    }
    // Irrigation runs are a summary like the hourly rows: kept as long (an open run is never old enough).
    const runCut = gone ? Number.MAX_SAFE_INTEGER : now - hourlyDays * 86_400;
    for (;;) {
      const n = delRuns.run(s.sid, s.sid, runCut, chunk).changes;
      total += n;
      if (n < chunk) break;
    }
  }
  return total;
}
