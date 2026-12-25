/**
 * SensorDetail across polls (docs/design/iot.md §9.4, PR 6 review): a poll
 * that brings nothing new re-renders the dialog's body (the ages), never the
 * memoised chart; and the sensor list keeps the same object when the answer
 * is unchanged (structural sharing).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, render, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { memo, type ComponentType } from "react";
import { useStore } from "@/store";
import { BedSensorStrip } from "@/components/planner/BedSensorStrip";
import { fetchSensors, getSensorEntry, resetSensors, unassignSensor } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { SensorDto, SensorListDto } from "@/types/sensor";

const renders = vi.hoisted(() => ({ chart: 0 }));
vi.mock("@/components/ui/charts", async (orig) => {
  const mod = await orig<typeof import("@/components/ui/charts")>();
  // The same shallow memo as the real one, counting when its body would run.
  const spy = <P extends object>(C: ComponentType<P>) => memo((p: P) => { renders.chart++; return <C {...p} />; });
  return { ...mod, LineChart: spy(mod.LineChart) };
});

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const NOW = Date.now();
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sensor: SensorDto = {
  id: "ha-0000000000000001", source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: "North probe",
  origin: "sensor.north", unit: "%", reportsUnchanged: false, silent: false,
  latest: { value: 24, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 400 * 86_400_000) },
};
const BED = { id: "b1", name: "Raised bed", width: 4, height: 2, cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [], environmentType: "raised_bed" } as unknown as Bed;
const plantMap = new Map([["tomato", { id: "tomato", waterNeed: "high" }]]) as unknown as Map<string, Plant>;
let list: SensorListDto;

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [sensor], limits: { maxSensors: 100, accepted: 1 } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      const hour = Math.ceil(Date.parse(u.searchParams.get("from")!) / H) * H;
      const points = [[iso(hour), 30, 28, 31, 1], [iso(hour + H), 28, 27, 29, 1]];
      return new Response(JSON.stringify({ series: [{ id: sensor.id, resolution: "hour", valueMode: "gauge", points }] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
  useStore.setState({ locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [{ id: "g1", name: "Home", beds: [BED], season: "2027", createdAt: "", updatedAt: "" }], activeGardenId: "g1" });
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); });
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
});

describe("polls", () => {
  it("an unchanged answer keeps the list object; a changed one replaces it", async () => {
    await fetchSensors(URL_A);
    const first = getSensorEntry(URL_A);
    await fetchSensors(URL_A);
    const second = getSensorEntry(URL_A);
    expect(second.data).toBe(first.data);
    expect(second.fetchedAt).toBeGreaterThanOrEqual(first.fetchedAt);
    list = { ...list, sensors: [{ ...sensor, latest: { value: 25, at: iso(NOW) } }] };
    await fetchSensors(URL_A);
    expect(getSensorEntry(URL_A).data).not.toBe(first.data);
  });

  it("after a local change the next answer is taken as new, even when it equals the body from before", async () => {
    await fetchSensors(URL_A);
    await unassignSensor(URL_A, sensor.id);
    expect(getSensorEntry(URL_A).data!.sensors[0].assignment).toBeUndefined();
    // The server still has the assignment (another device put it back): its answer wins.
    await fetchSensors(URL_A);
    expect(getSensorEntry(URL_A).data!.sensors[0].assignment?.bedId).toBe("b1");
  });

  it("the chart does not re-render on unchanged polls", async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter><BedSensorStrip gardenId="g1" bed={BED} plantMap={plantMap} /></MemoryRouter>
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "History: Soil moisture" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("slider");
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const before = renders.chart;
    for (let i = 0; i < 2; i++) {
      // A new fetchedAt each time: the ages move, the data does not.
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); await fetchSensors(URL_A); });
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(renders.chart).toBe(before);
  });
});
