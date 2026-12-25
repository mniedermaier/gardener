/**
 * SensorCard on Heute (docs/design/iot.md §10.7, PR 3): sensor alerts render
 * whatever the weather does (unconfigured, error, loading); a measured
 * greenhouse frost is folded into the forecast card only with the weather
 * ready (and then not repeated here); "no data for N h"; "Not today" hides
 * an alert and moves the focus; the water task button adds one task and then
 * links to it; nothing without a backend or without assigned sensors.
 * Irrigation runs (PR 5): asked only with a valve in use; a failed run with
 * its check task; a dry bed being watered says so and offers no water task.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { SensorCard } from "@/components/dashboard/SensorCard";
import { WeatherCard } from "@/components/dashboard/WeatherCard";
import { WeatherDashboard } from "@/components/weather/WeatherDashboard";
import { ToastProvider } from "@/components/ui/Toast";
import { fetchSensors, resetSensors } from "@/lib/sensors";
import { act } from "@testing-library/react";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import { toISODate } from "@/lib/format";
import type { GlanceState } from "@/hooks/useWeatherGlance";
import type { Bed, Garden } from "@/types/garden";
import type { IrrigationRunDto, SensorDto, SensorListDto } from "@/types/sensor";

// Counts the sensor-alert rule runs (a transparent wrapper).
const ruleRuns = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/sensorAlerts", async (orig) => {
  const mod = await orig<typeof import("@/lib/sensorAlerts")>();
  return { ...mod, getSensorAlerts: (...a: Parameters<typeof mod.getSensorAlerts>) => { ruleRuns.count++; return mod.getSensorAlerts(...a); } };
});

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const H = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const n = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");
const TODAY = toISODate(new Date());

const RAISED = { id: "b1", name: "Raised bed", width: 2, height: 2, environmentType: "raised_bed", cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [] } as unknown as Bed;
const GLASS = {
  id: "gh", name: "Glasshouse", width: 2, height: 2, environmentType: "greenhouse", cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [],
  greenhouseConfig: { material: "glass", heated: false, ventilation: "manual", minTempC: 5, maxTempC: 35, frostProtectionWeeks: 4 },
} as unknown as Bed;
const GARDEN = { id: "g1", name: "Home", season: "2026", createdAt: "", updatedAt: "", beds: [RAISED, GLASS] } as unknown as Garden;

const sensor = (o: Partial<SensorDto>): SensorDto => ({
  id: "ha-0000000000000001", source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: "North probe",
  origin: "sensor.north", unit: "%", reportsUnchanged: false, silent: false,
  latest: { value: 24, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(NOW - 10 * 86_400_000) }, ...o,
});
const DRY = sensor({});
const FROST = sensor({
  id: "ha-0000000000000002", kind: "temperature", medium: "air", unit: "°C", name: "GH air", latest: { value: 9, at: iso(NOW - 60_000) },
  assignment: { gardenId: "g1", bedId: "gh", assignedAt: iso(NOW - 10 * 86_400_000) },
});

let list: SensorListDto;
let runs: IrrigationRunDto[];
let calls: string[];
/** While set, readings requests never answer (a new series key that is still loading). */
let readingsHang = false;

/** Open-Meteo with a frost night tomorrow (−2 °C), for the weather page. */
function openMeteo() {
  const time = [0, 1, 2, 3, 4, 5, 6].map((i) => toISODate(new Date(NOW + i * 86_400_000)));
  return {
    current: { temperature_2m: 6, apparent_temperature: 4, relative_humidity_2m: 78, weather_code: 3, wind_speed_10m: 11, is_day: 1 },
    daily: {
      time, weather_code: [3, 0, 3, 3, 3, 3, 3], temperature_2m_max: [9, 6, 12, 12, 12, 12, 12], temperature_2m_min: [6, -2, 8, 8, 8, 8, 8],
      precipitation_probability_max: [0, 0, 0, 0, 0, 0, 0], precipitation_sum: [0, 0, 0, 0, 0, 0, 0],
    },
  };
}

function stubBackend() {
  calls = [];
  readingsHang = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    calls.push(u.pathname + u.search);
    if (u.hostname === "api.open-meteo.com") return new Response(JSON.stringify(openMeteo()), { status: 200 });
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      if (readingsHang) return new Promise<Response>(() => {});
      const ids = u.searchParams.get("ids")!.split(",");
      const hour = Math.floor(NOW / H) * H;
      // The greenhouse air was at −2 °C 6 h ago; the moisture at 30 % for hours.
      return new Response(JSON.stringify({
        series: ids.map((id) => ({
          id, resolution: "hour", valueMode: "gauge",
          points: id === FROST.id ? [[iso(hour - 6 * H), 1, -2, 2, 1], [iso(hour - H), 8, 7, 9, 1]] : [[iso(hour - 2 * H), 31, 30, 32, 1]],
        })),
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

const cold: GlanceState = {
  status: "ready",
  data: { temp: 4, description: "clear", icon: "01n", days: [0, 1, 2, 3].map((i) => ({ date: toISODate(new Date(NOW + i * 86_400_000)), tempMin: i === 1 ? 2 : 8, tempMax: 14, icon: "01d", description: "clear", precipitation: 0 })) },
};

function renderCards(glance: GlanceState, withWeather = false) {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <MemoryRouter>
          {withWeather && <WeatherCard glance={glance} />}
          <SensorCard glance={glance} />
        </MemoryRouter>
      </ToastProvider>
    </I18nextProvider>,
  );
}

const card = () => screen.findByRole("region", { name: "Sensors" });

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  useStore.setState({
    locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [GARDEN], activeGardenId: "g1", tasks: [], alertsDismissed: {},
    alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
  });
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [DRY, FROST], limits: { maxSensors: 100, accepted: 2 } };
  runs = [];
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
});

describe("SensorCard", () => {
  it("the weather card and the sensor card share one run of the sensor rules per poll", async () => {
    stubBackend();
    renderCards(cold, true);
    await card();
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    const before = ruleRuns.count;
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); await fetchSensors(URL_A); await new Promise((r) => setTimeout(r, 50)); });
    expect(ruleRuns.count - before).toBe(1);
  });

  it("without a backend URL: nothing, no request; without an assigned sensor: nothing", async () => {
    stubBackend();
    useStore.setState({ backendUrl: null });
    const { unmount } = renderCards({ status: "unconfigured" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Sensors" })).toBeNull();
    expect(calls).toEqual([]);
    unmount();

    useStore.setState({ backendUrl: URL_A });
    list = { ...list, sensors: [sensor({ assignment: undefined })] };
    renderCards({ status: "unconfigured" });
    await waitFor(() => expect(calls.some((c) => c.startsWith("/api/sensors?"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Sensors" })).toBeNull();
  });

  it.each([["unconfigured"], ["error"], ["loading"]] as const)("alerts render with the weather %s, the measured frost alone", async (status) => {
    stubBackend();
    renderCards({ status });
    const region = await card();
    expect(await within(region).findByText("Raised bed: soil is dry")).toBeInTheDocument();
    expect(within(region).getByText("Glasshouse: frost measured")).toBeInTheDocument();
    expect(n(within(region).getByText(/^Down to/).textContent)).toMatch(/^Down to −2°C measured \((\d{2}:\d{2}|yesterday, \d{2}:\d{2})\), frost threshold 2°C\./);
    // One request for both series (§9.4).
    expect(calls.filter((c) => c.startsWith("/api/sensors/readings"))).toHaveLength(1);
  });

  it("weather ready with a forecast cold warning for the greenhouse: merged there once, not repeated here", async () => {
    stubBackend();
    renderCards(cold, true);
    const region = await card();
    await within(region).findByText("Raised bed: soil is dry");
    expect(within(region).queryByText("Glasshouse: frost measured")).toBeNull();
    const weather = screen.getByRole("region", { name: "Weather" });
    expect(n(within(weather).getByText(/^Measured:/).textContent)).toMatch(/^Measured: −2°C \(/);
    expect(screen.getAllByText(/Glasshouse: (cold warning|frost measured)/)).toHaveLength(1);
  });

  it("weather ready without a cold warning: the measured frost stays here", async () => {
    stubBackend();
    useStore.setState({ alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true } });
    const mild: GlanceState = { status: "ready", data: { ...cold.data, days: cold.data.days.map((d) => ({ ...d, tempMin: 12 })) } } as GlanceState;
    renderCards(mild, true);
    expect(await within(await card()).findByText("Glasshouse: frost measured")).toBeInTheDocument();
  });

  it("a stale moisture sensor: no dry alert, a 'no data for N h' line instead", async () => {
    stubBackend();
    list = { ...list, sensors: [sensor({ latest: { value: 20, at: iso(NOW - 26 * H - 60_000) }, staleAfter: iso(NOW - 2 * H) })] };
    renderCards({ status: "unconfigured" });
    const region = await card();
    expect(await within(region).findByRole("link", { name: "Raised bed: no data for 26 hours" })).toHaveAttribute("href", "/planner?bed=b1");
    expect(within(region).queryByText("Raised bed: soil is dry")).toBeNull();
  });

  it("key values: the driest bed with its age, the greenhouse now and its 12 h low", async () => {
    stubBackend();
    renderCards({ status: "unconfigured" });
    const region = await card();
    const values = await within(region).findByRole("list", { name: "Current values" });
    expect(n(within(values).getByRole("link", { name: /Driest bed/ }).textContent)).toBe("Driest bedRaised bed · 24%4 min ago");
    expect(n(within(values).getByRole("link", { name: /Glasshouse/ }).textContent)).toContain("low −2°C in 12 h");
  });

  it("Not today hides the alert for the day (device-local) and keeps the focus in the card", async () => {
    stubBackend();
    renderCards({ status: "unconfigured" });
    const region = await card();
    await within(region).findByText("Raised bed: soil is dry");
    fireEvent.click(within(region).getByRole("button", { name: "Not today: Raised bed: soil is dry" }));
    await waitFor(() => expect(within(region).queryByText("Raised bed: soil is dry")).toBeNull());
    expect(useStore.getState().alertsDismissed).toEqual({ "sensor-dry-b1": TODAY });
    await waitFor(() => expect(document.activeElement).toBe(region));
    // The other alert stays.
    expect(within(region).getByText("Glasshouse: frost measured")).toBeInTheDocument();
  });

  it("the water task button adds one water task for the bed due today, then links to it; a task added by hand counts too", async () => {
    stubBackend();
    renderCards({ status: "unconfigured" });
    const region = await card();
    fireEvent.click(await within(region).findByRole("button", { name: "Add watering task: Raised bed" }));
    expect(useStore.getState().tasks).toEqual([expect.objectContaining({ gardenId: "g1", bedId: "b1", type: "water", dueDate: TODAY, title: "Water · Raised bed" })]);
    const planned = await within(region).findByRole("button", { name: "Watering planned for today: Raised bed" });
    expect(within(region).queryByRole("button", { name: "Add watering task: Raised bed" })).toBeNull();
    fireEvent.click(planned);
    expect(useStore.getState().tasks).toHaveLength(1);

    useStore.setState({ tasks: [{ id: "t-hand", gardenId: "g1", bedId: "b1", type: "water", title: "Give it a soak", dueDate: TODAY }] });
    expect(await within(region).findByRole("button", { name: "Watering planned for today: Raised bed" })).toBeInTheDocument();
    // Done or due another day: the button offers a new one again.
    useStore.setState({ tasks: [{ id: "t-old", gardenId: "g1", bedId: "b1", type: "water", title: "x", dueDate: TODAY, completedDate: TODAY }] });
    expect(await within(region).findByRole("button", { name: "Add watering task: Raised bed" })).toBeInTheDocument();
  });

  it("sensor alerts switched off: no alerts, the values stay", async () => {
    stubBackend();
    useStore.setState({ alerts: { ...useStore.getState().alerts, sensorAlerts: false } });
    renderCards({ status: "unconfigured" });
    const region = await card();
    await within(region).findByRole("list", { name: "Current values" });
    expect(within(region).queryByRole("list", { name: "Sensor alerts" })).toBeNull();
  });

  it("a new series key (the places changed) keeps the alerts on the last answered hours while it loads", async () => {
    stubBackend();
    renderCards({ status: "unconfigured" });
    const region = await card();
    await within(region).findByText("Raised bed: soil is dry");
    // The greenhouse becomes an open bed: its sensor leaves the series ids, the new key's request never answers.
    readingsHang = true;
    const before = calls.filter((c) => c.startsWith("/api/sensors/readings")).length;
    useStore.setState({ gardens: [{ ...GARDEN, beds: [RAISED, { ...GLASS, environmentType: "outdoor_bed" }] } as Garden] });
    await waitFor(() => expect(calls.filter((c) => c.startsWith("/api/sensors/readings")).length).toBe(before + 1));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(region).getByText("Raised bed: soil is dry")).toBeInTheDocument();
  });

  it("Not today on Heute's frost box hides it with the greenhouse warning folded into it; Undo brings it back", async () => {
    stubBackend();
    renderCards(cold, true);
    const weather = await screen.findByRole("region", { name: "Weather" });
    const notToday = await within(weather).findByRole("button", { name: /^Not today: .*frost/i });
    await within(weather).findByText(/^Measured:/);
    fireEvent.click(notToday);
    await waitFor(() => expect(within(weather).queryByRole("button", { name: /^Not today: .*frost/i })).toBeNull());
    expect(within(weather).queryByText(/^Measured:/)).toBeNull();
    const stored = Object.keys(useStore.getState().alertsDismissed);
    expect(stored).toEqual(expect.arrayContaining([`frost-${toISODate(new Date(NOW + 86_400_000))}`, "gh-cold-gh", "sensor-frost-gh"]));
    await waitFor(() => expect(document.activeElement).toBe(weather));
    // The merged measured frost does not reappear in the sensor card either.
    expect(within(await card()).queryByText("Glasshouse: frost measured")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await within(weather).findByRole("button", { name: /^Not today: .*frost/i })).toBeInTheDocument();
    expect(useStore.getState().alertsDismissed).toEqual({});
  });

  it("Not today on the weather page's frost callout hides it; Undo brings it back", async () => {
    stubBackend();
    sessionStorage.removeItem("gardener-weather");
    useStore.setState({ locationLat: 52.5, locationLon: 13.4, locationName: "Berlin", weatherApiKey: "" });
    render(
      <I18nextProvider i18n={i18n}>
        <ToastProvider>
          <MemoryRouter><WeatherDashboard /></MemoryRouter>
        </ToastProvider>
      </I18nextProvider>,
    );
    const notToday = await screen.findByRole("button", { name: /^Not today: .*frost/i }, { timeout: 3000 });
    fireEvent.click(notToday);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Not today: .*frost/i })).toBeNull());
    expect(Object.keys(useStore.getState().alertsDismissed)).toContain(`frost-${toISODate(new Date(NOW + 86_400_000))}`);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: /^Not today: .*frost/i })).toBeInTheDocument();
    sessionStorage.removeItem("gardener-weather");
  });

  describe("irrigation runs", () => {
    const VALVE = sensor({ id: "ha-0000000000000003", kind: "valve", unit: "", name: "Bed valve", origin: "valve.bed", latest: { value: 0, at: iso(NOW - 20 * 60_000) }, staleAfter: undefined });

    it("no valve in use: the runs are never asked", async () => {
      stubBackend();
      renderCards({ status: "unconfigured" });
      await within(await card()).findByText("Raised bed: soil is dry");
      await new Promise((r) => setTimeout(r, 20));
      expect(calls.filter((c) => c.startsWith("/api/sensors/runs"))).toEqual([]);
    });

    it("a failed run: the alert, its check task once, then a link to it", async () => {
      stubBackend();
      list = { ...list, sensors: [VALVE] };
      runs = [{ sensorId: VALVE.id, started: iso(NOW - 40 * 60_000), ended: iso(NOW - 35 * 60_000), outcome: "no_flow" }];
      renderCards({ status: "unconfigured" });
      const region = await card();
      expect(await within(region).findByText("Raised bed: irrigation problem")).toBeInTheDocument();
      expect(within(region).getByText(/^Bed valve opened \((yesterday, )?\d{2}:\d{2}\), but no water flowed\./)).toBeInTheDocument();
      expect(calls.filter((c) => c.startsWith("/api/sensors/runs"))).toHaveLength(1);
      fireEvent.click(within(region).getByRole("button", { name: "Add check task: Raised bed" }));
      expect(useStore.getState().tasks).toEqual([expect.objectContaining({ gardenId: "g1", bedId: "b1", type: "custom", dueDate: TODAY, title: "Check irrigation · Raised bed" })]);
      expect(await within(region).findByRole("button", { name: "Check planned for today: Raised bed" })).toBeInTheDocument();
    });

    it("a dry bed being watered by its valve says so and offers no water task until 2 h after the run", async () => {
      stubBackend();
      list = { ...list, sensors: [DRY, { ...VALVE, latest: { value: 1, at: iso(NOW - 10 * 60_000) } }] };
      runs = [{ sensorId: VALVE.id, started: iso(NOW - 10 * 60_000), liters: 12, outcome: "running" }];
      renderCards({ status: "unconfigured" });
      const region = await card();
      await within(region).findByText("Raised bed: soil is dry");
      expect(n(within(region).getByText(/^Irrigation running since/).textContent)).toMatch(/^Irrigation running since (yesterday, )?\d{2}:\d{2}\.$/);
      expect(within(region).queryByRole("button", { name: "Add watering task: Raised bed" })).toBeNull();
    });
  });
});
