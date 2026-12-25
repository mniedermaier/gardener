/**
 * SensorDetail (docs/design/iot.md §9.3, PR 6): opened from a bed's sensor
 * chip, the current value, a 7-day chart by default with resolution=auto in
 * the garden's zone; switching the range asks again for the new window, once
 * (cached afterwards); a failed request offers a retry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { BedSensorStrip } from "@/components/planner/BedSensorStrip";
import { resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { SensorDto, SensorListDto } from "@/types/sensor";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const NOW = Date.now();
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const sensor = (o: Partial<SensorDto> = {}): SensorDto => ({
  id: "ha-0000000000000001", source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: "North probe",
  origin: "sensor.north", unit: "%", reportsUnchanged: false, silent: false,
  latest: { value: 24, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 400 * 86_400_000) }, ...o,
});
const plantMap = new Map([["tomato", { id: "tomato", waterNeed: "high" }]]) as unknown as Map<string, Plant>;
const BED = { id: "b1", name: "Raised bed", width: 4, height: 2, cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [], environmentType: "raised_bed" } as unknown as Bed;

let list: SensorListDto;
let readings: URL[];
/** Every readings request (the chip's 7-day trend included). */
let allReadings: URL[] = [];
let failReadings = false;
/** A test's own readings answer (raw rows, counters); null: the default hourly gauge. */
let answer: ((u: URL) => unknown) | null = null;

function stubBackend() {
  readings = [];
  allReadings = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      allReadings.push(u);
      if (u.searchParams.get("resolution") === "auto") {
        readings.push(u);
        if (failReadings) return new Response("{}", { status: 503 });
      }
      if (answer) return new Response(JSON.stringify(answer(u)), { status: 200 });
      const from = Date.parse(u.searchParams.get("from")!);
      const hour = Math.ceil(from / H) * H;
      const points = [[iso(hour), 30, 28, 31, 1], [iso(hour + H), 28, 27, 29, 1]];
      return new Response(JSON.stringify({ series: u.searchParams.get("ids")!.split(",").map((id) => ({ id, resolution: "hour", valueMode: "gauge", points })) }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

function renderStrip() {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <BedSensorStrip gardenId="g1" bed={BED} plantMap={plantMap} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  failReadings = false;
  answer = null;
  stubBackend();
  useStore.setState({ locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [{ id: "g1", name: "Home", beds: [BED], season: "2027", createdAt: "", updatedAt: "" }], activeGardenId: "g1" });
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [sensor()], limits: { maxSensors: 100, accepted: 1 } };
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

async function openDetail() {
  renderStrip();
  fireEvent.click(await screen.findByRole("button", { name: "History: Soil moisture" }));
  return screen.findByRole("dialog");
}

describe("SensorDetail", () => {
  it("opens from the chip with the current value and a 7-day chart (auto resolution, the garden's zone)", async () => {
    const dialog = await openDetail();
    expect(within(dialog).getByRole("heading", { name: "Soil moisture · Raised bed" })).toBeInTheDocument();
    expect(within(dialog).getByText("24%")).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "7 days" })).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(readings).toHaveLength(1));
    const q = readings[0].searchParams;
    expect(q.get("ids")).toBe("ha-0000000000000001");
    expect(q.get("tz")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(Date.parse(q.get("to")!) - Date.parse(q.get("from")!)).toBeGreaterThan(6 * 24 * H);
    const chart = await within(dialog).findByRole("slider");
    // The summary names the range, the extremes and the dry threshold.
    expect(chart.getAttribute("aria-label")).toMatch(/^Soil moisture, last 7 days: between 27% and 31%, latest 24%\..*Dry below 40%\.$/);
  });

  it("a range switch asks for the new window once; switching back uses the cache", async () => {
    const dialog = await openDetail();
    await waitFor(() => expect(readings).toHaveLength(1));
    fireEvent.click(within(dialog).getByRole("radio", { name: "24 h" }));
    await waitFor(() => expect(readings).toHaveLength(2));
    const span = Date.parse(readings[1].searchParams.get("to")!) - Date.parse(readings[1].searchParams.get("from")!);
    expect(span).toBe(24 * H);
    await waitFor(() => expect(within(dialog).getByRole("slider").getAttribute("aria-label")).toMatch(/last 24 hours/));
    fireEvent.click(within(dialog).getByRole("radio", { name: "1 year" }));
    await waitFor(() => expect(readings).toHaveLength(3));
    fireEvent.click(within(dialog).getByRole("radio", { name: "7 days" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(readings).toHaveLength(3);
  });

  it("a failed request shows a retry that asks again", async () => {
    failReadings = true;
    const dialog = await openDetail();
    const retry = await within(dialog).findByRole("button", { name: "Try again" });
    expect(within(dialog).getByText("The history could not be loaded.")).toBeInTheDocument();
    failReadings = false;
    fireEvent.click(retry);
    await within(dialog).findByRole("slider");
    expect(readings).toHaveLength(2);
  });

  it("a counter over 24 h asks for hourly sums, not raw running totals", async () => {
    list = { ...list, sensors: [sensor({ id: "rain-1", kind: "rain", valueMode: "counter", unit: "mm", name: "Rain gauge", latest: { value: 3620.4, at: iso(NOW - 60_000) } })] };
    answer = (u) => {
      const hour = Math.floor(NOW / H) * H;
      return u.searchParams.get("resolution") === "hour"
        ? { series: [{ id: "rain-1", resolution: "hour", valueMode: "counter", points: [[iso(hour - 3 * H), 1.2], [iso(hour - H), 0.4]] }] }
        : { series: [{ id: "rain-1", resolution: "raw", valueMode: "counter", points: [[iso(hour - 3 * H), 3618.8], [iso(hour - H), 3620.4]] }] };
    };
    renderStrip();
    fireEvent.click(await screen.findByRole("button", { name: "History: Rain" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "24 h" }));
    const span = (u: URL) => Date.parse(u.searchParams.get("to")!) - Date.parse(u.searchParams.get("from")!);
    await waitFor(() => expect(allReadings.filter((u) => span(u) === 24 * H).map((u) => u.searchParams.get("resolution"))).toEqual(["hour"]));
    const chart = await within(dialog).findByRole("slider", { name: /last 24 hours/ });
    expect(chart.getAttribute("aria-label")!.replace(/\u00a0/g, " ")).toMatch(/^Rain, last 24 hours: 1\.6 mm in total\./);
    // Other ranges stay automatic.
    fireEvent.click(within(dialog).getByRole("radio", { name: "30 days" }));
    await waitFor(() => expect(readings.at(-1)?.searchParams.get("resolution")).toBe("auto"));
  });

  it("a valve's raw values have two ticks: closed and open", async () => {
    list = { ...list, sensors: [sensor({ id: "valve-1", kind: "valve", unit: "", name: "Bed valve", latest: { value: 0, at: iso(NOW - 60_000) }, staleAfter: undefined })] };
    answer = () => ({ series: [{ id: "valve-1", resolution: "raw", valueMode: "gauge", points: [[iso(NOW - 5 * H), 0], [iso(NOW - 4 * H), 1], [iso(NOW - 3 * H), 0]] }] });
    renderStrip();
    fireEvent.click(await screen.findByRole("button", { name: "History: Valve" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "24 h" }));
    await within(dialog).findByRole("slider", { name: /last 24 hours/ });
    await waitFor(() => {
      const labels = [...dialog.querySelectorAll("svg text")].map((t) => t.textContent).filter((l) => l === "open" || l === "closed");
      expect(labels).toEqual(["closed", "open"]);
    });
  });

  it("a valve's summary says the current state, not a percentage, over hourly shares", async () => {
    list = { ...list, sensors: [sensor({ id: "valve-1", kind: "valve", unit: "", name: "Bed valve", latest: { value: 1, at: iso(NOW - 60_000) } })] };
    answer = (u) => {
      const hour = Math.ceil(Date.parse(u.searchParams.get("from")!) / H) * H;
      return { series: [{ id: "valve-1", resolution: "hour", valueMode: "gauge", points: [[iso(hour), 0.25, 0, 1, 1], [iso(hour + H), 0.5, 0, 1, 1]] }] };
    };
    renderStrip();
    fireEvent.click(await screen.findByRole("button", { name: "History: Valve" }));
    const dialog = await screen.findByRole("dialog");
    const chart = await within(dialog).findByRole("slider", { name: /last 7 days/ });
    expect(chart.getAttribute("aria-label")!.replace(/\u00a0/g, " ")).toMatch(/latest open\./);
  });

  it("1 year: day points name their year", async () => {
    answer = (u) => {
      const day = Date.parse(u.searchParams.get("from")!) + 2 * 86_400_000;
      return { series: [{ id: "ha-0000000000000001", resolution: "day", valueMode: "gauge", points: [[iso(day), 30, 28, 31, 1]] }] };
    };
    const dialog = await openDetail();
    fireEvent.click(within(dialog).getByRole("radio", { name: "1 year" }));
    const chart = await within(dialog).findByRole("slider", { name: /last 12 months/ });
    fireEvent.keyDown(chart, { key: "End" });
    expect(chart.getAttribute("aria-valuetext")).toMatch(/\b20\d\d\b/);
  });
});
