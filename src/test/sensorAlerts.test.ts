/**
 * Sensor alerts (docs/design/iot.md §10, PR 3): thresholds from the crops and
 * the override, stateless hysteresis without flapping, interior vs trailing
 * gaps, stale values never driving an alert, measured greenhouse frost,
 * silent sensors and low batteries, deterministic ids, the "no data" lines
 * and the sensor card's facts; irrigation runs (PR 5): failed and done
 * alerts, and a dry bed's water task waiting for its irrigation.
 */
import { describe, it, expect } from "vitest";
import {
  alertSeriesIds, getMoistureGaps, getSensorAlerts, getSensorFacts, IRRIGATION_SETTLE_HOURS, replay, sensorAlertsOn,
  type SensorAlertInput,
} from "@/lib/sensorAlerts";
import { groupAlerts } from "@/lib/weatherAlerts";
import type { AlertConfig } from "@/store/settingsSlice";
import type { Bed, Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { IrrigationRunDto, SensorDto, SeriesDto } from "@/types/sensor";

const H = 3_600_000;
/** A full hour, so slot 23 is the current hour. */
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

const CONFIG: AlertConfig = { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true };

const bed = (id: string, o: Partial<Bed> = {}): Bed => ({
  id, name: id.toUpperCase(), width: 2, height: 2, environmentType: "raised_bed", cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [], ...o,
} as unknown as Bed);

const GARDEN = {
  id: "g1", name: "Home", season: "2026", createdAt: "", updatedAt: "",
  beds: [
    bed("b1"), // tomato: high water need → 40 %
    bed("b2", { cells: [{ cellX: 0, cellY: 0, plantId: "lettuce" }] } as Partial<Bed>), // medium → 30 %
    bed("empty", { cells: [] }),
    bed("gh", { name: "Glasshouse", environmentType: "greenhouse" }),
    bed("open", { name: "Open", environmentType: "outdoor_bed" }),
  ],
  site: { objects: [{ id: "so-gh", kind: "greenhouse", name: "" }, { id: "so-pond", kind: "water", name: "Pond" }] },
} as unknown as Garden;

const PLANTS = new Map([
  ["tomato", { id: "tomato", waterNeed: "high" }],
  ["lettuce", { id: "lettuce", waterNeed: "medium" }],
]) as unknown as Map<string, Plant>;

const moisture = (id: string, o: Partial<SensorDto> = {}): SensorDto => ({
  id, source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: `Probe ${id}`, origin: `sensor.${id}`, unit: "%",
  reportsUnchanged: false, silent: false, latest: { value: 50, at: iso(NOW - 5 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 30 * 86_400_000) }, ...o,
});

const airTemp = (id: string, o: Partial<SensorDto> = {}): SensorDto => moisture(id, {
  kind: "temperature", medium: "air", unit: "°C", latest: { value: 12, at: iso(NOW - 5 * 60_000) }, assignment: { gardenId: "g1", bedId: "gh", assignedAt: iso(NOW - 30 * 86_400_000) }, ...o,
});

/** An hourly gauge series: `values[i]` is the minimum of the hour starting at NOW − (23 − i) h; null = no bucket. */
const hourly = (id: string, values: (number | null)[]): SeriesDto => ({
  id, resolution: "hour", valueMode: "gauge",
  points: values.flatMap((v, i) => (v === null ? [] : [[iso(NOW - (values.length - 1 - i) * H), v + 1, v, v + 2, 1]])),
});

function input(sensors: SensorDto[], series: SeriesDto[] = [], config: Partial<AlertConfig> = {}): SensorAlertInput {
  return { sensors, series: new Map(series.map((s) => [s.id, s])), gardens: [GARDEN], plants: PLANTS, config: { ...CONFIG, ...config } };
}

const dry = (inp: SensorAlertInput, nowMs = NOW) => getSensorAlerts(inp, nowMs).filter((a) => a.type === "soil_dry");

describe("soil_dry: thresholds", () => {
  it("the crops set the threshold (high water need → 40 %); danger 10 points below", () => {
    const [a] = dry(input([moisture("m1", { latest: { value: 35, at: iso(NOW - 60_000) } })]));
    expect(a).toMatchObject({ id: "sensor-dry-b1", type: "soil_dry", severity: "warning", titleParams: { bed: "B1" }, descriptionParams: { moisture: 35, dryBelow: 40 }, target: { gardenId: "g1", bedId: "b1" } });
    expect(dry(input([moisture("m1", { latest: { value: 30, at: iso(NOW - 60_000) } })]))[0].severity).toBe("danger");
    expect(dry(input([moisture("m1", { latest: { value: 31, at: iso(NOW - 60_000) } })]))[0].severity).toBe("warning");
  });

  it("the assignment's override wins (both ways); the highest override of several sensors counts", () => {
    const at = iso(NOW - 60_000);
    expect(dry(input([moisture("m1", { latest: { value: 35, at }, assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(0), dryBelowPct: 20 } })]))).toEqual([]);
    expect(dry(input([moisture("m1", { latest: { value: 45, at }, assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(0), dryBelowPct: 50 } })]))[0].descriptionParams?.dryBelow).toBe(50);
    const two = [
      moisture("m1", { latest: { value: 45, at }, assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(0), dryBelowPct: 20 } }),
      moisture("m2", { latest: { value: 60, at }, assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(0), dryBelowPct: 50 } }),
    ];
    expect(dry(input(two))[0].descriptionParams).toMatchObject({ moisture: 45, dryBelow: 50 });
  });

  it("a bed without crops has no threshold and no alert; one alert per bed, the driest fresh sensor decides", () => {
    const at = iso(NOW - 60_000);
    expect(dry(input([moisture("m1", { latest: { value: 5, at }, assignment: { gardenId: "g1", bedId: "empty", assignedAt: iso(0) } })]))).toEqual([]);
    const alerts = dry(input([moisture("m1", { latest: { value: 38, at } }), moisture("m2", { latest: { value: 25, at } }), moisture("m3", { latest: { value: 10, at }, staleAfter: iso(NOW - H) })]));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].descriptionParams?.moisture).toBe(25);
  });
});

describe("soil_dry: hysteresis", () => {
  it("opens below the threshold and closes only at threshold + 5", () => {
    // 40 % threshold: dry at 38, 41 and 44 keep it open, 45 closes it, 42 does not open it again.
    const keepOpen = [50, 50, 38, 41, 44];
    const latestAt = (v: number) => ({ latest: { value: v, at: iso(NOW - 60_000) } });
    const a = dry(input([moisture("m1", latestAt(44))], [hourly("m1", keepOpen)]));
    expect(a).toHaveLength(1);
    expect(a[0].descriptionKey).toBe("alerts.sensorDryRecoveringDesc");
    expect(a[0].descriptionParams).toMatchObject({ moisture: 44, dryBelow: 40, clearAt: 45 });
    expect(dry(input([moisture("m1", latestAt(42))], [hourly("m1", [...keepOpen, 45, 42])]))).toEqual([]);
  });

  it("no flapping: a value swinging around the threshold gives one steady alert hour after hour", () => {
    const swing = [45, 45, 39, 41, 39, 41, 40, 41, 39, 42, 41];
    const states: boolean[] = [];
    for (let k = 2; k < swing.length; k++) {
      const nowMs = NOW - (swing.length - 1 - k) * H;
      const series = hourly("m1", swing.slice(0, k + 1));
      // Re-anchor the series on this moment.
      const shifted: SeriesDto = { ...series, points: series.points.map((p) => [iso(Date.parse(String(p[0])) - (swing.length - 1 - k) * H), ...p.slice(1)]) };
      states.push(dry(input([moisture("m1", { latest: { value: swing[k], at: iso(nowMs - 60_000) } })], [shifted]), nowMs).length === 1);
    }
    expect(states.every(Boolean)).toBe(true);
  });

  it("an interior gap keeps the state: dry at 02:00, nothing 03:00–07:00, 42 % at 08:00 → still open", () => {
    // Slots 0..: hours since NOW−23 h; the gap is in the middle, followed by fresh values.
    const values: (number | null)[] = [50, 50, 35, null, null, null, null, null, 42];
    const a = dry(input([moisture("m1", { latest: { value: 42, at: iso(NOW - 60_000) } })], [hourly("m1", values)]));
    expect(a.map((x) => x.id)).toEqual(["sensor-dry-b1"]);
  });

  it("an interior gap keeps a closed alert closed: recovered, gap, 42 % → no alert", () => {
    const values: (number | null)[] = [35, 46, null, null, null, 42];
    expect(dry(input([moisture("m1", { latest: { value: 42, at: iso(NOW - 60_000) } })], [hourly("m1", values)]))).toEqual([]);
  });

  it("a trailing gap closes it: the series is dry but the current value is past staleAfter (or missing)", () => {
    const series = [hourly("m1", [30, 30, 30])];
    expect(dry(input([moisture("m1", { latest: { value: 30, at: iso(NOW - 26 * H) }, staleAfter: iso(NOW - 2 * H) })], series))).toEqual([]);
    expect(dry(input([moisture("m1", { latest: undefined })], series))).toEqual([]);
    // The same series with a fresh current value is open.
    expect(dry(input([moisture("m1", { latest: { value: 30, at: iso(NOW - 60_000) } })], series))).toHaveLength(1);
  });

  it("a stale value never opens an alert", () => {
    expect(dry(input([moisture("m1", { latest: { value: 5, at: iso(NOW - 30 * H) }, staleAfter: iso(NOW - 6 * H) })]))).toEqual([]);
  });

  it("hours before the sensor came to this bed are ignored", () => {
    const sensor = moisture("m1", { latest: { value: 42, at: iso(NOW - 60_000) }, assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 3 * H) } });
    // Dry elsewhere 5 h ago; here only 42 since: closed.
    expect(dry(input([sensor], [hourly("m1", [10, 10, 42, 42, 42, 42])]))).toEqual([]);
    // The hour it arrived in counts.
    expect(dry(input([sensor], [hourly("m1", [10, 10, 10, 42, 42, 42])]))).toHaveLength(1);
  });

  it("a stale sensor's dry past does not keep the bed dry: only sensors with a current value are replayed", () => {
    // b2: 30 %. A was dry (20 %) until 10 h ago and is stale now; B reads 33 % throughout.
    const on = (id: string, o: Partial<SensorDto>) => moisture(id, { assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(NOW - 30 * 86_400_000) }, ...o });
    const a = on("a", { latest: { value: 20, at: iso(NOW - 10 * H) }, staleAfter: iso(NOW - 2 * H) });
    const b = on("b", { latest: { value: 33, at: iso(NOW - 5 * 60_000) } });
    const series = [hourly("a", [...Array<number>(14).fill(20), ...Array<null>(10).fill(null)]), hourly("b", Array<number>(24).fill(33))];
    expect(dry(input([a, b], series))).toEqual([]);
    expect(dry(input([b], series))).toEqual([]);
  });

  it("several sensors: the lowest per hour is replayed", () => {
    const at = iso(NOW - 60_000);
    const a = dry(input([moisture("m1", { latest: { value: 43, at } }), moisture("m2", { latest: { value: 44, at } })], [hourly("m1", [50, 50, 43]), hourly("m2", [50, 35, 44])]));
    expect(a).toHaveLength(1);
  });

  it("replay(): final state and open-in-window", () => {
    const pts = [10, 1, 5, 12].map((v, i) => ({ t: i, v }));
    expect(replay(pts, (v) => v <= 2, (v) => v >= 4, 3)).toEqual({ open: false, openInWindow: false, lowest: null });
    // Carried open into the window: the episode's lowest point is reported, though it fell before the window.
    expect(replay(pts, (v) => v <= 2, (v) => v >= 6, 3)).toEqual({ open: false, openInWindow: true, lowest: { t: 1, v: 1 } });
    // A span (hourly bucket) reaching into the window counts by itself; the point closing an episode does not.
    expect(replay([{ t: 0, v: 9 }, { t: 2, v: 1, d: 2 }], (v) => v <= 2, (v) => v >= 6, 3).lowest).toEqual({ t: 2, v: 1, d: 2 });
    expect(replay([{ t: 0, v: 1, d: 1 }, { t: 1, v: 9, d: 3 }], (v) => v <= 2, (v) => v >= 6, 3).openInWindow).toBe(false);
    expect(replay(pts, (v) => v <= 2, (v) => v >= 20)).toEqual({ open: true, openInWindow: false, lowest: null });
  });
});

describe("greenhouse_frost_measured", () => {
  const frost = (inp: SensorAlertInput) => getSensorAlerts(inp, NOW).filter((a) => a.type === "greenhouse_frost_measured");

  it("a protected bed: at or below the frost threshold within 12 h, reported with the lowest value and its hour", () => {
    // 05:00-ish (7 h ago) 0.5 °C, warm since.
    const values = [8, 6, 4, 3, 2.5, 1.5, 0.5, 3, 6, 10, 12, 14];
    const [a] = frost(input([airTemp("t1")], [hourly("t1", values)]));
    expect(a).toMatchObject({
      id: "sensor-frost-gh", severity: "warning", titleParams: { name: "Glasshouse" },
      descriptionParams: { measured: 0.5, measuredAt: iso(NOW - 5 * H), threshold: 2 }, target: { gardenId: "g1", bedId: "gh" },
    });
    expect(frost(input([airTemp("t1")], [hourly("t1", [...values.slice(0, 6), -1.5, ...values.slice(7)])]))[0].severity).toBe("danger");
  });

  it("older than 12 h is not reported; hovering near the threshold is one episode (closes 2 °C above)", () => {
    const old = [0, 1, 6, 8, 9, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10];
    expect(frost(input([airTemp("t1")], [hourly("t1", old)]))).toEqual([]);
    // Cold until 13 h ago, then hovering at 3–3.5 °C (never 4): the episode stays open into the window.
    const hover = [1, 3, 3.5, 3, 3.5, 3, 3, 3.5, 3, 3, 3.5, 3, 3, 3.5];
    expect(frost(input([airTemp("t1", { latest: { value: 3, at: iso(NOW - 60_000) } })], [hourly("t1", hover)]))).toHaveLength(1);
  });

  it("an episode in the hour straddling the 12 h window start is reported with its own low, not the warm value after it", () => {
    // Half an hour past a full hour: the window starts at NOW − 11.5 h, so the bucket of NOW − 12 h (−1 °C, open since NOW − 16 h) reaches into it.
    const now = NOW + 30 * 60_000;
    const values = Array.from({ length: 24 }, (_, i) => { const ago = 23 - i; return ago >= 12 && ago <= 16 ? -1 : ago < 12 ? 5 : 10; });
    const alerts = getSensorAlerts(input([airTemp("t1", { latest: { value: 8, at: iso(now - 5 * 60_000) } })], [hourly("t1", values)]), now).filter((a) => a.type === "greenhouse_frost_measured");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: "danger", descriptionParams: { measured: -1, measuredAt: iso(NOW - 12 * H) } });
    // The straddling hour alone (nothing after it, the current value stale) is still in the window.
    const lastBucket = Array.from({ length: 24 }, (_, i) => (23 - i === 12 ? -1 : 23 - i > 12 ? 10 : null));
    const stale = airTemp("t1", { latest: { value: -1, at: iso(NOW - 12 * H) }, staleAfter: iso(NOW - 6 * H) });
    expect(getSensorAlerts(input([stale], [hourly("t1", lastBucket)]), now).filter((a) => a.type === "greenhouse_frost_measured")).toHaveLength(1);
    // An episode that ended before the window (the straddling hour was clear throughout) is not reported.
    const ended = Array.from({ length: 24 }, (_, i) => (23 - i === 13 ? -1 : 23 - i <= 12 ? 5 : 10));
    expect(getSensorAlerts(input([airTemp("t1", { latest: { value: 8, at: iso(now - 5 * 60_000) } })], [hourly("t1", ended)]), now).filter((a) => a.type === "greenhouse_frost_measured")).toEqual([]);
    // The key values count the straddling hour too.
    const [facts] = getSensorFacts(input([airTemp("t1", { latest: { value: 8, at: iso(now - 5 * 60_000) } })], [hourly("t1", values)]), now);
    expect(facts.greenhouses[0].min12h).toBe(-1);
  });

  it("a greenhouse on the map (unnamed: the UI names the kind); not soil temperature, not an open bed, not with greenhouse alerts off", () => {
    const cold = [hourly("t1", [1, 1, 1])];
    const site = airTemp("t1", { assignment: { gardenId: "g1", siteObjectId: "so-gh", assignedAt: iso(0) } });
    expect(frost(input([site], cold))[0]).toMatchObject({ id: "sensor-frost-so-gh", titleParams: { name: "", siteKind: "greenhouse" }, target: { siteObjectId: "so-gh" } });
    expect(frost(input([airTemp("t1", { medium: "soil" })], cold))).toEqual([]);
    expect(frost(input([airTemp("t1", { assignment: { gardenId: "g1", bedId: "open", assignedAt: iso(0) } })], cold))).toEqual([]);
    expect(frost(input([airTemp("t1")], cold, { greenhouseAlerts: false }))).toEqual([]);
  });

  it("an on-change value read 14 h ago that still stands (not stale) counts in the 12 h window", () => {
    const standing = airTemp("t1", { latest: { value: -1, at: iso(NOW - 14 * H) }, staleAfter: iso(NOW + 10 * H) });
    expect(frost(input([standing]))[0]).toMatchObject({ severity: "danger", descriptionParams: { measured: -1, measuredAt: iso(NOW - 14 * H) } });
  });

  it("a stale current value does not count; the measured hours still do", () => {
    expect(frost(input([airTemp("t1", { latest: { value: -3, at: iso(NOW - 30 * H) }, staleAfter: iso(NOW - 6 * H) })]))).toEqual([]);
  });
});

describe("sensor_silent and low battery", () => {
  it("the server's verdict of an assigned sensor; a battery at 10 % or below as the same alert", () => {
    const alerts = getSensorAlerts(input([
      moisture("m1", { silent: true, lastSeenAt: iso(NOW - 40 * H) }),
      moisture("m2", { battery: { value: 8, at: iso(NOW) }, assignment: { gardenId: "g1", siteObjectId: "so-pond", assignedAt: iso(0) } }),
      moisture("m3", { battery: { value: 11, at: iso(NOW) } }),
    ]), NOW).filter((a) => a.type === "sensor_silent");
    expect(alerts).toEqual([
      expect.objectContaining({ id: "sensor-silent-m1", severity: "info", titleKey: "alerts.sensorSilentTitle", descriptionParams: { name: "Probe m1", place: "B1", lastSeen: iso(NOW - 40 * H) } }),
      expect.objectContaining({ id: "sensor-silent-m2", titleKey: "alerts.sensorBatteryTitle", descriptionParams: { name: "Probe m2", place: "Pond", battery: 8 } }),
    ]);
  });

  it("only assigned sensors in use whose place exists here", () => {
    const silent = { silent: true };
    expect(getSensorAlerts(input([
      moisture("a", { ...silent, assignment: undefined }),
      moisture("b", { ...silent, status: "ignored" }),
      moisture("c", { ...silent, assignment: { gardenId: "g1", bedId: "gone", assignedAt: iso(0) } }),
    ]), NOW)).toEqual([]);
  });
});

describe("switch, ids, grouping", () => {
  it("alerts.sensorAlerts: off only when false (missing on older data = on)", () => {
    const s = [moisture("m1", { silent: true })];
    expect(getSensorAlerts(input(s, [], { sensorAlerts: false }), NOW)).toEqual([]);
    expect(getSensorAlerts(input(s, [], { sensorAlerts: undefined }), NOW)).toHaveLength(1);
    expect(sensorAlertsOn({})).toBe(true);
  });

  it("deterministic: the same condition gives the same alerts on every device, whatever order the lists come in", () => {
    const sensors = [
      moisture("m1", { latest: { value: 30, at: iso(NOW - 60_000) } }),
      airTemp("t1"),
      moisture("m9", { silent: true, assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
    ];
    const series = [hourly("m1", [50, 30]), hourly("t1", [5, 1, 4])];
    const a = getSensorAlerts(input(sensors, series), NOW);
    const b = getSensorAlerts(input(sensors.toReversed(), series.toReversed()), NOW);
    const byId = (x: typeof a) => [...x].sort((p, q) => p.id.localeCompare(q.id));
    expect(byId(b)).toEqual(byId(a));
    expect(a.map((x) => x.id).sort()).toEqual(["sensor-dry-b1", "sensor-frost-gh", "sensor-silent-m9"]);
  });

  it("each sensor alert is its own card (never folded by type)", () => {
    const at = iso(NOW - 60_000);
    const alerts = getSensorAlerts(input([
      moisture("m1", { latest: { value: 20, at } }),
      moisture("m2", { latest: { value: 10, at }, assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
    ]), NOW);
    const groups = groupAlerts(alerts);
    expect(groups.map((g) => g.id)).toEqual(["sensor-dry-b1", "sensor-dry-b2"]);
    expect(groups.every((g) => g.alerts.length === 1)).toBe(true);
  });

  it("alertSeriesIds: assigned moisture on beds, greenhouse air temperature, whole-garden rain; sorted", () => {
    const rain = moisture("r1", { kind: "rain", valueMode: "counter", unit: "mm", assignment: { gardenId: "g1", assignedAt: iso(0) } });
    const ids = alertSeriesIds([airTemp("t1"), moisture("m2"), rain, moisture("x", { assignment: undefined }), airTemp("t2", { medium: "soil" })], [GARDEN]);
    expect(ids).toEqual(["m2", "r1", "t1"]);
  });
});

describe("the sensor card's facts", () => {
  it("no-data lines for beds without a fresh moisture value, with the hours since the newest one", () => {
    const gaps = getMoistureGaps(input([
      moisture("m1", { latest: { value: 30, at: iso(NOW - 26 * H - 10 * 60_000) }, staleAfter: iso(NOW - 2 * H) }),
      moisture("m2", { latest: undefined, assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
      moisture("m3", { assignment: { gardenId: "g1", bedId: "gh", assignedAt: iso(0) } }),
    ]), NOW);
    expect(gaps).toEqual([{ gardenId: "g1", bedId: "b1", bed: "B1", hours: 26 }, { gardenId: "g1", bedId: "b2", bed: "B2" }]);
  });

  it("a bed whose sensors all have their silent alert gets no line (unless sensor alerts are off)", () => {
    const s = [moisture("m1", { silent: true, latest: { value: 30, at: iso(NOW - 40 * H) }, staleAfter: iso(NOW - 16 * H) })];
    expect(getMoistureGaps(input(s), NOW)).toEqual([]);
    expect(getMoistureGaps(input(s, [], { sensorAlerts: false }), NOW)).toHaveLength(1);
  });

  it("driest bed, greenhouse now and 12 h low, rain since local midnight and over 24 h", () => {
    const midnight = new Date(NOW);
    midnight.setHours(0, 0, 0, 0);
    const m = midnight.getTime();
    const rain: SeriesDto = { id: "r1", resolution: "hour", valueMode: "counter", points: [[iso(NOW - 30 * H), 9], [iso(m - H), 4], [iso(m), 1.2], [iso(NOW), 0.5]] };
    const facts = getSensorFacts(input([
      moisture("m1", { latest: { value: 33, at: iso(NOW - 60_000) } }),
      moisture("m2", { latest: { value: 28, at: iso(NOW - 120_000) }, assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
      moisture("m3", { latest: { value: 5, at: iso(NOW - 40 * H) }, staleAfter: iso(NOW - H), assignment: { gardenId: "g1", bedId: "gh", assignedAt: iso(0) } }),
      airTemp("t1"),
      moisture("r1", { kind: "rain", valueMode: "counter", unit: "mm", assignment: { gardenId: "g1", assignedAt: iso(0) } }),
    ], [hourly("t1", [3, 1.5, 8]), rain]), NOW);
    expect(facts).toEqual([{
      gardenId: "g1", garden: "Home",
      driest: { bedId: "b2", bed: "B2", value: 28, at: iso(NOW - 120_000), dryBelow: 30 },
      greenhouses: [{ key: "gh", gardenId: "g1", bedId: "gh", name: "Glasshouse", now: { value: 12, at: iso(NOW - 5 * 60_000) }, min12h: 1.5 }],
      rainToday: 1.7,
      // The last 24 hourly buckets (the watering advice, PR 6): the hour 30 h ago is out.
      rain24h: 5.7,
    }]);
  });
});

describe("rain over 24 h", () => {
  it("exactly the 24 latest hourly buckets, also between full hours", () => {
    const now = NOW + 40 * 60_000; // 12:40: the buckets 13:00 yesterday … 12:00 today
    const hour = Math.floor(now / H) * H;
    const points: SeriesDto["points"] = [[iso(hour - 24 * H), 9], ...Array.from({ length: 24 }, (_, i) => [iso(hour - i * H), 0.5] as [string, number])];
    const facts = getSensorFacts(input([
      moisture("r1", { kind: "rain", valueMode: "counter", unit: "mm", latest: { value: 0, at: iso(now - 60_000) }, staleAfter: iso(now + H), assignment: { gardenId: "g1", assignedAt: iso(0) } }),
    ], [{ id: "r1", resolution: "hour", valueMode: "counter", points }]), now);
    expect(facts[0].rain24h).toBe(12);
  });
});

describe("irrigation runs (§8, §10.2)", () => {
  const valve = (id: string, o: Partial<SensorDto> = {}): SensorDto => moisture(id, {
    kind: "valve", unit: "", name: `Valve ${id}`, latest: { value: 0, at: iso(NOW - 60 * 60_000) }, staleAfter: undefined, ...o,
  });
  const run = (sensorId: string, startMin: number, endMin: number | null, o: Partial<IrrigationRunDto> = {}): IrrigationRunDto => ({
    sensorId, started: iso(NOW - startMin * 60_000), ...(endMin === null ? {} : { ended: iso(NOW - endMin * 60_000) }), outcome: endMin === null ? "running" : "ok", ...o,
  });
  const withRuns = (sensors: SensorDto[], runs: IrrigationRunDto[]): SensorAlertInput => ({ ...input(sensors), runs });
  const ofType = (inp: SensorAlertInput, type: string, nowMs = NOW) => getSensorAlerts(inp, nowMs).filter((a) => a.type === type);

  it("a failed run in the last 24 h is irrigation_failed (danger), one per run, with a deterministic id", () => {
    const runs = [
      run("v1", 30, 25, { outcome: "no_flow" }),
      run("v1", 600, 590, { outcome: "offline" }),
      run("v1", 25 * 60, 24.5 * 60, { outcome: "no_flow" }), // older than 24 h
    ];
    const alerts = ofType(withRuns([valve("v1")], runs), "irrigation_failed");
    expect(alerts.map((a) => [a.id, a.severity, a.descriptionKey])).toEqual([
      [`sensor-run-v1-${runs[0].started}`, "danger", "alerts.irrigationNoFlowDesc"],
      [`sensor-run-v1-${runs[1].started}`, "danger", "alerts.irrigationOfflineDesc"],
    ]);
    expect(alerts[0]).toMatchObject({ titleParams: { place: "B1" }, descriptionParams: { name: "Valve v1", started: runs[0].started, ended: runs[0].ended, durationS: 300 }, target: { gardenId: "g1", bedId: "b1", sensorId: "v1" } });
  });

  it("too_long names the limit; a running one has no end yet", () => {
    const [open] = ofType(withRuns([valve("v1")], [run("v1", 5 * 60, null, { outcome: "too_long", liters: 900 })]), "irrigation_failed");
    expect(open).toMatchObject({ descriptionKey: "alerts.irrigationTooLongDesc", descriptionParams: { limitS: 4 * 3600, durationS: 5 * 3600, liters: 900 } });
    expect(open.descriptionParams).not.toHaveProperty("ended");
    const [ended] = ofType(withRuns([valve("v1")], [run("v1", 6 * 60, 60, { outcome: "too_long" })]), "irrigation_failed");
    expect(ended.descriptionKey).toBe("alerts.irrigationTooLongEndedDesc");
  });

  it("irrigation_done is the last ok run of today per valve (info), with or without liters", () => {
    const runs = [run("v1", 30, 5, { liters: 42 }), run("v1", 120, 100, { liters: 30 }), run("v1", 50, 45, { outcome: "no_flow" })];
    const done = ofType(withRuns([valve("v1")], runs), "irrigation_done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ severity: "info", descriptionKey: "alerts.irrigationDoneDesc", descriptionParams: { liters: 42, durationS: 25 * 60 } });
    expect(done[0].id).toMatch(/^sensor-run-v1-\d{4}-\d{2}-\d{2}$/);
    expect(ofType(withRuns([valve("v1")], [run("v1", 30, 5)]), "irrigation_done")[0].descriptionKey).toBe("alerts.irrigationDoneDescNoLiters");
    // A running run is not done yet; a run of yesterday is not today's.
    expect(ofType(withRuns([valve("v1")], [run("v1", 10, null)]), "irrigation_done")).toEqual([]);
    expect(ofType(withRuns([valve("v1")], [run("v1", 30 * 60, 29 * 60)]), "irrigation_done")).toEqual([]);
  });

  it("runs of an unassigned valve or another sensor, and no runs at all, give no alert; the master switch silences them", () => {
    const failed = [run("v1", 30, 25, { outcome: "no_flow" })];
    expect(getSensorAlerts(withRuns([valve("v1", { assignment: undefined })], failed), NOW)).toEqual([]);
    expect(getSensorAlerts(withRuns([valve("v2")], failed), NOW)).toEqual([]);
    expect(getSensorAlerts(input([valve("v1")]), NOW)).toEqual([]);
    expect(getSensorAlerts({ ...withRuns([valve("v1")], failed), config: { ...CONFIG, sensorAlerts: false } }, NOW)).toEqual([]);
  });

  it("an unnamed map object is named by its kind", () => {
    const v = valve("v1", { assignment: { gardenId: "g1", siteObjectId: "so-gh", assignedAt: iso(0) } });
    const [a] = ofType(withRuns([v], [run("v1", 30, 25, { outcome: "offline" })]), "irrigation_failed");
    expect(a.titleParams).toEqual({ place: "", siteKind: "greenhouse" });
  });

  describe("a dry bed and its irrigation", () => {
    const dryProbe = moisture("m1", { latest: { value: 20, at: iso(NOW - 60_000) } });
    const dryWith = (runs: IrrigationRunDto[], nowMs = NOW, v = valve("v1")) => dry(withRuns([dryProbe, v], runs), nowMs)[0];

    it("a running run holds the water task; the alert stays (it closes with the moisture)", () => {
      const a = dryWith([run("v1", 10, null, { liters: 12 })]);
      expect(a.id).toBe("sensor-dry-b1");
      expect(a.irrigation).toEqual({ state: "running", started: iso(NOW - 10 * 60_000), liters: 12, holdsTask: true });
      // "Water today" would contradict the irrigation line.
      expect(a.descriptionKey).toBe("alerts.sensorDryWateredDesc");
      expect(dryWith([run("v1", 200, 180)]).descriptionKey).toBe("alerts.sensorDryDesc");
    });

    it(`a run done today holds the task for ${IRRIGATION_SETTLE_HOURS} h after it ended, then says it watered without holding`, () => {
      expect(dryWith([run("v1", 60, 30, { liters: 42 })]).irrigation).toEqual({ state: "done", started: iso(NOW - 60 * 60_000), ended: iso(NOW - 30 * 60_000), liters: 42, holdsTask: true });
      expect(dryWith([run("v1", 200, 180)]).irrigation).toMatchObject({ state: "done", holdsTask: false });
    });

    it("a failed run without water, yesterday's run, another bed's valve: no irrigation", () => {
      expect(dryWith([run("v1", 30, 25, { outcome: "no_flow" })]).irrigation).toBeUndefined();
      expect(dryWith([run("v1", 30, 25, { outcome: "offline" })]).irrigation).toBeUndefined();
      expect(dryWith([run("v1", 30 * 60, 29 * 60)]).irrigation).toBeUndefined();
      expect(dryWith([run("v1", 10, null)], NOW, valve("v1", { assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } })).irrigation).toBeUndefined();
    });

    it("across midnight: a run that ended at 23:30 still holds the task at 00:15, as an earlier run (not today's)", () => {
      const at = new Date(NOW);
      const night = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, 0, 15).getTime();
      const ended = new Date(at.getFullYear(), at.getMonth(), at.getDate(), 23, 30).getTime();
      const probe = moisture("m1", { latest: { value: 20, at: iso(night - 60_000) }, staleAfter: iso(night + 20 * H) });
      const r: IrrigationRunDto = { sensorId: "v1", started: iso(ended - 25 * 60_000), ended: iso(ended), liters: 40, outcome: "ok" };
      const [a] = dry(withRuns([probe, valve("v1")], [r]), night);
      expect(a.irrigation).toEqual({ state: "earlier", started: r.started, ended: r.ended, liters: 40, holdsTask: true });
      // Past the settle hours yesterday's run is no longer the bed's irrigation.
      expect(dry(withRuns([probe, valve("v1")], [r]), ended + IRRIGATION_SETTLE_HOURS * H)[0].irrigation).toBeUndefined();
    });

    it("a valve open too long still waters (holds the task)", () => {
      expect(dryWith([run("v1", 5 * 60, null, { outcome: "too_long" })]).irrigation).toMatchObject({ state: "running", holdsTask: true });
    });
  });
});
