/**
 * "Automatic irrigation" on the water page (docs/design/iot.md §8, PR 5): only
 * with a valve in use (no runs request otherwise); rows with place, time,
 * duration, water and problem; "Log 42 l" adds a drip entry with the run's id
 * in one tap (undo), a run without an amount opens the dialog prefilled, a
 * logged run says so, running and no-flow runs offer nothing; shown before
 * the first water entry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { WaterTracker } from "@/components/water/WaterTracker";
import { ToastProvider } from "@/components/ui/Toast";
import { resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import { toISODate } from "@/lib/format";
import type { Bed, Garden } from "@/types/garden";
import type { IrrigationRunDto, SensorDto, SensorListDto } from "@/types/sensor";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const H = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const n = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

const BED = { id: "b1", name: "Raised bed", width: 2, height: 2, environmentType: "raised_bed", cells: [], plantings: [] } as unknown as Bed;
const GARDEN = { id: "g1", name: "Home", season: "2026", createdAt: "", updatedAt: "", beds: [BED] } as unknown as Garden;

const valve = (o: Partial<SensorDto> = {}): SensorDto => ({
  id: "ha-00000000000000a1", source: "ha", status: "accepted", kind: "valve", valueMode: "gauge", name: "Drip valve", origin: "valve.drip", unit: "",
  reportsUnchanged: false, silent: false, latest: { value: 0, at: iso(NOW - H) },
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 10 * 86_400_000) }, ...o,
});
const V = valve();
const START = NOW - 3 * H;
const OK: IrrigationRunDto = { sensorId: V.id, started: iso(START), ended: iso(START + 25 * 60_000), liters: 42, outcome: "ok" };

let list: SensorListDto;
let runs: IrrigationRunDto[];
let calls: string[];

function stubBackend() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    calls.push(u.pathname + u.search);
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs }), { status: 200 });
    return new Response("{}", { status: 404 });
  }));
}

function renderPage() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <MemoryRouter><WaterTracker /></MemoryRouter>
      </ToastProvider>
    </I18nextProvider>,
  );
}

const card = () => screen.findByRole("region", { name: "Automatic irrigation" });

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  useStore.setState({ locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [GARDEN], activeGardenId: "g1", waterEntries: [] });
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [V], limits: { maxSensors: 100, accepted: 1 } };
  runs = [OK];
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

describe("IrrigationRuns", () => {
  it("without a valve in use: no card, the runs are never asked; without a backend: no request at all", async () => {
    stubBackend();
    list = { ...list, sensors: [valve({ kind: "soil_moisture" })] };
    const { unmount } = renderPage();
    await waitFor(() => expect(calls.some((c) => c.startsWith("/api/sensors?"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Automatic irrigation" })).toBeNull();
    expect(calls.filter((c) => c.startsWith("/api/sensors/runs"))).toEqual([]);
    unmount();

    resetSensors();
    stubBackend();
    useStore.setState({ backendUrl: null });
    renderPage();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
  });

  it("a run as a row (before the first entry): place, valve, time range, duration, water; asked for the last 14 days", async () => {
    stubBackend();
    renderPage();
    const region = await card();
    const row = (await within(region).findByText("Raised bed")).closest("li")!;
    expect(n(row.textContent)).toMatch(/Drip valve/);
    expect(n(row.textContent)).toMatch(/\d{2}:\d{2}–\d{2}:\d{2}/);
    expect(n(row.textContent)).toContain("25 mins");
    expect(n(row.textContent)).toContain("42 l");
    // The empty log is still there below.
    expect(screen.getByText(en.water.emptyTitle)).toBeInTheDocument();
    const req = calls.find((c) => c.startsWith("/api/sensors/runs"))!;
    const from = Date.parse(new URLSearchParams(req.split("?")[1]).get("from")!);
    expect(Math.abs(NOW - 14 * 86_400_000 - from)).toBeLessThan(60_000);
  });

  it("Log 42 l adds a drip entry with the run's id in one tap, Undo removes it; a logged run says Logged", async () => {
    stubBackend();
    renderPage();
    const region = await card();
    fireEvent.click(await within(region).findByRole("button", { name: /^Log 42\sl: Raised bed, / }));
    expect(useStore.getState().waterEntries).toEqual([expect.objectContaining({
      bedId: "b1", gardenId: "g1", liters: 42, method: "drip", duration: 25, date: toISODate(new Date(START)), irrigationRunId: `${V.id}@${OK.started}`,
    })]);
    expect(await within(region).findByText("Logged")).toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: /^Log 42\sl/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(useStore.getState().waterEntries).toEqual([]);
    expect(await within(region).findByRole("button", { name: /^Log 42\sl/ })).toBeInTheDocument();
  });

  it("a run without an amount opens the dialog prefilled (drip, duration, date); saving keeps the run's id", async () => {
    stubBackend();
    runs = [{ ...OK, liters: undefined }];
    renderPage();
    const region = await card();
    fireEvent.click(await within(region).findByRole("button", { name: /^Log: Raised bed, / }));
    const dialog = await screen.findByRole("dialog", { name: en.water.add });
    expect(within(dialog).getByLabelText(en.water.method)).toHaveValue("drip");
    expect(within(dialog).getByLabelText(new RegExp(esc(en.water.durationLabel)))).toHaveValue("25");
    fireEvent.change(within(dialog).getByLabelText(new RegExp(esc(en.water.amountLabel))), { target: { value: "30" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(useStore.getState().waterEntries).toEqual([expect.objectContaining({ liters: 30, method: "drip", duration: 25, irrigationRunId: `${V.id}@${OK.started}` })]));
    expect(await within(region).findByText("Logged")).toBeInTheDocument();
  });

  it("a running run and a no-flow run offer nothing to log and show their state", async () => {
    stubBackend();
    runs = [
      { sensorId: V.id, started: iso(NOW - 10 * 60_000), liters: 8, outcome: "running" },
      { sensorId: V.id, started: iso(NOW - 2 * H), ended: iso(NOW - 2 * H + 5 * 60_000), outcome: "no_flow" },
    ];
    renderPage();
    const region = await card();
    expect(await within(region).findByText("Running")).toBeInTheDocument();
    expect(within(region).getByText("No flow")).toBeInTheDocument();
    expect(n(within(region).getByText(/so far$/).textContent)).toBe("10 mins so far");
    expect(within(region).queryByRole("button", { name: /^Log/ })).toBeNull();
  });

  it("an offline run whose end is unknown: no end time, no duration; logged without a duration", async () => {
    stubBackend();
    runs = [{ sensorId: V.id, started: OK.started, ended: OK.started, liters: 20, outcome: "offline", endUnknown: true }];
    renderPage();
    const region = await card();
    const row = (await within(region).findByText("Connection lost")).closest("li")!;
    expect(n(row.textContent)).not.toMatch(/\d{2}:\d{2}–/);
    expect(n(row.textContent)).not.toMatch(/\bmins?\b/);
    fireEvent.click(within(region).getByRole("button", { name: /^Log 20\sl/ }));
    const [entry] = useStore.getState().waterEntries;
    expect(entry).toMatchObject({ liters: 20, irrigationRunId: `${V.id}@${OK.started}` });
    expect(entry).not.toHaveProperty("duration");
  });

  it("no runs in 14 days: says so", async () => {
    stubBackend();
    runs = [];
    renderPage();
    expect(await within(await card()).findByText("No irrigation ran in the last 14 days.")).toBeInTheDocument();
  });
});
