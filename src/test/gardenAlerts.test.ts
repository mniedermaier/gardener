/**
 * Forecast and sensor alerts together (docs/design/iot.md §10.3, §10.4, PR 3):
 * a measured greenhouse frost folds into the forecast's cold warning of the
 * same bed only while the forecast card renders; "Not today" for grouped and
 * merged cards stores every member id, and a new member shows the card again;
 * the device-local `alertsDismissed` store field (pruned, not synced, not
 * exported) and the `!== false` default of `alerts.sensorAlerts`.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mergeMeasuredFrost } from "@/lib/sensorAlerts";
import { alertMemberIds, detectFrostAlerts, groupAlerts, isCardDismissed, type WeatherAlert } from "@/lib/weatherAlerts";
import { nextAlertsDismissed } from "@/store/settingsSlice";
import { useStore } from "@/store";
import { buildPayload } from "@/hooks/useBackendSync";
import { buildExportData } from "@/lib/dataExport";
import { toISODate } from "@/lib/format";
import type { WeatherForecastItem } from "@/types/weather";

const forecastCold = (bedId: string, severity: WeatherAlert["severity"] = "warning"): WeatherAlert => ({
  id: `gh-cold-${bedId}`, type: "greenhouse_cold", severity, titleKey: "alerts.greenhouseColdTitle", descriptionKey: "alerts.greenhouseColdDesc",
  titleParams: { name: bedId }, descriptionParams: { name: bedId, temp: 3, outside: 2, min: 5, date: "2026-10-10", count: 1, buffer: 1 }, date: "2026-10-10",
});

const measured = (o: Partial<WeatherAlert> & { target: NonNullable<WeatherAlert["target"]> }, severity: WeatherAlert["severity"] = "danger"): WeatherAlert => ({
  id: `sensor-frost-${o.target.bedId ?? o.target.siteObjectId}`, type: "greenhouse_frost_measured", severity, titleKey: "alerts.sensorFrostTitle", descriptionKey: "alerts.sensorFrostDesc",
  titleParams: { name: "GH" }, descriptionParams: { name: "GH", measured: -0.4, measuredAt: "2026-10-09T03:00:00.000Z", threshold: 2 }, ...o,
});

describe("mergeMeasuredFrost", () => {
  it("weather ready: one card per bed, the forecast's text plus the measured value, the higher severity, the measured id among its members", () => {
    const { weather, sensor } = mergeMeasuredFrost([forecastCold("gh")], [measured({ target: { gardenId: "g1", bedId: "gh" } })], true);
    expect(sensor).toEqual([]);
    expect(weather).toHaveLength(1);
    expect(weather[0]).toMatchObject({
      id: "gh-cold-gh", type: "greenhouse_cold", severity: "danger", titleKey: "alerts.greenhouseColdTitle",
      descriptionParams: { name: "gh", temp: 3, measured: -0.4, measuredAt: "2026-10-09T03:00:00.000Z" }, mergedIds: ["sensor-frost-gh"],
    });
    expect(alertMemberIds(weather)).toEqual(["gh-cold-gh", "sensor-frost-gh"]);
    // The forecast's severity stays when it is the higher one.
    expect(mergeMeasuredFrost([forecastCold("gh", "danger")], [measured({ target: { gardenId: "g1", bedId: "gh" } }, "warning")], true).weather[0].severity).toBe("danger");
  });

  it("weather unconfigured, failing or loading (no forecast card): the measured frost stays a sensor alert", () => {
    const m = measured({ target: { gardenId: "g1", bedId: "gh" } });
    const { weather, sensor } = mergeMeasuredFrost([forecastCold("gh")], [m], false);
    expect(sensor).toEqual([m]);
    expect(weather[0].mergedIds).toBeUndefined();
  });

  it("no forecast warning for that bed, or a greenhouse on the map: stands alone; the forecast is never dropped", () => {
    const other = measured({ target: { gardenId: "g1", bedId: "gh2" } });
    const site = measured({ target: { gardenId: "g1", siteObjectId: "so-gh" } });
    const { weather, sensor } = mergeMeasuredFrost([forecastCold("gh")], [other, site], true);
    expect(sensor).toEqual([other, site]);
    expect(weather).toEqual([forecastCold("gh")]);
  });
});

describe("Not today: grouped and merged cards", () => {
  const TODAY = "2026-10-09";
  const night = (date: string, tempMin: number): WeatherForecastItem => ({ date, tempMin, tempMax: 8, description: "", icon: "01n", precipitation: 0 });

  it("a 3-night frost card stores 3 ids; a 4th night in the forecast shows the card again", () => {
    const three = detectFrostAlerts([night("2026-10-09", 1), night("2026-10-10", 0), night("2026-10-11", -1)], 2);
    const [card] = groupAlerts(three);
    const ids = alertMemberIds(card.alerts);
    expect(ids).toEqual(["frost-2026-10-09", "frost-2026-10-10", "frost-2026-10-11"]);
    const dismissed = nextAlertsDismissed({}, ids, TODAY, TODAY);
    expect(isCardDismissed(dismissed, TODAY, card.alerts)).toBe(true);

    const four = detectFrostAlerts([night("2026-10-09", 1), night("2026-10-10", 0), night("2026-10-11", -1), night("2026-10-12", -2)], 2);
    expect(isCardDismissed(dismissed, TODAY, groupAlerts(four)[0].alerts)).toBe(false);
    // Tomorrow the same three are back as well.
    expect(isCardDismissed(dismissed, "2026-10-10", card.alerts)).toBe(false);
  });

  it("a merged card shows again when the measured member joins after the dismissal", () => {
    const before = mergeMeasuredFrost([forecastCold("gh")], [], true).weather;
    const dismissed = nextAlertsDismissed({}, alertMemberIds(before), TODAY, TODAY);
    expect(isCardDismissed(dismissed, TODAY, before)).toBe(true);
    const after = mergeMeasuredFrost([forecastCold("gh")], [measured({ target: { gardenId: "g1", bedId: "gh" } })], true).weather;
    expect(isCardDismissed(dismissed, TODAY, after)).toBe(false);
    // Dismissed again: both ids stored, hidden.
    expect(isCardDismissed(nextAlertsDismissed(dismissed, alertMemberIds(after), TODAY, TODAY), TODAY, after)).toBe(true);
  });

  it("a sensor alert and a weather alert alike; an empty card is never 'dismissed'", () => {
    const dismissed = nextAlertsDismissed({}, ["sensor-dry-b1"], TODAY, TODAY);
    expect(isCardDismissed(dismissed, TODAY, [{ id: "sensor-dry-b1" }])).toBe(true);
    expect(isCardDismissed(dismissed, TODAY, [{ id: "sensor-dry-b2" }])).toBe(false);
    expect(isCardDismissed(dismissed, TODAY, [])).toBe(false);
  });

  it("nextAlertsDismissed prunes entries older than 7 days and undoes with null", () => {
    const old = { "frost-a": "2026-10-01", "frost-b": "2026-10-02", "frost-c": TODAY };
    expect(nextAlertsDismissed(old, ["x"], TODAY, TODAY)).toEqual({ "frost-b": "2026-10-02", "frost-c": TODAY, x: TODAY });
    expect(nextAlertsDismissed({ x: TODAY, y: TODAY }, ["x"], null, TODAY)).toEqual({ y: TODAY });
  });
});

describe("store: alertsDismissed and alerts.sensorAlerts", () => {
  beforeEach(() => {
    useStore.setState({ alertsDismissed: {} });
  });

  it("dismissAlerts writes today's day for every id; undo removes them", () => {
    const today = toISODate(new Date());
    useStore.getState().dismissAlerts(["frost-1", "gh-cold-gh", "sensor-frost-gh"], today);
    expect(useStore.getState().alertsDismissed).toEqual({ "frost-1": today, "gh-cold-gh": today, "sensor-frost-gh": today });
    useStore.getState().dismissAlerts(["frost-1"], null);
    expect(Object.keys(useStore.getState().alertsDismissed)).toEqual(["gh-cold-gh", "sensor-frost-gh"]);
  });

  it("is persisted on the device but neither synced nor exported", () => {
    useStore.getState().dismissAlerts(["frost-1"], "2026-10-09");
    const persisted = JSON.parse(localStorage.getItem("gardener-storage") ?? "{}") as { state?: Record<string, unknown> };
    expect(persisted.state?.alertsDismissed).toEqual({ "frost-1": "2026-10-09" });
    expect(JSON.stringify(buildPayload())).not.toContain("alertsDismissed");
    expect(JSON.stringify(buildExportData())).not.toContain("alertsDismissed");
  });

  it("alerts.sensorAlerts is synced and exported with alerts; a missing key (older data) stays undefined and reads as on", () => {
    useStore.getState().setAlerts({ sensorAlerts: false });
    expect((buildPayload().settings as { alerts: { sensorAlerts?: boolean } }).alerts.sensorAlerts).toBe(false);
    expect(buildExportData().data.settings.alerts.sensorAlerts).toBe(false);
    const { sensorAlerts: _drop, ...older } = useStore.getState().alerts;
    useStore.setState({ alerts: older });
    expect(useStore.getState().alerts.sensorAlerts).toBeUndefined();
  });
});
