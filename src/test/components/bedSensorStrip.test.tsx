/**
 * BedSensorStrip (docs/design/iot.md §9.3, PR 2): the bed's sensors with
 * meter against the dry threshold, age, stale styling, the 7-day sparkline
 * with gaps, and "Assign sensor"; nothing without a backend. A valve shows
 * its latest irrigation run (PR 5).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { BedSensorStrip } from "@/components/planner/BedSensorStrip";
import { fetchSensors, resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { IrrigationRunDto, SensorDto, SensorListDto } from "@/types/sensor";

/** Render counts of the chip's Meter and the trend computation, for the memo test. */
const counts = vi.hoisted(() => ({ meter: 0, slots: 0 }));
vi.mock("@/components/ui/charts", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/components/ui/charts")>();
  const Inner = m.Meter;
  return { ...m, Meter: (p: React.ComponentProps<typeof Inner>) => { counts.meter++; return <Inner {...p} />; } };
});
vi.mock("@/lib/sensors", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/sensors")>();
  return { ...m, hourlySlots: (...a: Parameters<typeof m.hourlySlots>) => { counts.slots++; return m.hourlySlots(...a); } };
});

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;
/** Intl and formatAgo use no-break spaces; compare on plain ones. */
const n = (s: string | null) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");
const textIs = (want: string) => (_: string, el: Element | null) => !!el && n(el.textContent) === want && [...el.children].every((c) => n(c.textContent) !== want);

const sensor = (o: Partial<SensorDto>): SensorDto => ({
  id: "ha-0000000000000001", source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: "North probe",
  origin: "sensor.north", unit: "%", reportsUnchanged: false, silent: false,
  latest: { value: 24, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 10 * 86_400_000) }, ...o,
});

const plantMap = new Map([["tomato", { id: "tomato", waterNeed: "high" }]]) as unknown as Map<string, Plant>;
const BED = { id: "b1", name: "Raised bed", width: 4, height: 2, cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [], environmentType: "raised_bed" } as unknown as Bed;

let list: SensorListDto;
let runs: IrrigationRunDto[] = [];
let calls: Array<{ method: string; path: string; body?: unknown }>;

function stubBackend() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const u = new URL(String(input));
    calls.push({ method: init.method ?? "GET", path: u.pathname + u.search, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      const from = Date.parse(u.searchParams.get("from")!);
      const points: Array<[string, number, number, number, number]> = [];
      // 10 hours, a gap of 3 in the middle.
      for (let i = 0; i < 10; i++) if (i < 4 || i > 6) points.push([iso(from + (150 + i) * H), 30 - i, 29 - i, 31 - i, 1]);
      return new Response(JSON.stringify({ series: u.searchParams.get("ids")!.split(",").map((id) => ({ id, resolution: "hour", valueMode: "gauge", points })) }), { status: 200 });
    }
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ ...body, assignedAt: iso(NOW), orphaned: true }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

function renderStrip(o: { compact?: boolean; bed?: Bed } = {}) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <BedSensorStrip gardenId="g1" bed={o.bed ?? BED} plantMap={plantMap} compact={o.compact} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  useStore.setState({ locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [{ id: "g1", name: "Home", beds: [BED], season: "2027", createdAt: "", updatedAt: "" }], activeGardenId: "g1" });
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [sensor({})], limits: { maxSensors: 100, accepted: 1 } };
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
});

describe("BedSensorStrip", () => {
  it("without a backend URL: nothing rendered, no request", async () => {
    stubBackend();
    useStore.setState({ backendUrl: null });
    const { container } = renderStrip();
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
    expect(calls).toEqual([]);
  });

  it("moisture as a meter against the crops' threshold, with its age, the dry hint and a 7-day sparkline with gaps", async () => {
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    const meter = within(region).getByRole("meter");
    expect(meter).toHaveAttribute("aria-valuenow", "24");
    expect(meter).toHaveAttribute("aria-valuemax", "100");
    // Read aloud with its unit, not as a bare "24".
    expect(n(meter.getAttribute("aria-valuetext"))).toBe("24%");
    expect(n(meter.getAttribute("aria-label"))).toBe("Soil moisture · Raised bed: 24%, dry below 40%, 4 min ago");
    expect(within(region).getByText("Dry below 40%")).toBeInTheDocument();
    expect(within(region).getByText("Dry")).toBeInTheDocument();
    expect(within(region).getByText(textIs("4 min ago")).tagName).toBe("TIME");
    const spark = await within(region).findByRole("img", { name: "Soil moisture, last 7 days: 21% to 30%" });
    expect(spark.querySelector("path")!.getAttribute("d")!.match(/M/g)).toHaveLength(2);
    // One readings request for the bed, hourly.
    const readings = calls.filter((c) => c.path.startsWith("/api/sensors/readings"));
    expect(readings).toHaveLength(1);
    expect(new URLSearchParams(readings[0].path.split("?")[1]).get("resolution")).toBe("hour");
  });

  it("a poll with unchanged readings re-renders no chip and recomputes no trend; a new value does", async () => {
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    await within(region).findByRole("img", { name: /last 7 days/ });
    const before = { ...counts };
    // A poll brings new objects with the same content.
    list = JSON.parse(JSON.stringify(list));
    await act(() => fetchSensors(URL_A));
    expect(counts).toEqual(before);

    list = { ...list, sensors: [sensor({ latest: { value: 31, at: iso(NOW - 60_000) } })] };
    await act(() => fetchSensors(URL_A));
    expect(within(region).getByRole("meter")).toHaveAttribute("aria-valuenow", "31");
    expect(counts.meter).toBeGreaterThan(before.meter);
  });

  it("past staleAfter the value is greyed and says so, and never counts as dry", async () => {
    list.sensors = [sensor({ latest: { value: 10, at: iso(NOW - 30 * H) }, staleAfter: iso(NOW - 6 * H) })];
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    expect(within(region).getByText("Outdated")).toBeInTheDocument();
    expect(within(region).queryByText("Dry")).toBeNull();
    expect(within(region).getByText("10%").className).toContain("text-gray-500");
    expect(within(region).getByText(textIs("30 hr ago"))).toBeInTheDocument();
  });

  it("several moisture sensors show the driest one with their count; a low battery is named", async () => {
    list.sensors = [
      sensor({}),
      sensor({ id: "ha-0000000000000002", name: "South probe", latest: { value: 18, at: iso(NOW - H) }, battery: { value: 7, at: iso(NOW) } }),
      sensor({ id: "ha-0000000000000003", name: "Soil temp", kind: "temperature", medium: "soil", unit: "°C", latest: { value: 12.4, at: iso(NOW) } }),
      sensor({ id: "ha-0000000000000004", name: "Elsewhere", assignment: { gardenId: "g1", bedId: "b2", assignedAt: iso(NOW) } }),
    ];
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    const chips = within(region).getAllByRole("listitem");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("Soil moisture · 2 sensors");
    expect(within(chips[0]).getByRole("meter")).toHaveAttribute("aria-valuenow", "18");
    expect(within(chips[0]).getByText("Battery 7%")).toBeInTheDocument();
    expect(chips[1]).toHaveTextContent("Temperature (Soil)");
    expect(chips[1]).toHaveTextContent(/12\s?°C/);
  });

  it("Assign sensor from the bed: pick a sensor in use, it is sent with this bed (also a bed the server does not know yet)", async () => {
    list.sensors = [sensor({ assignment: undefined, name: "Loose probe" })];
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    expect(within(region).getByText("No sensor measures in this bed yet.")).toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: "Assign sensor" }));
    const dialog = await screen.findByRole("dialog", { name: "Assign sensor" });
    expect(within(dialog).getByRole("button", { name: "Assign" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Loose probe/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toEqual({ method: "PUT", path: "/api/sensors/ha-0000000000000001/assignment", body: { gardenId: "g1", bedId: "b1" } }));
    // The answer says orphaned (not synced yet); the bed exists here, so the strip shows the sensor at once.
    expect(await within(region).findByRole("meter")).toHaveAttribute("aria-valuenow", "24");
  });

  it("moving a sensor here from another bed keeps its own dry threshold", async () => {
    list.sensors = [sensor({ name: "Moved probe", assignment: { gardenId: "g1", bedId: "b2", dryBelowPct: 25, assignedAt: iso(NOW - 86_400_000) } })];
    stubBackend();
    renderStrip();
    const region = await screen.findByRole("region", { name: "Sensors" });
    fireEvent.click(within(region).getByRole("button", { name: "Assign sensor" }));
    const dialog = await screen.findByRole("dialog", { name: "Assign sensor" });
    fireEvent.click(within(dialog).getByRole("radio", { name: /Moved probe/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ body: { gardenId: "g1", bedId: "b1", dryBelowPct: 25 } }));
  });

  it("compact (overview card): one line per group, nothing for a bed without sensors, no readings request", async () => {
    stubBackend();
    const { container } = renderStrip({ compact: true });
    const line = await screen.findByRole("list", { name: "Sensors" });
    expect(n(line.textContent)).toMatch(/Soil moisture:\s*24%\s*4 min ago/);
    expect(within(line).getByText("Dry")).toBeInTheDocument();
    expect(calls.some((c) => c.path.startsWith("/api/sensors/readings"))).toBe(false);
    container.remove();
    renderStrip({ compact: true, bed: { ...BED, id: "b9" } as Bed });
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(screen.queryAllByRole("list", { name: "Sensors" })).toHaveLength(0);
  });

  describe("a valve's irrigation runs", () => {
    const VALVE = sensor({ id: "ha-0000000000000009", kind: "valve", unit: "", name: "Drip valve", origin: "valve.drip", latest: { value: 1, at: iso(NOW - 5 * 60_000) }, staleAfter: undefined });

    it("a running run: since when and the water so far; one runs request", async () => {
      stubBackend();
      list = { ...list, sensors: [VALVE] };
      runs = [{ sensorId: VALVE.id, started: iso(NOW - 5 * 60_000), liters: 12, outcome: "running" }];
      renderStrip();
      const region = await screen.findByRole("region", { name: "Sensors" });
      expect(n((await within(region).findByText(/^Irrigation running/)).parentElement!.textContent)).toMatch(/^Irrigation running since \d{2}:\d{2} · 12 l$/);
      expect(calls.filter((c) => c.path.startsWith("/api/sensors/runs"))).toHaveLength(1);
    });

    it("the last run: day, time, duration, liters, and the problem of a failed one", async () => {
      stubBackend();
      list = { ...list, sensors: [{ ...VALVE, latest: { value: 0, at: iso(NOW - 60 * 60_000) } }] };
      runs = [{ sensorId: VALVE.id, started: iso(NOW - 90 * 60_000), ended: iso(NOW - 65 * 60_000), outcome: "no_flow" }];
      renderStrip();
      const region = await screen.findByRole("region", { name: "Sensors" });
      expect(n((await within(region).findByText("Last watering")).parentElement!.textContent)).toMatch(/^Last watering (today|yesterday), \d{2}:\d{2} · 25 mins$/);
      expect(within(region).getByText("No flow")).toBeInTheDocument();
    });

    it("the compact strip shows no run", async () => {
      stubBackend();
      list = { ...list, sensors: [VALVE] };
      runs = [{ sensorId: VALVE.id, started: iso(NOW - 5 * 60_000), outcome: "running" }];
      renderStrip({ compact: true });
      await screen.findByText("open");
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText(/Irrigation running/)).toBeNull();
    });
  });
});
