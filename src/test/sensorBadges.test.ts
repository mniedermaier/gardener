/**
 * Sensor badges on the property map (docs/design/iot.md §9.3, PR 6): one
 * badge per place, the alert's group first, dismissed alerts not tinting,
 * whole-garden sensors in the legend, and placement: priority, collapse on
 * overlap, the bed-name zoom threshold.
 */
import { describe, expect, it } from "vitest";
import { badgeWidth, placeBadges, sensorBadges, type BadgeCandidate } from "@/lib/sensorBadges";
import { placementScale } from "@/components/site/SensorBadges";
import { bucketScale, zoomBucket } from "@/components/site/renderProbe";
import { MAP_NAME_MIN_PX } from "@/lib/site";
import type { WeatherAlert } from "@/lib/weatherAlerts";
import type { Garden } from "@/types/garden";
import type { SensorDto } from "@/types/sensor";

const H = 3_600_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

const GARDEN = {
  id: "g1", name: "Home", beds: [{ id: "b1", name: "B1", cells: [] }, { id: "b2", name: "B2", cells: [] }],
  site: { objects: [{ id: "so-gh", kind: "greenhouse", name: "Glass" }] },
} as unknown as Garden;

const sensor = (id: string, o: Partial<SensorDto> = {}): SensorDto => ({
  id, source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: `Probe ${id}`, origin: `sensor.${id}`, unit: "%",
  reportsUnchanged: false, silent: false, latest: { value: 40, at: iso(NOW - 5 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 30 * 86_400_000) }, ...o,
});

const alert = (o: Partial<WeatherAlert>): WeatherAlert => ({
  id: "a", type: "soil_dry", severity: "warning", titleKey: "t", descriptionKey: "d", ...o,
} as WeatherAlert);

const badges = (sensors: SensorDto[], alerts: WeatherAlert[] = []) => sensorBadges({ sensors, gardens: [GARDEN], gardenId: "g1", alerts, nowMs: NOW });

describe("sensorBadges", () => {
  it("one badge per place, moisture first, the others counted", () => {
    const { places } = badges([
      sensor("m1"),
      sensor("t1", { kind: "temperature", medium: "soil", unit: "°C", latest: { value: 14, at: iso(NOW - 60_000) } }),
      sensor("m2", { assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
    ]);
    expect(places.map((b) => [b.key, b.kind, b.more])).toEqual([["b1", "soil_moisture", 1], ["b2", "soil_moisture", 0]]);
    expect(places[0].sensorIds).toEqual(["m1"]);
  });

  it("an open warning picks its sensor's group, tints the badge and ranks it first", () => {
    const sensors = [
      sensor("m1"),
      sensor("gt", { kind: "temperature", medium: "air", unit: "°C", latest: { value: 1, at: iso(NOW - 60_000) }, assignment: { gardenId: "g1", siteObjectId: "so-gh", assignedAt: iso(0) } }),
    ];
    const frost = alert({ id: "sensor-frost-so-gh", type: "greenhouse_frost_measured", severity: "danger", target: { gardenId: "g1", siteObjectId: "so-gh", sensorId: "gt" } });
    const { places } = badges(sensors, [frost]);
    expect(places[0]).toMatchObject({ key: "so-gh", kind: "temperature", alert: frost });
    expect(places[0].rank).toBeLessThan(places[1].rank);
  });

  it("info alerts and dismissed ones (not passed in) leave the badge plain", () => {
    const info = alert({ id: "sensor-run-x", type: "irrigation_done", severity: "info", target: { gardenId: "g1", bedId: "b1" } });
    expect(badges([sensor("m1")], [info]).places[0].alert).toBeUndefined();
    expect(badges([sensor("m1")], []).places[0].alert).toBeUndefined();
  });

  it("a stale lead is marked stale; counters get no badge; whole-garden sensors go to the legend", () => {
    const { places, garden } = badges([
      sensor("m1", { staleAfter: iso(NOW - H) }),
      sensor("rain", { kind: "rain", valueMode: "counter", unit: "mm", assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(0) } }),
      sensor("air", { kind: "temperature", medium: "air", unit: "°C", assignment: { gardenId: "g1", assignedAt: iso(0) } }),
    ]);
    expect(places.map((b) => [b.key, b.stale])).toEqual([["b1", true]]);
    expect(garden.map((b) => b.kind)).toEqual(["temperature"]);
  });

  it("sensors of other gardens, unassigned or of a deleted bed are left out", () => {
    const { places } = badges([
      sensor("x1", { assignment: { gardenId: "g2", bedId: "b1", assignedAt: iso(0) } }),
      sensor("x2", { assignment: undefined }),
      sensor("x3", { assignment: { gardenId: "g1", bedId: "gone", assignedAt: iso(0) } }),
      sensor("x4", { status: "pending" }),
    ]);
    expect(places).toEqual([]);
  });
});

describe("placeBadges", () => {
  const box = (x: number, y: number, w = 200, h = 100) => ({ x, y, width: w, height: h });
  const cand = (key: string, b: BadgeCandidate["box"], o: Partial<BadgeCandidate> = {}): BadgeCandidate => ({ key, rank: 2, alert: false, box: b, width: 60, ...o });

  it("places each badge above its place's top centre", () => {
    const { placed, hidden } = placeBadges([cand("a", box(0, 100)), cand("b", box(400, 100))], 1);
    expect(placed).toEqual([{ key: "a", x: 100, y: 100, width: 60 }, { key: "b", x: 500, y: 100, width: 60 }]);
    expect(hidden).toEqual([]);
  });

  it("where two would overlap, the higher priority stays and the other collapses", () => {
    const { placed, hidden } = placeBadges([cand("plain", box(0, 100)), cand("warn", box(30, 100), { rank: 1, alert: true })], 1);
    expect(placed.map((p) => p.key)).toEqual(["warn"]);
    expect(hidden).toEqual(["plain"]);
  });

  it("zoomed out below the bed-name size only alerts stay", () => {
    const tiny = [cand("plain", box(0, 100, 100)), cand("warn", box(1000, 100, 100), { rank: 1, alert: true })];
    // 100 cm at 0.1 px/cm = 10 px < MAP_NAME_MIN_PX.
    const out = placeBadges(tiny, 0.1);
    expect(out.placed.map((p) => p.key)).toEqual(["warn"]);
    expect(out.hidden).toEqual(["plain"]);
    expect(placeBadges(tiny, 1).placed).toHaveLength(2);
  });

  it("badges placed for a zoom bucket stay apart at every scale of that bucket", () => {
    // 64 cm apart, 60 px wide: apart at the bucket's centre (1 px/cm), overlapping at its low end (0.84).
    const near = [cand("a", box(0, 100, 64)), cand("b", box(64, 100, 64))];
    const bucket = zoomBucket(0.86);
    expect(bucket === zoomBucket(1)).toBe(true);
    const { placed } = placeBadges(near, placementScale(bucket), [], bucketScale(bucket));
    for (const scale of [0.85, 0.9, 1, 1.1, 1.18]) {
      expect(zoomBucket(scale) === bucket).toBe(true);
      const xs = placed.map((p) => p.x * scale).sort((x, y) => x - y);
      for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(60);
    }
    expect(placed).toHaveLength(1);
    // Farther apart they both stay.
    expect(placeBadges([cand("a", box(0, 100, 80)), cand("b", box(80, 100, 80))], placementScale(bucket)).placed).toHaveLength(2);
  });

  it("the bed-name rule uses the bucket's own scale, not the placement one", () => {
    // Just over the bed-name size at the bucket's scale, under it at the placement scale: still shown.
    const w = MAP_NAME_MIN_PX + 1;
    const out = placeBadges([cand("a", box(0, 100, w))], placementScale(0), [], bucketScale(0));
    expect(out.placed).toHaveLength(1);
  });

  it("keeps off obstacles (bed names) in screen px", () => {
    const { hidden } = placeBadges([cand("a", box(0, 100))], 1, [{ x: 90, y: 80, width: 40, height: 16 }]);
    expect(hidden).toEqual(["a"]);
  });

  it("estimates the width from the text and the +n count", () => {
    expect(badgeWidth("23 %", 0)).toBeLessThan(badgeWidth("23 %", 2));
    expect(badgeWidth("12,5 °C", 0)).toBeGreaterThan(badgeWidth("5 %", 0));
  });
});
