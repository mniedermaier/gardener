import type Database from "better-sqlite3";
import { IOT_LIMITS } from "../limits.js";
import { counterStep } from "./store.js";
import type { RunOutcome } from "./types.js";

/**
 * Irrigation runs (docs/design/iot.md §8): a state machine fed by the
 * accepted `valve` sensors, with a `water_volume` and a `water_flow` sensor
 * of the same device or assignment target as optional companions. Nothing
 * here touches a device: runs are derived from the states the sources
 * report. Times are unix seconds.
 *
 *  - A run starts only at an **observed** valve 0 → 1 (a live change). The
 *    first value after accept, a value after a gap, a retained MQTT state and
 *    Home Assistant's initial snapshot set the valve's state without starting
 *    one: their moment is unknown.
 *  - It ends at 1 → 0 (Home Assistant: at its own time `lu`, so a close the
 *    backend learns late is not stretched), or with `offline` when the valve
 *    becomes unavailable or unknown, or turns silent (§10.2).
 *  - A valve that opens again within MERGE_S of a run's end continues that
 *    run (a chattering relay makes one run, not hundreds); RUNS_PER_DAY
 *    bounds what a flapping valve can write.
 *  - Liters: the volume counter's deltas over the run (the §5.3 counter rule,
 *    plus the first meter report within SETTLE_S after the end, which carries
 *    the last minute of a periodic meter), else the flow integrated over its
 *    step function, else none.
 *  - `no_flow`: a flow companion known throughout the first NO_FLOW_WINDOW_S
 *    stayed below NO_FLOW_BELOW. `too_long`: open for TOO_LONG_S (a run
 *    restored after a restart only once the valve was heard again). The first
 *    problem of a run stays its outcome.
 *
 * The detector is pure: the service gives it the companions and their
 * current values through RunContext and writes its rows in the flush
 * transaction (`pending` / `written`).
 */

/** The first minutes of an open valve in which a flow companion must show water. */
export const NO_FLOW_WINDOW_S = 180;
/** Below this a flow companion counts as no flow (l/min). */
export const NO_FLOW_BELOW = 0.1;
/** Open this long, a run is `too_long`. */
export const TOO_LONG_S = 4 * 3600;
/** A valve that opens again this soon after a run ended continues the run. */
export const MERGE_S = 60;
/** After the end, the first volume report this soon still counts for the run. */
export const SETTLE_S = 120;
const DAY = 86_400;

export interface Companions {
  flow?: number;
  volume?: number;
}

export interface RunContext {
  /** The flow and volume sensors that measure the water of this valve (same device, else same assignment target). */
  companions(valveSid: number): Companions;
  /**
   * A companion's value at `now`: flow its latest l/min, a volume meter its
   * counter (the §5.3 base). `known` is false when it cannot be trusted now
   * (unavailable, or a periodic publisher past its staleness limit).
   */
  current(sid: number, now: number): { value: number; known: boolean } | null;
  warn?(msg: string): void;
}

export interface RunRow {
  sid: number;
  started: number;
  ended: number | null;
  liters: number | null;
  outcome: RunOutcome;
}

interface Run {
  sid: number;
  started: number;
  ended: number | null;
  outcome: RunOutcome;
  companions: Companions;
  /** Volume: the counter value of the last report (the base of the next delta); null until one is known. */
  volBase: number | null;
  volLiters: number | null;
  /** Closed and waiting for the first volume report after the end. */
  settling: boolean;
  /** Ended by the valve closing (not offline, silent or ignored): only such a run can continue. */
  closedByValve: boolean;
  /** Flow: the value that holds from `ts`; null while unknown. */
  flowLast: { value: number; ts: number } | null;
  flowLiters: number | null;
  /** The flow was known at the start or reported within the no-flow window. */
  flowSeen: boolean;
  /** Highest flow in the no-flow window. */
  flowMax: number;
  judged: boolean;
  /** False for a run restored after a restart until the valve is heard again. */
  confirmed: boolean;
  /** A restored run: when the valve was last heard before the restart (its end if it turns out to be over). */
  heard: number | null;
  /** A run still unconfirmed at this time (RESTORE_CONFIRM_S after its source (re)connected) ends offline. */
  confirmBy: number | null;
  /** The last companion report while the run was open: water still flowed then (a lower bound for an unknown end). */
  lastReport: number | null;
  /**
   * Another valve's run on the same companion overlapped this one (open, or
   * waiting for its settle report): the meter's or flow's water cannot be
   * split, so this run has no liters and no no-flow verdict.
   */
  shared: boolean;
  /** Liters as last written. */
  written: number | null | undefined;
}

interface Valve {
  /** The valve's last known state; null when unknown (not heard since accept, after a gap). */
  known: 0 | 1 | null;
  /** The open run, or the last one within its merge and settle windows. */
  run: Run | null;
  /** Start times of the last 24 hours (the per-day cap). */
  starts: number[];
  capWarned: boolean;
}

/**
 * A restored run whose valve is not heard within this time after its source
 * connected ends `offline` at the valve's last message before the restart: an
 * MQTT device that never replays its state would otherwise hold a run (and a
 * dry bed's water task) open forever.
 */
export const RESTORE_CONFIRM_S = 600;

const round1 = (x: number) => Math.round(x * 10) / 10;

export class RunDetector {
  private valves = new Map<number, Valve>();
  private dirty = new Map<string, { row: RunRow; version: number }>();
  private version = 0;

  constructor(private readonly ctx: RunContext) {}

  has(sid: number): boolean {
    return this.valves.has(sid);
  }

  /**
   * Starts following a valve: `known` is its last state (null when unknown),
   * `open` a run left open by the previous process (restored, judged
   * `too_long` only once the valve is heard again), `starts` the run starts of
   * the last 24 hours.
   */
  track(sid: number, now: number, state: { known?: 0 | 1 | null; open?: RunRow | null; starts?: number[]; heard?: number | null } = {}): void {
    const v: Valve = { known: state.known ?? null, run: null, starts: [...(state.starts ?? [])], capWarned: false };
    this.valves.set(sid, v);
    const open = state.open;
    if (!open) return;
    // Downtime is not integrated: a known flow holds from now.
    const run = this.newRun(sid, open.started, now, now);
    run.outcome = open.outcome;
    run.confirmed = false;
    run.heard = state.heard ?? null;
    // The no-flow window cannot be judged across a restart.
    run.judged = true;
    if (run.companions.volume !== undefined && open.liters !== null) run.volLiters = open.liters;
    else if (run.companions.flow !== undefined && open.liters !== null) run.flowLiters = open.liters;
    run.written = open.liters;
    v.run = run;
  }

  /**
   * After every valve is tracked at start: restored runs that are open on the
   * same companion share it (a restored run cannot see the valves tracked
   * after it, so this pass runs once all are there).
   */
  shareRestored(): void {
    for (const v of this.valves.values()) if (v.run && v.run.ended === null) this.markShared(v.run);
  }

  /** Stops following a valve (ignored): an open run ends now as `offline`. */
  untrack(sid: number, now: number): void {
    const v = this.valves.get(sid);
    if (v?.run && v.run.ended === null) this.end(v.run, now, "offline", now);
    this.valves.delete(sid);
  }

  /**
   * A valve state at `ts` (the reading's clamped time). `canStart`: a live
   * change, which may start a run. `endTs`: the source's own time of the
   * change (Home Assistant `lu`), used for the end of a run.
   */
  valve(sid: number, ts: number, value: 0 | 1, opts: { canStart: boolean; endTs?: number }, now: number): void {
    const v = this.valves.get(sid);
    if (!v) return;
    const prev = v.known;
    v.known = value;
    const run = v.run;
    if (run && run.ended === null) run.confirmed = true;
    if (value === 1) {
      if (prev !== 0 || !opts.canStart || (run && run.ended === null)) return;
      if (run && run.ended !== null && run.closedByValve && ts - run.ended <= MERGE_S) {
        this.reopen(run, ts);
        return;
      }
      this.start(v, sid, ts, now);
    } else if (run && run.ended === null) {
      const end = Math.min(Math.max(opts.endTs ?? ts, run.started), now + 60);
      this.end(run, end, "ok", now);
    }
  }

  /** The valve's state became unknown (`unavailable`, `unknown`, removed): an open run ends as `offline`. */
  gap(sid: number, ts: number, now: number): void {
    const v = this.valves.get(sid);
    if (!v) return;
    v.known = null;
    if (v.run && v.run.ended === null) this.end(v.run, Math.max(ts, v.run.started), "offline", now);
  }

  /**
   * A retained MQTT valve state (replayed on subscribe, its moment unknown): an
   * observation that never starts a run. `1` confirms an open run; `0` says
   * the valve closed while Gardener did not listen, so an open run ends
   * `offline` at the valve's last live message (`heardAt`), and the next live
   * `1` starts a new run.
   */
  retained(sid: number, value: 0 | 1, heardAt: number | null, now: number): void {
    const v = this.valves.get(sid);
    if (!v) return;
    v.known = value;
    const run = v.run;
    if (!run || run.ended !== null) return;
    if (value === 1) {
      run.confirmed = true;
      return;
    }
    this.end(run, this.unknownEnd(run, heardAt ?? run.heard ?? now, now), "offline", now);
  }

  /**
   * The end of a run whose close was not witnessed: the valve's last message,
   * or a later companion report during the run (water still flowed then);
   * never before the start, never after now. It may equal the start: the API
   * then marks the end unknown.
   */
  private unknownEnd(run: Run, heard: number, now: number): number {
    return Math.min(Math.max(heard, run.lastReport ?? -Infinity, run.started), now);
  }

  /**
   * A source (re)connected: every open run of its valves, restored or live,
   * must be confirmed by a message of the valve (live or retained, a snapshot,
   * an attribute update) within RESTORE_CONFIRM_S, else it ends `offline`
   * (the valve may have closed while the connection was down). `heard`: the
   * valve's last message so far.
   */
  sourceConnected(valves: Iterable<{ sid: number; heard: number | null }>, now: number): void {
    for (const { sid, heard } of valves) {
      const run = this.valves.get(sid)?.run;
      if (!run || run.ended !== null) continue;
      run.confirmed = false;
      run.heard = Math.max(heard ?? run.heard ?? run.started, run.heard ?? -Infinity);
      run.confirmBy = now + RESTORE_CONFIRM_S;
    }
  }

  /** The valve was heard (a snapshot, a message without a change): a restored run is confirmed. */
  confirm(sid: number): void {
    const run = this.valves.get(sid)?.run;
    if (run && run.ended === null) run.confirmed = true;
  }

  /** A value of a sensor that may be a companion of a run (flow in l/min, volume as its counter). */
  companionValue(sid: number, ts: number, value: number): void {
    for (const v of this.valves.values()) {
      const run = v.run;
      if (!run) continue;
      if ((run.companions.volume === sid || run.companions.flow === sid) && run.ended === null) run.lastReport = Math.max(run.lastReport ?? ts, ts);
      if (run.companions.volume === sid) {
        const counts = run.ended === null || run.settling;
        if (run.volBase === null) {
          run.volBase = value;
          if (counts) run.volLiters ??= 0;
        } else {
          const step = counterStep(run.volBase, value);
          run.volBase = step.base;
          if (counts) run.volLiters = (run.volLiters ?? 0) + step.delta;
        }
        if (run.ended !== null) run.settling = false;
        if (counts) this.touch(run);
      }
      if (run.companions.flow === sid) {
        if (run.ended === null) {
          this.addFlow(run, ts);
          run.flowLiters ??= 0;
          if (ts < run.started + NO_FLOW_WINDOW_S) {
            run.flowSeen = true;
            run.flowMax = Math.max(run.flowMax, value);
          }
        }
        run.flowLast = { value, ts: Math.max(ts, run.started) };
      }
    }
  }

  /** A companion became unknown: its flow is not carried past `ts`. */
  companionGap(sid: number, ts: number): void {
    for (const v of this.valves.values()) {
      const run = v.run;
      if (!run || run.companions.flow !== sid) continue;
      if (run.ended === null) this.addFlow(run, ts);
      run.flowLast = null;
    }
  }

  /**
   * The minute tick: judges the no-flow window, marks runs open for
   * TOO_LONG_S, ends the runs of silent valves as `offline`, lets closed runs
   * leave their merge and settle windows, and refreshes the liters so far.
   */
  tick(now: number, silent: (sid: number) => boolean): void {
    for (const [sid, v] of this.valves) {
      const run = v.run;
      if (!run) continue;
      if (run.ended !== null) {
        if (now - run.ended > Math.max(MERGE_S, SETTLE_S)) v.run = null;
        continue;
      }
      if (!run.confirmed && run.confirmBy !== null && now >= run.confirmBy) {
        // Not heard since the restart: its state is unknown, as after a gap.
        v.known = null;
        this.end(run, this.unknownEnd(run, run.heard ?? run.started, now), "offline", now);
        continue;
      }
      if (!run.judged && now >= run.started + NO_FLOW_WINDOW_S) this.judge(run, now);
      if (run.outcome === "running" && run.confirmed && now - run.started >= TOO_LONG_S) {
        run.outcome = "too_long";
        this.touch(run);
      }
      if (silent(sid)) {
        this.end(run, now, "offline", now);
        continue;
      }
      if (this.liters(run, now) !== run.written) this.touch(run, now);
    }
  }

  /** Purge (§5.3, §7.2): open and recent runs of these valves are dropped; companions among them start a new base. */
  forget(sids: Iterable<number>): void {
    const set = new Set(sids);
    for (const [sid, v] of this.valves) {
      if (set.has(sid)) v.run = null;
      else if (v.run && v.run.companions.volume !== undefined && set.has(v.run.companions.volume)) v.run.volBase = null;
    }
    for (const [key, d] of this.dirty) if (set.has(d.row.sid)) this.dirty.delete(key);
  }

  /** Rows to write in the next flush. `refresh`: also the liters so far of open runs (the final flush at stop). */
  pending(now: number, refresh = false): RunRow[] {
    if (refresh) for (const v of this.valves.values()) if (v.run && v.run.ended === null && this.liters(v.run, now) !== v.run.written) this.touch(v.run, now);
    return [...this.dirty.values()].map((d) => d.row);
  }

  /** The flush wrote these rows: they leave the buffer unless they changed meanwhile. */
  written(rows: readonly RunRow[]): void {
    for (const row of rows) {
      const key = `${row.sid}:${row.started}`;
      if (this.dirty.get(key)?.row === row) this.dirty.delete(key);
    }
  }

  /** Every run the detector holds (open, recently closed, unwritten), as of `now`: the API lays them over the stored rows. */
  live(now: number): RunRow[] {
    const out = new Map<string, RunRow>();
    for (const d of this.dirty.values()) out.set(`${d.row.sid}:${d.row.started}`, d.row);
    for (const v of this.valves.values()) if (v.run) out.set(`${v.run.sid}:${v.run.started}`, this.row(v.run, now));
    return [...out.values()];
  }

  // ---- internals -------------------------------------------------------------

  private newRun(sid: number, started: number, now: number, flowFrom = started): Run {
    const companions = this.ctx.companions(sid);
    const run: Run = {
      sid, started, ended: null, outcome: "running", companions,
      volBase: null, volLiters: null, settling: false, closedByValve: false,
      flowLast: null, flowLiters: null, flowSeen: false, flowMax: -Infinity, judged: false, confirmed: true, heard: null, confirmBy: null, lastReport: null, shared: false, written: undefined,
    };
    if (companions.volume !== undefined) {
      const c = this.ctx.current(companions.volume, now);
      if (c?.known) run.volBase = c.value;
    }
    if (companions.flow !== undefined) {
      const c = this.ctx.current(companions.flow, now);
      if (c?.known) run.flowLast = { value: c.value, ts: flowFrom };
    }
    return run;
  }

  private start(v: Valve, sid: number, ts: number, now: number) {
    v.starts = v.starts.filter((s) => s > now - DAY);
    if (v.starts.length >= IOT_LIMITS.runsPerDay) {
      if (!v.capWarned) {
        v.capWarned = true;
        this.ctx.warn?.(`[gardener] valve ${sid} started ${IOT_LIMITS.runsPerDay} irrigation runs within 24 hours; further runs are not recorded until the count drops.`);
      }
      return;
    }
    v.capWarned = false;
    v.starts.push(ts);
    const run = this.newRun(sid, ts, ts);
    if (run.volBase !== null) run.volLiters = 0;
    if (run.flowLast) {
      run.flowLiters = 0;
      run.flowSeen = true;
      run.flowMax = run.flowLast.value;
    }
    v.run = run;
    this.markShared(run);
    this.touch(run);
  }

  /** Marks `run` and every other valve's active run (open or settling) on one of its companions as sharing it. */
  private markShared(run: Run) {
    const mine = [run.companions.volume, run.companions.flow].filter((x): x is number => x !== undefined);
    if (!mine.length) return;
    for (const v of this.valves.values()) {
      const other = v.run;
      if (!other || other === run || other.sid === run.sid || !(other.ended === null || other.settling)) continue;
      if (![other.companions.volume, other.companions.flow].some((c) => c !== undefined && mine.includes(c))) continue;
      run.shared = true;
      if (!other.shared) {
        other.shared = true;
        this.touch(other);
      }
    }
  }

  private reopen(run: Run, ts: number) {
    run.ended = null;
    run.settling = false;
    run.closedByValve = false;
    if (run.outcome === "ok") run.outcome = "running";
    // The closed minute is not integrated: water flows again from `ts`.
    if (run.flowLast) run.flowLast = { value: run.flowLast.value, ts };
    this.markShared(run);
    this.touch(run);
  }

  private end(run: Run, end: number, outcome: "ok" | "offline", now: number) {
    this.addFlow(run, end);
    if (!run.judged && end - run.started >= NO_FLOW_WINDOW_S) this.judge(run, end);
    run.judged = true;
    if (run.outcome === "running") run.outcome = outcome === "ok" && end - run.started >= TOO_LONG_S ? "too_long" : outcome;
    run.ended = end;
    run.closedByValve = outcome === "ok";
    run.settling = run.companions.volume !== undefined && outcome === "ok";
    this.touch(run, now);
  }

  /** The no-flow rule at the end of the window (or at an earlier end of a run that lasted it). */
  private judge(run: Run, at: number) {
    run.judged = true;
    const flow = run.companions.flow;
    if (run.shared || flow === undefined || !run.flowSeen || !run.flowLast) return;
    if (!this.ctx.current(flow, at)?.known) return;
    if (run.flowMax < NO_FLOW_BELOW && run.outcome === "running") {
      run.outcome = "no_flow";
      this.touch(run);
    }
  }

  /** Integrates the flow that held since its last report up to `to` (never past the end). */
  private addFlow(run: Run, to: number) {
    const last = run.flowLast;
    if (!last) return;
    const from = Math.max(last.ts, run.started);
    const until = Math.min(to, run.ended ?? to);
    if (until > from) {
      run.flowLiters = (run.flowLiters ?? 0) + (last.value * (until - from)) / 60;
      run.flowLast = { value: last.value, ts: until };
    }
  }

  /** Liters as of `now`: the volume counter's deltas, else the flow so far (the open segment included), else null. */
  private liters(run: Run, now: number): number | null {
    if (run.shared) return null;
    // An end that is unknown (offline at its start) with no companion report since: no water is known, not 0 l.
    if (run.outcome === "offline" && run.ended === run.started && run.lastReport === null && !run.written) return null;
    if (run.volLiters !== null) return round1(run.volLiters);
    if (run.flowLiters === null && !run.flowLast) return null;
    let l = run.flowLiters ?? 0;
    const last = run.flowLast;
    if (last && run.ended === null && now > last.ts) l += (last.value * (now - Math.max(last.ts, run.started))) / 60;
    return round1(l);
  }

  private row(run: Run, now: number): RunRow {
    return { sid: run.sid, started: run.started, ended: run.ended, liters: this.liters(run, now), outcome: run.outcome };
  }

  private touch(run: Run, now = run.ended ?? run.flowLast?.ts ?? run.started) {
    const row = this.row(run, now);
    run.written = row.liters;
    this.dirty.set(`${run.sid}:${run.started}`, { row, version: ++this.version });
  }
}

// ---- storage -------------------------------------------------------------------

/** Writes runs (inside the flush transaction): inserted at the start, updated afterwards. */
export function writeRuns(db: Database.Database, rows: readonly RunRow[]): void {
  if (!rows.length) return;
  const st = db.prepare(`INSERT INTO irrigation_runs (sid, started, ended, liters, outcome) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(sid, started) DO UPDATE SET ended = excluded.ended, liters = excluded.liters, outcome = excluded.outcome`);
  for (const r of rows) st.run(r.sid, r.started, r.ended, r.liters, r.outcome);
}

/**
 * The run state of a valve after a restart (§8): its last state from the
 * last raw valve row, the run left open (restored only when that row says
 * open, as the spec rule), and the starts of the last 24 hours. Open rows
 * that cannot continue are closed here and written at once: at the first
 * closed valve row after their start, or, when none was recorded, at the
 * time the valve was last heard, as `offline`.
 */
export function restoreValve(db: Database.Database, sid: number, now: number): { known: 0 | 1 | null; open: RunRow | null; starts: number[]; heard: number | null } {
  const lastRaw = db.prepare("SELECT ts, value FROM readings_raw WHERE sid = ? ORDER BY ts DESC LIMIT 1").get(sid) as { ts: number; value: number } | undefined;
  const sensor = db.prepare("SELECT available, last_seen FROM sensors WHERE sid = ?").get(sid) as { available: number | null; last_seen: number | null } | undefined;
  const available = sensor?.available !== 0;
  const known: 0 | 1 | null = available && lastRaw ? (lastRaw.value >= 1 ? 1 : 0) : null;
  const opens = db.prepare("SELECT sid, started, ended, liters, outcome FROM irrigation_runs WHERE sid = ? AND ended IS NULL ORDER BY started").all(sid) as RunRow[];
  const firstClosed = db.prepare("SELECT ts FROM readings_raw WHERE sid = ? AND ts >= ? AND value = 0 ORDER BY ts LIMIT 1");
  let open: RunRow | null = null;
  const closed: RunRow[] = [];
  opens.forEach((r, i) => {
    const next = opens[i + 1]?.started ?? Infinity;
    if (i === opens.length - 1 && known === 1 && lastRaw && lastRaw.ts >= r.started) {
      open = r;
      return;
    }
    const zero = firstClosed.get(sid, r.started) as { ts: number } | undefined;
    if (zero && zero.ts <= next) {
      const outcome: RunOutcome = r.outcome === "running" ? (zero.ts - r.started >= TOO_LONG_S ? "too_long" : "ok") : r.outcome;
      closed.push({ ...r, ended: zero.ts, outcome });
    } else {
      closed.push({ ...r, ended: Math.max(r.started, Math.min(sensor?.last_seen ?? r.started, next)), outcome: r.outcome === "running" ? "offline" : r.outcome });
    }
  });
  writeRuns(db, closed);
  const starts = (db.prepare("SELECT started FROM irrigation_runs WHERE sid = ? AND started > ?").all(sid, now - DAY) as Array<{ started: number }>).map((r) => r.started);
  return { known, open, starts, heard: sensor?.last_seen ?? null };
}

export interface StoredRun extends RunRow {
  sensorId: string;
}

/** Runs overlapping [from, to), newest first, at most `limit`; `gardenId`: valves assigned to that garden now. */
export function queryRuns(db: Database.Database, from: number, to: number, limit: number, gardenId?: string): StoredRun[] {
  const garden = gardenId !== undefined;
  return db.prepare(`SELECT r.sid, s.id AS sensorId, r.started, r.ended, r.liters, r.outcome
    FROM irrigation_runs r JOIN sensors s ON s.sid = r.sid
    ${garden ? "JOIN sensor_assignments a ON a.sid = r.sid AND a.garden_id = ?" : ""}
    WHERE r.started < ? AND (r.ended IS NULL OR r.ended >= ?)
    ORDER BY r.started DESC, s.id LIMIT ?`).all(...(garden ? [gardenId, to, from, limit] : [to, from, limit])) as StoredRun[];
}
