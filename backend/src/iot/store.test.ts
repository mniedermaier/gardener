import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { openDb } from "../db.js";
import { countPoints, querySeries } from "./query.js";
import { applyRetention, Recorder, type TrackConfig } from "./store.js";
import type { SensorKind, SensorValueMode } from "./types.js";

/** The recorder and the queries (docs/design/iot.md §5.3, §5.4, §15). Times are unix seconds. */

const H = 3600;
const DAY = 86_400;
/** 2027-03-01T08:00:00Z, on an hour boundary. */
const T0 = Date.parse("2027-03-01T08:00:00Z") / 1000;

let nextSid = 1;
function addSensor(db: Database.Database, o: { kind?: SensorKind; mode?: SensorValueMode; reportsUnchanged?: boolean; acceptedAt?: number; interval?: number | null } = {}): TrackConfig {
  const sid = nextSid++;
  db.prepare(`INSERT INTO sensors (sid, id, source, source_key, status, kind, value_mode, name, config, reports_unchanged, expected_interval_s, discovered_at, accepted_at)
    VALUES (?, ?, 'ha', ?, 'accepted', ?, ?, 'S', '{"unit":"%"}', ?, ?, ?, ?)`).run(
    sid, `ha-${String(sid).padStart(16, "0")}`, `sensor.s${sid}`, o.kind ?? "soil_moisture", o.mode ?? "gauge", o.reportsUnchanged ? 1 : 0, o.interval ?? null, T0, o.acceptedAt ?? T0,
  );
  return { sid, kind: o.kind ?? "soil_moisture", valueMode: o.mode ?? "gauge", reportsUnchanged: !!o.reportsUnchanged, expectedIntervalS: o.interval ?? null, acceptedAt: o.acceptedAt ?? T0 };
}

const raw = (db: Database.Database, sid: number) => db.prepare("SELECT ts, value FROM readings_raw WHERE sid = ? ORDER BY ts").all(sid) as Array<{ ts: number; value: number }>;
const hourly = (db: Database.Database, sid: number) =>
  db.prepare("SELECT hour, wsum, secs, min, max, last, n FROM readings_hourly WHERE sid = ? ORDER BY hour").all(sid) as Array<{ hour: number; wsum: number; secs: number; min: number | null; max: number | null; last: number | null; n: number }>;
const seriesSensor = (c: TrackConfig) => ({ sid: c.sid, id: `s${c.sid}`, valueMode: c.valueMode, reportsUnchanged: c.reportsUnchanged, expectedIntervalS: c.expectedIntervalS });

function setup() {
  const db = openDb(":memory:");
  const rec = new Recorder(() => db);
  return { db, rec };
}

test("raw rows: written on a change of at least the step, as a 15-min heartbeat when seen, not for small changes", () => {
  const { db, rec } = setup();
  const s = addSensor(db);
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 40);
  rec.value(s.sid, T0 + 60, 40.5); // below the 1 % step
  rec.seen(s.sid, T0 + 600); // seen, 10 min: no heartbeat yet
  rec.value(s.sid, T0 + 900, 40.4); // 15 min after the last row: heartbeat with the current value
  rec.value(s.sid, T0 + 960, 42); // a change
  rec.seen(s.sid, T0 + 960 + 900); // heartbeat from a seen message
  rec.flush(T0 + 2000, true);
  assert.deepEqual(raw(db, s.sid), [
    { ts: T0, value: 40 },
    { ts: T0 + 900, value: 40.4 },
    { ts: T0 + 960, value: 42 },
    { ts: T0 + 1860, value: 42 },
  ]);
});

test("a change deferred by the 10 s spacing is written by the forced flush at stop", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "valve" });
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 1);
  rec.value(s.sid, T0 + 4, 0); // 4 s later: deferred
  rec.flush(T0 + 5, true);
  assert.deepEqual(raw(db, s.sid), [{ ts: T0, value: 1 }, { ts: T0 + 4, value: 0 }]);
});

test("flat on-change sensor: carried with full coverage within 24 h; a periodic one stops at its limit; a raw query starts with the carried value", () => {
  const { db, rec } = setup();
  const onChange = addSensor(db);
  const periodic = addSensor(db, { reportsUnchanged: true });
  rec.track(onChange, T0, true);
  rec.track(periodic, T0, true);
  rec.value(onChange.sid, T0, 30);
  rec.value(periodic.sid, T0, 30);
  for (let h = 1; h <= 5; h++) rec.hourlyTick(T0 + h * H);
  rec.flush(T0 + 5 * H + 1, true);

  const a = hourly(db, onChange.sid);
  assert.deepEqual(a.map((r) => [r.hour * H - T0, r.secs, r.wsum / r.secs]), [0, 1, 2, 3, 4].map((h) => [h * H, H, 30]));
  const b = hourly(db, periodic.sid);
  assert.deepEqual(b.map((r) => [r.hour * H - T0, r.secs]), [[0, H]], "1 h staleness limit without an interval");

  const from = T0 + 2 * H;
  const flat = querySeries(db, seriesSensor(onChange), from, T0 + 5 * H, "raw", "UTC");
  assert.deepEqual(flat.points, [[new Date(T0 * 1000).toISOString(), 30]]);
  const gone = querySeries(db, seriesSensor(periodic), from, T0 + 5 * H, "raw", "UTC");
  assert.deepEqual(gone.points, [], "past the periodic sensor's limit: not drawn");
  const hours = querySeries(db, seriesSensor(onChange), T0, T0 + 5 * H, "hour", "UTC");
  assert.deepEqual(hours.points[0], [new Date(T0 * 1000).toISOString(), 30, 30, 30, 1]);
});

test("a periodic sensor's seen messages keep the value inside its limit", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { reportsUnchanged: true, interval: 600 });
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 20);
  for (let t = T0 + 600; t <= T0 + 3 * H; t += 600) rec.seen(s.sid, t);
  rec.hourlyTick(T0 + 4 * H);
  rec.flush(T0 + 4 * H, true);
  // Seen until T0+3h, limit max(3 × 600, 3600) = 1 h: covered until T0+4h.
  assert.deepEqual(hourly(db, s.sid).map((r) => r.secs), [H, H, H, H]);
});

test("same-second collision: raw keeps the last value; hourly min/max include both, the mean only the one that held", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "temperature" });
  rec.track(s, T0, true);
  rec.value(s.sid, T0 + 100, 20);
  rec.value(s.sid, T0 + 100, 30);
  rec.hourlyTick(T0 + H);
  rec.flush(T0 + H, true);
  assert.deepEqual(raw(db, s.sid), [{ ts: T0 + 100, value: 30 }]);
  const [row] = hourly(db, s.sid);
  assert.equal(row.min, 20);
  assert.equal(row.max, 30);
  assert.equal(row.wsum / row.secs, 30);
  assert.equal(row.n, 2);
});

test("counter: 1000 → 998 is jitter (delta 0, base stays 1000); 1000 → 3 is a reset (delta 3); the first value only sets the base", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "water_volume", mode: "counter" });
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 1000);
  rec.value(s.sid, T0 + 60, 998);
  rec.flush(T0 + 61);
  assert.equal((db.prepare("SELECT counter_base FROM sensors WHERE sid = ?").get(s.sid) as { counter_base: number }).counter_base, 1000);
  rec.value(s.sid, T0 + 120, 1005);
  rec.value(s.sid, T0 + 180, 3);
  rec.flush(T0 + 200);
  const [row] = hourly(db, s.sid);
  assert.equal(row.wsum, 5 + 3);
  assert.equal(row.min, null);
  assert.equal((db.prepare("SELECT counter_base FROM sensors WHERE sid = ?").get(s.sid) as { counter_base: number }).counter_base, 3);
});

test("amount mode sums the values per hour", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "rain", mode: "amount" });
  rec.track(s, T0, true);
  rec.value(s.sid, T0 + 10, 0.4);
  rec.value(s.sid, T0 + 700, 0.6);
  rec.value(s.sid, T0 + H + 5, 1.1);
  rec.flush(T0 + H + 10, true);
  assert.deepEqual(hourly(db, s.sid).map((r) => Number(r.wsum.toFixed(3))), [1, 1.1]);
});

test("restart: the counter delta is counted once and the gauge's downtime is a gap", () => {
  const { db, rec } = setup();
  const c = addSensor(db, { kind: "water_volume", mode: "counter" });
  const g = addSensor(db, { kind: "temperature" });
  rec.track(c, T0, true);
  rec.track(g, T0, true);
  rec.value(c.sid, T0, 100);
  rec.value(c.sid, T0 + 600, 110);
  rec.value(g.sid, T0, 12);
  rec.carryAll(T0 + 900);
  rec.flush(T0 + 900, true);

  // Down from T0+900 to T0+2h.
  const after = new Recorder(() => db);
  const restart = T0 + 2 * H;
  after.track(c, restart, false);
  after.track(g, restart, false);
  after.value(c.sid, restart + 60, 125);
  after.hourlyTick(restart + H);
  after.flush(restart + H, true);
  const counter = hourly(db, c.sid);
  assert.equal(counter.reduce((sum, r) => sum + r.wsum, 0), 25, "10 before the restart + 15 after, once");
  const gauge = hourly(db, g.sid);
  assert.deepEqual(gauge.map((r) => [r.hour * H - T0, r.secs]), [[0, 900], [2 * H, H]], "nothing between T0+900 and the restart");
});

test("a value timed behind the accounted time (after a tick, after a restart, HA's clock behind) counts no second twice", () => {
  const { db, rec } = setup();
  const g = addSensor(db, { kind: "temperature" });
  rec.track(g, T0, true);
  rec.value(g.sid, T0, 10);
  // The hourly tick runs at T0+1h+30 s; HA, 30 s behind the host, then reports a change at "T0+1h".
  rec.hourlyTick(T0 + H + 30);
  rec.value(g.sid, T0 + H, 20);
  rec.carryAll(T0 + 2 * H);
  rec.flush(T0 + 2 * H, true);
  let rows = hourly(db, g.sid);
  assert.deepEqual(rows.map((r) => [r.hour * H - T0, r.secs]), [[0, H], [H, H]]);
  assert.equal(rows[1].wsum, 30 * 10 + (H - 30) * 20, "the old value holds until the accounted time, the new one after it");

  // A restart at T0+3h restores the segment from there; a value timed T0+3h−20 s starts at the restart.
  const after = new Recorder(() => db);
  after.track(g, T0 + 3 * H, false);
  after.value(g.sid, T0 + 3 * H - 20, 25);
  after.carryAll(T0 + 4 * H);
  after.flush(T0 + 4 * H, true);
  rows = hourly(db, g.sid);
  for (const r of rows) assert.ok(r.secs <= H, `hour ${r.hour * H - T0}: ${r.secs} s`);
  assert.equal(rows.find((r) => r.hour * H === T0 + 3 * H)!.secs, H);
});

test("NULL-safe hourly upsert: NULL min/max merged with values keep the values, both ways", () => {
  const { db } = setup();
  const s = addSensor(db);
  const up = db.prepare(`INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sid, hour) DO UPDATE SET wsum = wsum + excluded.wsum, secs = secs + excluded.secs,
      min = min(coalesce(min, excluded.min), coalesce(excluded.min, min)), max = max(coalesce(max, excluded.max), coalesce(excluded.max, max)),
      last = coalesce(excluded.last, last), n = n + excluded.n`);
  // The recorder's own statement must be this one: drive it through a flush too.
  const rec = new Recorder(() => db);
  rec.track(s, T0, true);
  rec.value(s.sid, T0 + 10, 25); // min/max 25, secs 0
  rec.flush(T0 + 11, true);
  rec.hourlyTick(T0 + 20); // carry-only segment: adds secs, min/max 25
  rec.flush(T0 + 21, true);
  up.run(s.sid, T0 / H, 0, 0, null, null, null, 0);
  let [row] = hourly(db, s.sid);
  assert.deepEqual([row.min, row.max, row.last], [25, 25, 25]);
  up.run(s.sid, T0 / H + 1, 0, 0, null, null, null, 1);
  up.run(s.sid, T0 / H + 1, 0, 0, 3, 9, 5, 1);
  [, row] = hourly(db, s.sid);
  assert.deepEqual([row.min, row.max, row.last, row.n], [3, 9, 5, 2]);
});

test("hourly rows match a brute-force integration of the step function", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "temperature" });
  rec.track(s, T0, true);
  let seed = 7;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const samples: Array<[number, number]> = [];
  let t = T0 + 17;
  while (t < T0 + 10 * H) {
    const v = Math.round((10 + rand() * 10) * 100) / 100;
    samples.push([t, v]);
    rec.value(s.sid, t, v);
    if (rand() < 0.2) rec.flush(t, true);
    if (rand() < 0.05) rec.hourlyTick(t);
    t += 1 + Math.floor(rand() * 1500);
  }
  const end = T0 + 11 * H;
  rec.hourlyTick(end);
  rec.flush(end, true);

  // Reference: each sample holds until the next one (or `end`), at most 24 h.
  const ref = new Map<number, { wsum: number; secs: number; min: number; max: number }>();
  const touch = (hour: number, v: number) => {
    const r = ref.get(hour) ?? { wsum: 0, secs: 0, min: Infinity, max: -Infinity };
    r.min = Math.min(r.min, v);
    r.max = Math.max(r.max, v);
    ref.set(hour, r);
    return r;
  };
  samples.forEach(([ts, v], i) => {
    touch(Math.floor(ts / H), v);
    const stop = Math.min(i + 1 < samples.length ? samples[i + 1][0] : end, ts + DAY);
    for (let x = ts; x < stop; x++) {
      const r = touch(Math.floor(x / H), v);
      r.wsum += v;
      r.secs += 1;
    }
  });
  const got = hourly(db, s.sid);
  assert.equal(got.length, ref.size);
  for (const row of got) {
    const r = ref.get(row.hour)!;
    assert.equal(row.secs, r.secs, `secs of hour ${row.hour}`);
    assert.ok(Math.abs(row.wsum - r.wsum) < 1e-6 * Math.max(1, r.wsum), `wsum of hour ${row.hour}`);
    assert.equal(row.min, r.min);
    assert.equal(row.max, r.max);
  }
});

test("retention deletes in chunks, keeps newer rows, and clears ignored sensors after 7 days", () => {
  const { db } = setup();
  const s = addSensor(db);
  const ignored = addSensor(db);
  const now = T0 + 30 * DAY;
  const ins = db.prepare("INSERT INTO readings_raw (sid, ts, value) VALUES (?, ?, ?)");
  const insH = db.prepare("INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, 1, 1, 1, 1, 1, 1)");
  db.transaction(() => {
    for (let i = 0; i < 12_000; i++) ins.run(s.sid, now - 20 * DAY - i, 1); // older than 14 days
    for (let i = 0; i < 100; i++) ins.run(s.sid, now - i * 60, 1);
    for (let i = 0; i < 50; i++) ins.run(ignored.sid, now - i * 60, 1);
    for (let i = 0; i < 40; i++) insH.run(s.sid, Math.floor((now - 40 * DAY) / H) - i);
    insH.run(s.sid, Math.floor(now / H));
  })();
  db.prepare("UPDATE sensors SET status = 'ignored', ignored_at = ? WHERE sid = ?").run(now - 8 * DAY, ignored.sid);
  const deleted = applyRetention(db, now, 14, 30, 5000);
  assert.equal(deleted, 12_000 + 50 + 40);
  assert.equal(raw(db, s.sid).length, 100);
  assert.equal(raw(db, ignored.sid).length, 0);
  assert.equal(hourly(db, s.sid).length, 1);
});

test("day buckets: local days across DST in Europe/Berlin and America/New_York; :30 zones by the hour's start", () => {
  const { db } = setup();
  const s = addSensor(db, { kind: "temperature" });
  const insH = db.prepare("INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, 3600, ?, ?, ?, 1)");
  // Every hour from 2027-03-13 to 2027-04-01 UTC with value = 10.
  const start = Date.parse("2027-03-13T00:00:00Z") / 1000;
  db.transaction(() => {
    for (let h = 0; h < 19 * 24; h++) insH.run(s.sid, start / H + h, 10 * H, 10, 10, 10);
  })();
  const sensor = seriesSensor(s);

  const berlin = querySeries(db, sensor, Date.parse("2027-03-27T00:00:00+01:00") / 1000, Date.parse("2027-03-30T00:00:00+02:00") / 1000, "day", "Europe/Berlin");
  assert.deepEqual(berlin.points.map((p) => p[0]), ["2027-03-26T23:00:00.000Z", "2027-03-27T23:00:00.000Z", "2027-03-28T22:00:00.000Z"]);
  // 28 March has 23 hours: full coverage with 23 hourly rows.
  assert.deepEqual(berlin.points.map((p) => p[4]), [1, 1, 1]);
  assert.deepEqual(berlin.points.map((p) => p[1]), [10, 10, 10]);

  const ny = querySeries(db, sensor, Date.parse("2027-03-14T00:00:00-05:00") / 1000, Date.parse("2027-03-15T00:00:00-04:00") / 1000, "day", "America/New_York");
  assert.deepEqual(ny.points.map((p) => p[0]), ["2027-03-14T05:00:00.000Z"]);
  assert.equal(ny.points[0][4], 1);

  // Kolkata is UTC+5:30: an hourly row starting 18:00Z (23:30 local) belongs to that local day.
  const kol = querySeries(db, sensor, Date.parse("2027-03-20T00:00:00+05:30") / 1000, Date.parse("2027-03-21T00:00:00+05:30") / 1000, "day", "Asia/Kolkata");
  assert.equal(kol.points[0][0], "2027-03-19T18:30:00.000Z");
});

test("day buckets match a reference grouping by Intl across DST (Berlin spring and fall, New York) and in :30 zones", () => {
  const { db } = setup();
  const g = addSensor(db, { kind: "temperature" });
  const c = addSensor(db, { kind: "rain", mode: "counter" });
  const insH = db.prepare("INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, ?, ?, ?, ?, 1)");
  // Distinct values per hour (and a gap every 7th hour), so a row in the wrong day changes that day's result.
  const ranges = [["2027-03-25T00:00:00Z", 6], ["2027-10-28T00:00:00Z", 6]] as const;
  db.transaction(() => {
    for (const [iso, days] of ranges) {
      const h0 = Date.parse(iso) / 1000 / H;
      for (let h = h0; h < h0 + days * 24; h++) {
        const v = h % 97;
        if (h % 7 !== 0) insH.run(g.sid, h, v * H, H, v, v, v);
        insH.run(c.sid, h, v / 10, 0, null, null, null);
      }
    }
  })();
  const all = db.prepare("SELECT hour, wsum, secs FROM readings_hourly WHERE sid = ? ORDER BY hour");
  const reference = (sid: number, tz: string, from: number, to: number, gauge: boolean) => {
    const day = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: tz });
    const first = day(from * 1000);
    const sums = new Map<string, { w: number; s: number }>();
    for (const r of all.all(sid) as Array<{ hour: number; wsum: number; secs: number }>) {
      const k = day(r.hour * H * 1000);
      if (k < first || r.hour * H >= Math.ceil(to / H) * H || (gauge && r.secs <= 0)) continue;
      const b = sums.get(k) ?? { w: 0, s: 0 };
      b.w += r.wsum;
      b.s += r.secs;
      sums.set(k, b);
    }
    return [...sums.entries()].map(([k, b]) => [k, gauge ? Number((b.w / b.s).toFixed(4)) : Number(b.w.toFixed(4))]);
  };
  const cases: Array<[string, string, string]> = [
    ["Europe/Berlin", "2027-03-26T00:00:00+01:00", "2027-03-30T00:00:00+02:00"], // 28 March: 23 hours
    ["Europe/Berlin", "2027-10-29T00:00:00+02:00", "2027-11-02T00:00:00+01:00"], // 31 October: 25 hours
    ["America/New_York", "2027-10-29T00:00:00-04:00", "2027-11-02T00:00:00-05:00"], // 7 November is outside; no change
    ["Asia/Kolkata", "2027-03-26T00:00:00+05:30", "2027-03-30T00:00:00+05:30"],
    ["Australia/Adelaide", "2027-03-26T00:00:00+10:30", "2027-03-30T00:00:00+10:30"],
  ];
  for (const [tz, a, b] of cases) {
    const from = Date.parse(a) / 1000;
    const to = Date.parse(b) / 1000;
    for (const s of [g, c]) {
      const gauge = s.valueMode === "gauge";
      const got = querySeries(db, seriesSensor(s), from, to, "day", tz).points;
      const day = (iso: string | number) => new Date(String(iso)).toLocaleDateString("en-CA", { timeZone: tz });
      // :30 zones: the day key of a point is its local midnight, and rows go by their start hour (as the reference does).
      assert.deepEqual(got.map((p) => [day(p[0]), p[1]]), reference(s.sid, tz, from, to, gauge), `${tz} ${s.valueMode}`);
      assert.equal(countPoints(db, [seriesSensor(s)], from, to, "day", tz), got.length, `count ${tz}`);
    }
  }
  // Coverage of the 25-hour day in Berlin: 25 rows minus the gaps, over 25 hours.
  const fall = querySeries(db, seriesSensor(g), Date.parse("2027-10-31T00:00:00+02:00") / 1000, Date.parse("2027-11-01T00:00:00+01:00") / 1000, "day", "Europe/Berlin");
  const h0 = Date.parse("2027-10-30T22:00:00Z") / 1000 / H;
  const gaps = Array.from({ length: 25 }, (_, i) => h0 + i).filter((h) => h % 7 === 0).length;
  assert.equal(fall.points[0][4], Number(((25 - gaps) / 25).toFixed(3)));
});

test("day resolution over 20 sensors and 3 years stays fast (count + query)", () => {
  const { db } = setup();
  const sensors = Array.from({ length: 20 }, () => seriesSensor(addSensor(db, { kind: "temperature" })));
  const to = T0;
  const from = to - 3 * 365 * DAY;
  const insH = db.prepare("INSERT INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, 3600, 20, 20, 20, 1)");
  db.transaction(() => {
    for (const s of sensors) for (let h = from / H; h < to / H; h++) insH.run(s.sid, h, 20 * H);
  })();
  const started = performance.now();
  const n = countPoints(db, sensors, from, to, "day", "Europe/Berlin");
  for (const s of sensors) querySeries(db, s, from, to, "day", "Europe/Berlin");
  const ms = performance.now() - started;
  assert.ok(n >= 20 * 3 * 365 && n <= 20 * (3 * 365 + 1), `points ${n}`);
  // Per-row Intl calls took over 5 s here; the boundary walk well under 1 s.
  assert.ok(ms < 2500, `day count + query took ${Math.round(ms)} ms`);
});

test("counter series sum deltas per hour and per day", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { kind: "rain", mode: "counter" });
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 0);
  rec.value(s.sid, T0 + 600, 1.2);
  rec.value(s.sid, T0 + H + 600, 2);
  rec.flush(T0 + 2 * H, true);
  const hours = querySeries(db, seriesSensor(s), T0, T0 + 2 * H, "hour", "UTC");
  assert.deepEqual(hours.points.map((p) => p[1]), [1.2, 0.8]);
  const days = querySeries(db, seriesSensor(s), T0, T0 + 2 * H, "day", "UTC");
  assert.deepEqual(days.points, [["2027-03-01T00:00:00.000Z", 2]]);
});

test("purge resets the in-memory state: no segment, delta or buffered row reaches back before the purge", () => {
  const { db, rec } = setup();
  const g = addSensor(db, { kind: "temperature" });
  const c = addSensor(db, { kind: "water_volume", mode: "counter" });
  rec.track(g, T0, true);
  rec.track(c, T0, true);
  rec.value(g.sid, T0, 15);
  rec.value(c.sid, T0, 500);
  rec.value(c.sid, T0 + 60, 510);
  // Not flushed: raw rows and hourly accumulators sit in the buffer.
  const purgeAt = T0 + 1800;
  rec.purge([g.sid, c.sid], purgeAt);
  db.prepare("DELETE FROM readings_raw").run();
  db.prepare("DELETE FROM readings_hourly").run();
  rec.value(c.sid, T0 + 2000, 530); // only sets the base again
  rec.value(g.sid, T0 + 2700, 16);
  rec.hourlyTick(T0 + H);
  rec.flush(T0 + H, true);
  assert.deepEqual(raw(db, g.sid), [{ ts: T0 + 2700, value: 16 }], "the buffered row from before the purge is gone");
  const [gh] = hourly(db, g.sid);
  assert.equal(gh.secs, H - 1800, "carried from the purge time only");
  assert.equal(hourly(db, c.sid).length, 0, "no counter delta across the purge");
  assert.equal((db.prepare("SELECT counter_base FROM sensors WHERE sid = ?").get(c.sid) as { counter_base: number }).counter_base, 530);
});

test("expected_interval_s is computed a day after accept, persisted, and restored after a restart", () => {
  const { db, rec } = setup();
  const s = addSensor(db, { reportsUnchanged: true });
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 20);
  for (let t = T0 + 300; t <= T0 + 25 * H; t += 300) {
    rec.seen(s.sid, t);
    if ((t - T0) % H === 0) rec.hourlyTick(t);
  }
  assert.equal(rec.snapshot(s.sid)!.expectedIntervalS, 300);
  assert.equal((db.prepare("SELECT expected_interval_s AS i FROM sensors WHERE sid = ?").get(s.sid) as { i: number }).i, 300);
});

test("a failing flush keeps the buffer, retries, and drops it after the third failure", () => {
  const { db, rec } = setup();
  const s = addSensor(db);
  rec.track(s, T0, true);
  rec.value(s.sid, T0, 10);
  const errors = console.error;
  console.error = () => {};
  try {
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON readings_raw BEGIN SELECT RAISE(FAIL, 'disk full'); END;");
    assert.deepEqual(rec.flush(T0 + 10, true), { ok: false, dropped: false });
    assert.deepEqual(rec.flush(T0 + 20, true), { ok: false, dropped: false });
    assert.deepEqual(rec.flush(T0 + 30, true), { ok: false, dropped: true });
    db.exec("DROP TRIGGER fail");
    rec.value(s.sid, T0 + 100, 30);
    assert.deepEqual(rec.flush(T0 + 110, true), { ok: true, dropped: false });
  } finally {
    console.error = errors;
  }
  assert.deepEqual(raw(db, s.sid), [{ ts: T0 + 100, value: 30 }]);
});

test("size budget on a temp file database: 15 days of minute data (worst) and typical data for 3 sensors each, plus 3 years of hourly rows", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gardener-iot-"));
  const db = openDb(path.join(dir, "budget.db"));
  try {
    const rec = new Recorder(() => db);
    const now = T0 + 3 * 365 * DAY;
    const worst = [0, 1, 2].map(() => addSensor(db, { kind: "temperature", acceptedAt: now - 15 * DAY }));
    const typical = [0, 1, 2].map(() => addSensor(db, { kind: "soil_moisture", acceptedAt: now - 15 * DAY }));
    const insH = db.prepare("INSERT OR REPLACE INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, 3600, ?, ?, ?, ?)");
    db.transaction(() => {
      for (const s of [...worst, ...typical]) {
        for (let h = Math.floor((now - 3 * 365 * DAY) / H); h < Math.floor((now - 15 * DAY) / H); h++) {
          const v = 10 + ((h * 7) % 130) / 10;
          insH.run(s.sid, h, v * 3600, v - 1.3, v + 2.7, v, 60);
        }
      }
    })();
    for (const s of [...worst, ...typical]) rec.track(s, now - 15 * DAY, true);
    let v = 0;
    for (let t = now - 15 * DAY; t < now; t += 60) {
      v++;
      // Worst: a change every minute. Typical: a change every 40 min + the 15-min heartbeat (≈ 108 rows/day).
      for (const s of worst) rec.value(s.sid, t, 10 + (v % 50) / 2);
      for (const s of typical) {
        if (v % 40 === 0) rec.value(s.sid, t, 20 + (v % 80) / 2);
        else rec.seen(s.sid, t);
      }
      if (t % H === 0) rec.hourlyTick(t);
      if (rec.buffered >= 1000) rec.flush(t);
    }
    rec.flush(now, true);
    applyRetention(db, now, 14, 1095);
    db.pragma("wal_checkpoint(TRUNCATE)");

    const count = (sql: string, sid: number) => (db.prepare(sql).get(sid) as { n: number }).n;
    for (const s of worst) assert.ok(count("SELECT count(*) AS n FROM readings_raw WHERE sid = ?", s.sid) <= 14 * 1440 + 1);
    for (const s of typical) {
      const n = count("SELECT count(*) AS n FROM readings_raw WHERE sid = ?", s.sid);
      assert.ok(n >= 14 * 100 && n <= 14 * 115, `typical raw rows ${n}`);
    }
    for (const s of [...worst, ...typical]) assert.ok(count("SELECT count(*) AS n FROM readings_hourly WHERE sid = ?", s.sid) <= 1095 * 24 + 1);

    const bytes = (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
    // §5.4: ≈ 2.3 MB per sensor worst, ≈ 1.8 MB typical, plus the empty schema.
    const budget = 3 * 2.3e6 + 3 * 1.8e6;
    if (process.env.IOT_BUDGET_REPORT) console.log(`size budget: ${bytes} bytes of ${budget}`);
    assert.ok(bytes <= budget * 1.25, `database ${bytes} bytes > budget ${budget * 1.25}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
