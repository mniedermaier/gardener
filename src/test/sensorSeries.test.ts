import { describe, expect, it } from "vitest";
import {
  chartWindow, counterStep, localMidnight, pointTimeLabel, shapeSeries, stalenessLimitS, summarizeSeries, timeTicks, zoneMidnight, zoneParts, type ShapeOptions,
} from "@/lib/sensorSeries";
import type { SeriesDto } from "@/types/sensor";

const H = 3_600_000;
const MIN = 60_000;
const BERLIN = "Europe/Berlin";
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = Date.parse("2026-06-15T12:00:00Z");

const opts = (o: Partial<ShapeOptions> = {}): ShapeOptions => ({ fromMs: NOW - 24 * H, toMs: NOW, nowMs: NOW, tz: BERLIN, limitS: 3600, ...o });
const raw = (points: Array<[number, number]>): SeriesDto => ({ id: "s", resolution: "raw", valueMode: "gauge", points: points.map(([t, v]) => [iso(t), v]) });

describe("local time in a zone", () => {
  it("finds local midnight in Berlin in summer and winter", () => {
    expect(iso(zoneMidnight(2026, 6, 15, BERLIN))).toBe("2026-06-14T22:00:00.000Z");
    expect(iso(zoneMidnight(2026, 1, 15, BERLIN))).toBe("2026-01-14T23:00:00.000Z");
    expect(zoneParts(NOW, BERLIN)).toMatchObject({ day: 15, hour: 14, minute: 0 });
  });

  it("DST days last 23 and 25 hours", () => {
    // 29 March 2026: clocks go forward; 25 October 2026: back.
    const spring = zoneMidnight(2026, 3, 29, BERLIN);
    expect((localMidnight(spring, BERLIN, 1) - spring) / H).toBe(23);
    const autumn = zoneMidnight(2026, 10, 25, BERLIN);
    expect((localMidnight(autumn, BERLIN, 1) - autumn) / H).toBe(25);
  });
});

describe("chartWindow", () => {
  it("24 h exactly, 7 and 30 days of whole hours, a year of whole local days", () => {
    const now = NOW + 25 * MIN;
    expect(chartWindow("24h", now, BERLIN)).toEqual({ fromMs: now - 24 * H, toMs: now });
    expect(chartWindow("7d", now, BERLIN).fromMs).toBe(NOW - (7 * 24 - 1) * H);
    expect(chartWindow("30d", now, BERLIN).fromMs).toBe(NOW - (30 * 24 - 1) * H);
    const y = chartWindow("1y", now, BERLIN);
    expect(zoneParts(y.fromMs, BERLIN)).toMatchObject({ year: 2025, month: 6, day: 16, hour: 0, minute: 0 });
  });
});

describe("shapeSeries: raw", () => {
  it("is a step function; a value holds until the next one", () => {
    const s = shapeSeries(raw([[NOW - 3 * H, 20], [NOW - 2 * H, 22], [NOW - H, 21]]), opts({ fromMs: NOW - 3 * H }));
    expect(s.mark).toBe("step");
    expect(s.points.map((p) => [p.t, p.end, p.v])).toEqual([[NOW - 3 * H, NOW - 2 * H, 20], [NOW - 2 * H, NOW - H, 22], [NOW - H, NOW, 21]]);
    expect(s.segments).toHaveLength(1);
    expect(s.gaps).toEqual([]);
  });

  it("a value holds no longer than the staleness limit: the time after is a gap", () => {
    const s = shapeSeries(raw([[NOW - 10 * H, 20], [NOW - 2 * H, 22]]), opts({ fromMs: NOW - 10 * H }));
    expect(s.points[0].end).toBe(NOW - 9 * H);
    expect(s.segments).toHaveLength(2);
    expect(s.gaps).toEqual([{ from: NOW - 9 * H, to: NOW - 2 * H }, { from: NOW - H, to: NOW }]);
  });

  it("the last value ends at staleAfter, the carried value before the window starts at the window", () => {
    const s = shapeSeries(raw([[NOW - 30 * H, 18], [NOW - 3 * H, 20]]), opts({ limitS: 86_400, staleAfterMs: NOW - 2 * H }));
    expect(s.points[0]).toMatchObject({ t: NOW - 24 * H, end: NOW - 6 * H, v: 18 });
    expect(s.points[1]).toMatchObject({ t: NOW - 3 * H, end: NOW - 2 * H });
    expect(s.gaps).toEqual([{ from: NOW - 6 * H, to: NOW - 3 * H }, { from: NOW - 2 * H, to: NOW }]);
  });

  it("nothing before the assignment: the time before it is no gap", () => {
    const s = shapeSeries(raw([[NOW - 5 * H, 10], [NOW - 4 * H, 12]]), opts({ startMs: NOW - 4.5 * H, limitS: 86_400 }));
    expect(s.points[0].t).toBe(NOW - 4.5 * H);
    expect(s.gaps).toEqual([]);
  });

  it("without any row the whole window is a gap", () => {
    expect(shapeSeries(raw([]), opts()).gaps).toEqual([{ from: NOW - 24 * H, to: NOW }]);
  });
});

describe("shapeSeries: hourly and daily", () => {
  const hourly = (rows: Array<[number, number, number, number, number]>): SeriesDto => ({ id: "s", resolution: "hour", valueMode: "gauge", points: rows.map(([t, ...r]) => [iso(t), ...r]) });

  it("a missing hour is a gap; a thinly covered hour is thin", () => {
    const from = NOW - 4 * H;
    const s = shapeSeries(hourly([[from, 20, 19, 21, 1], [from + H, 21, 20, 22, 0.3], [from + 3 * H, 23, 22, 24, 1]]), opts({ fromMs: from }));
    expect(s.mark).toBe("line");
    expect(s.segments.map((seg) => seg.length)).toEqual([2, 1]);
    expect(s.gaps).toEqual([{ from: from + 2 * H, to: from + 3 * H }]);
    expect(s.points[1].thin).toBe(true);
    expect(s.points[0].thin).toBeUndefined();
    expect(s.extent).toEqual([19, 24]);
  });

  it("the current hour missing is no gap until it has ended", () => {
    const now = NOW + 20 * MIN;
    const s = shapeSeries(hourly([[NOW - H, 20, 20, 20, 1]]), opts({ fromMs: NOW - H, toMs: now, nowMs: now }));
    expect(s.gaps).toEqual([]);
  });

  it("day buckets run midnight to midnight in the zone (23 h on the spring DST day)", () => {
    const d = zoneMidnight(2026, 3, 29, BERLIN);
    const day: SeriesDto = { id: "s", resolution: "day", valueMode: "gauge", points: [[iso(d), 8, 2, 14, 1]] };
    const s = shapeSeries(day, opts({ fromMs: d, toMs: d + 30 * H, nowMs: d + 30 * H }));
    expect(s.points[0].end - s.points[0].t).toBe(23 * H);
    expect(s.gaps).toEqual([]);
  });

  it("day buckets a little off local midnight (an approximated zone) join; a missing day is a gap", () => {
    const d = zoneMidnight(2026, 6, 10, BERLIN) + H;
    const day: SeriesDto = { id: "s", resolution: "day", valueMode: "gauge", points: [[iso(d), 8, 2, 14, 1], [iso(d + 24 * H), 9, 3, 15, 1], [iso(d + 72 * H), 9, 3, 15, 1]] };
    const s = shapeSeries(day, opts({ fromMs: d - H, toMs: d + 96 * H, nowMs: d + 96 * H }));
    expect(s.segments.map((seg) => seg.length)).toEqual([2, 1]);
    expect(s.gaps).toHaveLength(1);
  });

  it("counters are bars; an hour without rain is empty, not a gap", () => {
    const rain: SeriesDto = { id: "r", resolution: "hour", valueMode: "counter", points: [[iso(NOW - 5 * H), 1.2], [iso(NOW - 2 * H), 0.4]] };
    const s = shapeSeries(rain, opts());
    expect(s.mark).toBe("bar");
    expect(s.gaps).toEqual([]);
    expect(summarizeSeries(s)?.total).toBe(1.6);
  });
});

describe("summarizeSeries", () => {
  it("names the lowest, highest (band included) and latest value and counts the gaps", () => {
    const from = NOW - 4 * H;
    const s = shapeSeries({ id: "s", resolution: "hour", valueMode: "gauge", points: [[iso(from), 20, 18, 21, 1], [iso(from + 2 * H), 22, 21, 25, 1]] }, opts({ fromMs: from }));
    expect(summarizeSeries(s)).toEqual({ min: { v: 18, t: from }, max: { v: 25, t: from + 2 * H }, last: { v: 22, t: from + 2 * H }, gapCount: 2 });
    expect(summarizeSeries(shapeSeries(undefined, opts()))).toBeNull();
  });
});

describe("timeTicks and labels in the garden's zone", () => {
  it("24 h: every 6 local hours, midnight by its weekday", () => {
    const ticks = timeTicks("24h", chartWindow("24h", NOW, BERLIN), BERLIN, "de-DE");
    expect(ticks.map((k) => zoneParts(k.t, BERLIN).hour)).toEqual([18, 0, 6, 12]);
    expect(ticks[1].label).toMatch(/^Mo/);
    expect(ticks[0].label).toBe("18:00");
  });

  it("7 days: each local midnight; a year: the first of each month", () => {
    const week = timeTicks("7d", chartWindow("7d", NOW, BERLIN), BERLIN, "de-DE");
    expect(week).toHaveLength(7);
    expect(week.every((k) => zoneParts(k.t, BERLIN).hour === 0)).toBe(true);
    const year = timeTicks("1y", chartWindow("1y", NOW, BERLIN), BERLIN, "de-DE");
    expect(year.every((k) => zoneParts(k.t, BERLIN).day === 1 && zoneParts(k.t, BERLIN).hour === 0)).toBe(true);
    expect(year).toHaveLength(12);
  });

  it("a DST week still ticks on local midnight", () => {
    const now = Date.parse("2026-10-27T10:00:00Z");
    const week = timeTicks("7d", chartWindow("7d", now, BERLIN), BERLIN, "de-DE");
    expect(week.map((k) => zoneParts(k.t, BERLIN).hour)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("an hour bucket reads as a span in local time", () => {
    expect(pointTimeLabel({ t: NOW, end: NOW + H }, "hour", BERLIN, "de-DE")).toBe("Mo., 15. Juni, 14:00–15:00");
  });
});

describe("stalenessLimitS mirrors the server", () => {
  it("on-change sensors hold a day, periodic ones three intervals (at least an hour)", () => {
    expect(stalenessLimitS({ reportsUnchanged: false })).toBe(86_400);
    expect(stalenessLimitS({ reportsUnchanged: true, expectedIntervalS: 600 })).toBe(3600);
    expect(stalenessLimitS({ reportsUnchanged: true, expectedIntervalS: 1800 })).toBe(5400);
  });
});

describe("raw rows of sums", () => {
  const sums = (valueMode: "counter" | "amount", points: Array<[number, number]>): SeriesDto => ({ id: "r", resolution: "raw", valueMode, points: points.map(([t, v]) => [iso(t), v]) });

  it("a counter's running totals become what fell between rows (reset and jitter as on the server)", () => {
    const s = shapeSeries(sums("counter", [[NOW - 5 * H, 3618.8], [NOW - 4 * H, 3619.6], [NOW - 3 * H, 3619.5], [NOW - 2 * H, 0.4], [NOW - H, 1]]), opts());
    expect(s.mark).toBe("bar");
    expect(s.points.map((p) => Math.round(p.v * 10) / 10)).toEqual([0.8, 0, 0.4, 0.6]);
    expect(s.points[0]).toMatchObject({ t: NOW - 5 * H, end: NOW - 4 * H });
    expect(s.extent![1]).toBeLessThan(1);
  });

  it("amounts stay as they are", () => {
    const s = shapeSeries(sums("amount", [[NOW - 2 * H, 0.3], [NOW - H, 0.5]]), opts());
    expect(s.points.map((p) => p.v)).toEqual([0.3, 0.5]);
  });

  it("counterStep matches the server's rule", () => {
    expect(counterStep(1000, 998)).toEqual({ delta: 0, base: 1000 });
    expect(counterStep(1000, 3)).toEqual({ delta: 3, base: 3 });
    expect(counterStep(1000, 1005)).toEqual({ delta: 5, base: 1005 });
  });
});
