import type { Resolution, SensorDto, SeriesDto } from "@/types/sensor";

/**
 * Reading series shaped for the detail chart (docs/design/iot.md §9.3 PR 6),
 * pure: the API's points (§7.1) become runs of points with their end time,
 * gaps between them, and the time axis in the garden's local time.
 *
 * - **raw** is a step function: a value holds until the next row, but never
 *   longer than the sensor's staleness limit (§5.3), never past now and, for
 *   the last value, never past `staleAfter`. A row farther away than the limit
 *   starts a new run: the time between is a gap.
 * - **hour/day gauges** carry mean, min and max; a missing bucket is a gap, a
 *   bucket covered for less than half its length is `thin`. Day buckets run
 *   from local midnight to local midnight in `tz`, so DST days have 23 or 25
 *   hours.
 * - **counters and amounts** (rain, water meters) are sums per bucket, drawn
 *   as bars. A bucket without a row is empty, not a gap: a rain gauge reports
 *   only when it rains.
 *
 * Times are ms. Nothing before `startMs` (the assignment: the place shows the
 * sensor's series from then on, §6.2) is shown.
 */

export const CHART_RANGES = ["24h", "7d", "30d", "1y"] as const;
export type ChartRange = (typeof CHART_RANGES)[number];

const MIN = 60_000;
const H = 3_600_000;
const DAY = 86_400_000;

/** A bucket covered for less than this share of its time is drawn lighter (dashed). */
export const THIN_COVERAGE = 0.5;

/**
 * The garden's time zone. The app has no zone setting per garden: the device's
 * IANA zone is the garden's (as for the sun layer's times), "UTC" where the
 * runtime reports none.
 */
export function gardenTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// ---- local time in a zone -------------------------------------------------------

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
function zoneFormat(tz: string): Intl.DateTimeFormat {
  let f = zoneFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    zoneFormats.set(tz, f);
  }
  return f;
}

/** The wall-clock parts of instant `ms` in `tz`. */
export function zoneParts(ms: number, tz: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const p: Record<string, number> = {};
  for (const part of zoneFormat(tz).formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour === 24 ? 0 : p.hour, minute: p.minute };
}

/** The offset of `tz` at instant `ms` (local − UTC, ms). */
function offsetMs(ms: number, tz: string): number {
  const p = zoneParts(ms, tz);
  const s = new Date(ms).getUTCSeconds();
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, s) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of local midnight starting day (y, m, d) in `tz` (m 1-based; d may overflow). */
export function zoneMidnight(y: number, m: number, d: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - offsetMs(wall, tz);
  // Twice: the offset at the guess can differ from the one at the wall time (a DST change that day).
  guess = wall - offsetMs(guess, tz);
  return guess;
}

/** Local midnight of the day `ms` falls in, `days` days later (negative: earlier). */
export function localMidnight(ms: number, tz: string, days = 0): number {
  const p = zoneParts(ms, tz);
  return zoneMidnight(p.year, p.month, p.day + days, tz);
}

/**
 * The counter rule of the server (backend/src/iot/store.ts counterStep, §5.3):
 * a drop below half the base is a reset (the new value fell since then), a
 * smaller drop is jitter (nothing fell, the base stays).
 */
export function counterStep(base: number, value: number): { delta: number; base: number } {
  if (value >= base) return { delta: value - base, base: value };
  if (value < 0.5 * base) return { delta: value, base: value };
  return { delta: 0, base };
}

// ---- the window of a range ------------------------------------------------------------

export interface ChartWindow {
  fromMs: number;
  toMs: number;
}

/**
 * The time a range covers, ending now: 24 h exactly (raw), 7 and 30 days of
 * whole hours (the current hour included, as the bed's trend), a year of
 * whole local days (today included).
 */
export function chartWindow(range: ChartRange, nowMs: number, tz: string): ChartWindow {
  const hour = Math.floor(nowMs / H) * H;
  switch (range) {
    case "24h":
      return { fromMs: nowMs - DAY, toMs: nowMs };
    case "7d":
      return { fromMs: hour - (7 * 24 - 1) * H, toMs: nowMs };
    case "30d":
      return { fromMs: hour - (30 * 24 - 1) * H, toMs: nowMs };
    case "1y":
      return { fromMs: localMidnight(nowMs, tz, -364), toMs: nowMs };
  }
}

// ---- shaping ------------------------------------------------------------------------------

export interface ChartPoint {
  /** Start of the value or bucket. */
  t: number;
  /** Where it ends: the next value (raw, within the limit) or the bucket's end. */
  end: number;
  /** Raw value, bucket mean (gauges) or bucket sum (counters, amounts). */
  v: number;
  /** Bucket extremes (hour/day gauges). */
  min?: number;
  max?: number;
  /** Covered for less than THIN_COVERAGE of the bucket. */
  thin?: boolean;
}

export interface ChartGap {
  from: number;
  to: number;
}

export interface ChartSeries {
  /** step: raw values; line: hourly/daily means with a min–max band; bar: sums per bucket. */
  mark: "step" | "line" | "bar";
  resolution: Resolution;
  /** Contiguous runs of points; a gap lies between two runs (bars: one run). */
  segments: ChartPoint[][];
  /** Times without data inside the window (never for bars). */
  gaps: ChartGap[];
  /** Every point in time order. */
  points: ChartPoint[];
  /** The lowest and highest value drawn (band included); null without points. */
  extent: [number, number] | null;
}

export interface ShapeOptions {
  fromMs: number;
  toMs: number;
  nowMs: number;
  tz: string;
  /** The sensor's staleness limit in seconds (raw: how long a value holds, §5.3). */
  limitS: number;
  /** The latest value's `staleAfter`: the last raw value is not drawn past it. */
  staleAfterMs?: number;
  /** The assignment's start: nothing before it. */
  startMs?: number;
}

/** A raw gap shorter than this is no gap (a held row, a rounding of the 10 s spacing). */
const RAW_GAP_MIN_MS = MIN;
/** Between day buckets: less than this is no gap (a zone whose day the server approximates). */
const DAY_SLACK_MS = 3 * H;

/** The staleness limit of §5.3 in seconds, as the server computes it (backend/src/iot/silent.ts). */
export function stalenessLimitS(sensor: Pick<SensorDto, "reportsUnchanged" | "expectedIntervalS">): number {
  if (!sensor.reportsUnchanged) return 86_400;
  return sensor.expectedIntervalS ? Math.max(3 * sensor.expectedIntervalS, 3600) : 3600;
}

const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);

/** Shapes one series of GET /api/sensors/readings for the chart. */
export function shapeSeries(dto: SeriesDto | undefined, o: ShapeOptions): ChartSeries {
  const resolution = dto?.resolution ?? "raw";
  const start = Math.max(o.fromMs, o.startMs ?? -Infinity);
  const until = Math.min(o.toMs, o.nowMs);
  const empty: ChartSeries = { mark: dto && dto.valueMode !== "gauge" ? "bar" : resolution === "raw" ? "step" : "line", resolution, segments: [], gaps: [], points: [], extent: null };
  if (!dto || start >= until) return { ...empty, gaps: dto?.valueMode === "gauge" && start < until ? [{ from: start, to: until }] : [] };

  const rows = dto.points
    .map((p) => ({ t: Date.parse(String(p[0])), v: num(p[1]), min: num(p[2]), max: num(p[3]), cov: num(p[4]) }))
    .filter((r): r is { t: number; v: number; min: number | undefined; max: number | undefined; cov: number | undefined } => Number.isFinite(r.t) && r.v !== undefined)
    .sort((a, b) => a.t - b.t);

  const points: ChartPoint[] = [];
  if (resolution === "raw" && dto.valueMode !== "gauge") {
    // Raw rows of a sum are not bars as they are: a counter's are running totals ("3,620.4 mm").
    // Counters become what fell between two rows (the server's counter rule, counterStep); amounts
    // are already quantities. Each bar spans the time since the previous row.
    let base: number | undefined;
    let prevT: number | undefined;
    for (const r of rows) {
      let v = r.v;
      if (dto.valueMode === "counter") {
        if (base === undefined) {
          base = r.v;
          prevT = r.t;
          continue;
        }
        const step = counterStep(base, r.v);
        v = step.delta;
        base = step.base;
      }
      const t = Math.max(prevT ?? r.t, start);
      const end = Math.min(Math.max(r.t, t), until);
      prevT = r.t;
      if (r.t < start || r.t > until) continue;
      points.push({ t, end: end > t ? end : t + 1, v });
    }
  } else if (resolution === "raw") {
    const limit = o.limitS * 1000;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const next = rows[i + 1]?.t ?? Infinity;
      let end = Math.min(next, r.t + limit, until);
      if (i === rows.length - 1 && o.staleAfterMs !== undefined) end = Math.min(end, Math.max(r.t, o.staleAfterMs));
      // Before the window or the assignment: only the part that reaches into it, from its start.
      const t = Math.max(r.t, start);
      if (end <= t) continue;
      points.push({ t, end, v: r.v });
    }
  } else {
    const gauge = dto.valueMode === "gauge";
    for (const r of rows) {
      const end = resolution === "hour" ? r.t + H : localMidnight(r.t + H, o.tz, 1);
      // A bucket counts when it reaches past the start (one straddling the assignment is in).
      if (end <= start || r.t >= until) continue;
      points.push(gauge
        ? { t: r.t, end, v: r.v, min: r.min ?? r.v, max: r.max ?? r.v, ...(r.cov !== undefined && r.cov < THIN_COVERAGE ? { thin: true } : {}) }
        : { t: r.t, end, v: r.v });
    }
  }

  if (empty.mark === "bar") {
    return { ...empty, segments: points.length ? [points] : [], points, extent: points.length ? extentOf(points) : null };
  }

  // Day buckets of :30/:45 zones are approximated by the server (§18 Q8): a few hours of slack between days.
  const minGap = resolution === "raw" ? RAW_GAP_MIN_MS : resolution === "day" ? DAY_SLACK_MS : 1000;
  const segments: ChartPoint[][] = [];
  let run: ChartPoint[] = [];
  for (const p of points) {
    const prev = run[run.length - 1];
    if (prev && p.t - prev.end > minGap) {
      segments.push(run);
      run = [];
    }
    run.push(p);
  }
  if (run.length) segments.push(run);

  const gaps: ChartGap[] = [];
  let cursor = start;
  for (const s of segments) {
    if (s[0].t - cursor > minGap) gaps.push({ from: cursor, to: s[0].t });
    cursor = s[s.length - 1].end;
  }
  // The time up to now without a value. Hourly buckets of the current hour are not closed yet:
  // a missing current hour is no gap until it has ended.
  const tail = resolution === "raw" ? until : resolution === "hour" ? Math.floor(until / H) * H : localMidnight(until, o.tz);
  if (tail - cursor > minGap) gaps.push({ from: cursor, to: tail });

  return { ...empty, segments, gaps, points, extent: points.length ? extentOf(points) : null };
}

function extentOf(points: readonly ChartPoint[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    lo = Math.min(lo, p.min ?? p.v, p.v);
    hi = Math.max(hi, p.max ?? p.v, p.v);
  }
  return [lo, hi];
}

// ---- summary ------------------------------------------------------------------------------

export interface SeriesSummary {
  /** The lowest and highest value (band included) with when it occurred. */
  min: { v: number; t: number };
  max: { v: number; t: number };
  /** The latest point. */
  last: { v: number; t: number };
  /** Bars: the sum of all buckets. */
  total?: number;
  gapCount: number;
}

/** The facts a chart's text alternative states (null without data). */
export function summarizeSeries(series: ChartSeries): SeriesSummary | null {
  const pts = series.points;
  if (!pts.length) return null;
  let min = { v: Infinity, t: 0 };
  let max = { v: -Infinity, t: 0 };
  for (const p of pts) {
    const lo = p.min ?? p.v;
    const hi = p.max ?? p.v;
    if (lo < min.v) min = { v: lo, t: p.t };
    if (hi > max.v) max = { v: hi, t: p.t };
  }
  const last = pts[pts.length - 1];
  const out: SeriesSummary = { min, max, last: { v: last.v, t: last.t }, gapCount: series.gaps.length };
  if (series.mark === "bar") out.total = Math.round(pts.reduce((s, p) => s + p.v, 0) * 100) / 100;
  return out;
}

// ---- the time axis -------------------------------------------------------------------------

export interface TimeTick {
  t: number;
  label: string;
}

/**
 * Ticks at local boundaries of `tz`: 24 h every 6 hours (midnight named by its
 * weekday), 7 days every midnight (weekday), 30 days every 7th midnight
 * counted back from today (day and month), a year on the first of each month.
 */
export function timeTicks(range: ChartRange, w: ChartWindow, tz: string, locale: string): TimeTick[] {
  const out: TimeTick[] = [];
  const weekday = new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: "short" });
  const time = new Intl.DateTimeFormat(locale, { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  const dayMonth = new Intl.DateTimeFormat(locale, { timeZone: tz, day: "numeric", month: "short" });
  const month = new Intl.DateTimeFormat(locale, { timeZone: tz, month: "short" });
  if (range === "24h") {
    for (let t = Math.ceil(w.fromMs / H) * H; t <= w.toMs; t += H) {
      const p = zoneParts(t, tz);
      if (p.minute !== 0 || p.hour % 6 !== 0) continue;
      out.push({ t, label: p.hour === 0 ? weekday.format(t) : time.format(t) });
    }
    return out;
  }
  if (range === "1y") {
    const p = zoneParts(w.fromMs, tz);
    for (let i = 0; ; i++) {
      const t = zoneMidnight(p.year, p.month + i, 1, tz);
      if (t > w.toMs) break;
      if (t >= w.fromMs) out.push({ t, label: month.format(t) });
    }
    return out;
  }
  const step = range === "7d" ? 1 : 7;
  const fmt = range === "7d" ? weekday : dayMonth;
  for (let i = 0; ; i -= step) {
    const t = localMidnight(w.toMs, tz, i);
    if (t < w.fromMs) break;
    out.unshift({ t, label: fmt.format(t) });
  }
  return out;
}

/**
 * A point's time as the tooltip and the table name it, in `tz`: "Mi., 14:05"
 * (raw), "Mi., 14:00–15:00" (hour), "Mi., 3. Okt. 2026" (day).
 */
export function pointTimeLabel(p: Pick<ChartPoint, "t" | "end">, resolution: Resolution, tz: string, locale: string): string {
  // Day points come from the year range, which always crosses a new year: the year is named.
  if (resolution === "day") return new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(p.t);
  const day = new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(p.t);
  const time = new Intl.DateTimeFormat(locale, { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  return resolution === "hour" ? `${day}, ${time.format(p.t)}–${time.format(p.end)}` : `${day}, ${time.format(p.t)}`;
}
