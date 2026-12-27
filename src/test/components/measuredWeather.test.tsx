/**
 * "Measured in the garden" (docs/design/iot.md §9.3, PR 6): the weather
 * page's card with air temperature and humidity (24 h low and high) and rain
 * today / 7 days beside the forecast's chance of rain, each row opening the
 * history; Heute's weather card gets a one-line measured value; 5 mm of
 * measured rain turn the watering advice into "x mm fell". Pure part:
 * getMeasuredWeather picks whole-garden sensors only.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { WeatherCard } from "@/components/dashboard/WeatherCard";
import { WeatherDashboard } from "@/components/weather/WeatherDashboard";
import { ToastProvider } from "@/components/ui/Toast";
import { resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import { toISODate } from "@/lib/format";
import { getMeasuredWeather, measuredSeriesIds } from "@/lib/measuredWeather";
import type { GlanceState } from "@/hooks/useWeatherGlance";
import type { Bed, Garden } from "@/types/garden";
import type { SensorDto, SensorListDto, SeriesDto } from "@/types/sensor";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const H = 3_600_000;
// The page groups readings by local day: pin the clock to midday, or "Rain today" loses
// the readings of a few hours ago when the suite runs shortly after midnight.
const MIDDAY = new Date();
MIDDAY.setHours(12, 0, 0, 0);
vi.useFakeTimers({ toFake: ["Date"], now: MIDDAY });
const NOW = Date.now();
const HOUR = Math.floor(NOW / H) * H;
const iso = (ms: number) => new Date(ms).toISOString();
const n = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

const BED = { id: "b1", name: "Raised bed", width: 2, height: 2, environmentType: "raised_bed", cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [] } as unknown as Bed;
const GARDEN = { id: "g1", name: "Home", season: "2026", createdAt: "", updatedAt: "", beds: [BED] } as unknown as Garden;

const sensor = (id: string, o: Partial<SensorDto>): SensorDto => ({
  id, source: "ha", status: "accepted", kind: "temperature", medium: "air", valueMode: "gauge", name: `S ${id}`,
  origin: `sensor.${id}`, unit: "°C", reportsUnchanged: false, silent: false,
  latest: { value: 12, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  assignment: { gardenId: "g1", assignedAt: iso(NOW - 30 * 86_400_000) }, ...o,
});
const AIR = sensor("air", {});
const HUM = sensor("hum", { kind: "humidity", medium: undefined, unit: "%", latest: { value: 64, at: iso(NOW - 2 * 60_000) } });
const RAIN = sensor("rain", { kind: "rain", medium: undefined, valueMode: "counter", unit: "mm", latest: { value: 0.4, at: iso(NOW - 60 * 60_000) } });
/** A bed's soil temperature: not the garden's weather. */
const SOIL = sensor("soil", { medium: "soil", assignment: { gardenId: "g1", bedId: "b1", assignedAt: iso(0) } });

const SERIES: Record<string, SeriesDto["points"]> = {
  air: [[iso(HOUR - 30 * H), 20, 2, 25, 1], [iso(HOUR - 5 * H), 10, 8, 11, 1], [iso(HOUR - H), 14, 13, 17, 1]],
  hum: [[iso(HOUR - 3 * H), 70, 55, 80, 1]],
  rain: [[iso(HOUR - 3 * 86_400_000), 3], [iso(HOUR - 3 * H), 4], [iso(HOUR - H), 2.5]],
};

let list: SensorListDto;
let calls: string[];

function openMeteo() {
  const time = [0, 1, 2, 3, 4, 5, 6].map((i) => toISODate(new Date(NOW + i * 86_400_000)));
  return {
    current: { temperature_2m: 9, apparent_temperature: 7, relative_humidity_2m: 78, weather_code: 3, wind_speed_10m: 11, is_day: 1 },
    daily: {
      time, weather_code: [61, 61, 61, 3, 3, 3, 3], temperature_2m_max: [14, 14, 14, 14, 14, 14, 14], temperature_2m_min: [6, 6, 6, 6, 6, 6, 6],
      precipitation_probability_max: [80, 70, 60, 0, 0, 0, 0], precipitation_sum: [3, 2, 1, 0, 0, 0, 0],
    },
  };
}

function stubBackend() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    calls.push(u.pathname + u.search);
    if (u.hostname === "api.open-meteo.com") return new Response(JSON.stringify(openMeteo()), { status: 200 });
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      const ids = u.searchParams.get("ids")!.split(",");
      return new Response(JSON.stringify({
        series: ids.map((id) => ({ id, resolution: "hour", valueMode: id === "rain" ? "counter" : "gauge", points: SERIES[id] ?? [] })),
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

function renderPage() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <MemoryRouter><WeatherDashboard /></MemoryRouter>
      </ToastProvider>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  sessionStorage.removeItem("gardener-weather");
  useStore.setState({
    locale: "en", unitSystem: "metric", backendUrl: URL_A, gardens: [GARDEN], activeGardenId: "g1", tasks: [], alertsDismissed: {},
    alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
    locationLat: 52.5, locationLon: 13.4, locationName: "Berlin", weatherApiKey: "",
  });
  list = { sources: [{ kind: "ha", state: "connected", since: iso(NOW) }], sensors: [AIR, HUM, RAIN, SOIL], limits: { maxSensors: 100, accepted: 4 } };
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
  stubBackend();
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
  sessionStorage.removeItem("gardener-weather");
});
afterAll(() => {
  vi.useRealTimers();
});

describe("getMeasuredWeather (pure)", () => {
  it("whole-garden sensors only: air and humidity with their 24 h extremes, rain today and over 7 days", () => {
    const sensors = [AIR, HUM, RAIN, SOIL];
    expect(measuredSeriesIds(sensors, [GARDEN])).toEqual(["air", "hum", "rain"]);
    const series = new Map(Object.entries(SERIES).map(([id, points]) => [id, { id, resolution: "hour", valueMode: "gauge", points } as SeriesDto]));
    const [m] = getMeasuredWeather(sensors, [GARDEN], series, NOW);
    // The bucket 30 h ago (2 °C … 25 °C) is out of the 24 h.
    expect(m.temperature).toMatchObject({ sensorIds: ["air"], min24: 8, max24: 17, stale: false });
    expect(m.humidity).toMatchObject({ min24: 55, max24: 80 });
    expect(m.rain?.week).toBe(9.5);
  });

  it("the rain row carries its sensor's silence and staleness", () => {
    const series = new Map<string, SeriesDto>([["rain", { id: "rain", resolution: "hour", valueMode: "counter", points: SERIES.rain }]]);
    const silent = { ...RAIN, silent: true, staleAfter: iso(NOW - H) };
    const [m] = getMeasuredWeather([silent], [GARDEN], series, NOW);
    expect(m.rain).toMatchObject({ stale: true, silent: true });
    expect(getMeasuredWeather([RAIN], [GARDEN], series, NOW)[0].rain).toMatchObject({ stale: false, silent: false });
  });

  it("\"today\" starts at the garden's local midnight, not UTC's", () => {
    // 01:30 on Kiritimati (UTC+14) is 11:30 UTC the day before: only rain since 00:00 there counts as today,
    // whatever zone the device running the test is in.
    const now = Date.parse("2026-07-10T11:30:00Z");
    const series = new Map<string, SeriesDto>([["rain", { id: "rain", resolution: "hour", valueMode: "counter", points: [[iso(Date.parse("2026-07-10T10:00:00Z")), 2], [iso(Date.parse("2026-07-10T09:00:00Z")), 5]] }]]);
    const [m] = getMeasuredWeather([{ ...RAIN, latest: { value: 1, at: iso(now) }, staleAfter: iso(now + H), assignment: { gardenId: "g1", assignedAt: iso(now - 30 * 86_400_000) } }], [GARDEN], series, now, "Pacific/Kiritimati");
    expect(m.rain?.today).toBe(2);
  });

  it("nothing without whole-garden sensors", () => {
    expect(getMeasuredWeather([SOIL], [GARDEN], new Map(), NOW)).toEqual([]);
  });
});

describe("the weather page", () => {
  it("shows the measured card beside the forecast, labelled as measured; a row opens the history", async () => {
    renderPage();
    const card = () => screen.getByRole("list", { name: "Measured in the garden" });
    await screen.findByRole("list", { name: "Measured in the garden" }, { timeout: 3000 });
    const rows = () => within(card()).getAllByRole("listitem");
    expect(rows().map((r) => n(r.querySelector("p")?.textContent))).toEqual(["Air temperature", "Humidity", "Rain today"]);
    // The 24 h extremes arrive with the hourly series.
    await waitFor(() => expect(n(rows()[0].textContent)).toContain("24 h: 8°C to 17°C"));
    expect(n(rows()[0].textContent)).toContain("12°C");
    expect(n(rows()[1].textContent)).toContain("24 h: 55% to 80%");
    expect(n(rows()[2].textContent)).toMatch(/^Rain today6\.5 mm7 days: 9\.5 mm/);
    expect(n(rows()[2].textContent)).toContain("Forecast today: 80% chance of rain");
    // The bed's soil temperature is not the garden's weather.
    expect(within(card()).queryByText(/soil/i)).toBeNull();
    expect(within(rows()[2]).queryByText("No data")).toBeNull();
    fireEvent.click(within(rows()[0]).getByRole("button", { name: "History: Air temperature" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Temperature (Air)" })).toBeInTheDocument();
  });

  it("measured rain of 5 mm or more says what fell instead of what is expected", async () => {
    // 6.5 mm in the last 24 h: the rain sensor's hourly sums.
    renderPage();
    expect(await screen.findByText(/6\.5\s?mm of rain fell in the garden in the last 24 hours/, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/Rain expected in the coming days/)).toBeNull();
  });

  it("a silent rain gauge says so on its row", async () => {
    list = { ...list, sensors: [AIR, HUM, { ...RAIN, silent: true, staleAfter: iso(NOW - H) }] };
    renderPage();
    await screen.findByRole("list", { name: "Measured in the garden" }, { timeout: 3000 });
    // The card remounts as the series arrive: query afresh each time.
    await waitFor(() => {
      const rows = within(screen.getByRole("list", { name: "Measured in the garden" })).getAllByRole("listitem");
      const rain = rows.find((r) => r.textContent?.startsWith("Rain today"));
      expect(rain && within(rain).queryByText("No data")).toBeTruthy();
    });
  });

  it("no card without a backend", async () => {
    useStore.setState({ backendUrl: null });
    renderPage();
    await screen.findByText(/Berlin/, undefined, { timeout: 3000 });
    expect(screen.queryByText("Measured in the garden")).toBeNull();
  });
});

describe("Heute's weather card", () => {
  const glance: GlanceState = {
    status: "ready",
    data: { temp: 9, description: "cloudy", icon: "03d", days: [0, 1, 2].map((i) => ({ date: toISODate(new Date(NOW + i * 86_400_000)), tempMin: 6, tempMax: 14, icon: "03d", description: "cloudy", precipitation: 10 })) },
  };
  const renderCard = () => render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider><MemoryRouter><WeatherCard glance={glance} /></MemoryRouter></ToastProvider>
    </I18nextProvider>,
  );

  it("one line with the measured air temperature and humidity, without the rain (the sensor card has it)", async () => {
    const { container } = renderCard();
    await waitFor(() => expect(container.querySelector("[data-measured-now]")).not.toBeNull());
    const line = n(container.querySelector("[data-measured-now]")!.textContent);
    expect(line).toMatch(/^Measured in the garden: Air 12°C · Humidity 64% · \d+ min ago$/);
  });

  it("another garden's sensors are not shown for the active one", async () => {
    useStore.setState({ gardens: [GARDEN, { ...GARDEN, id: "g2", name: "Allotment" }], activeGardenId: "g2" });
    const { container } = renderCard();
    // The list and the series arrive; the line stays away (g1's sensors only).
    await waitFor(() => expect(calls.some((c) => c.startsWith("/api/sensors/readings"))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelector("[data-measured-now]")).toBeNull();
  });

  it("nothing when the values are stale", async () => {
    list = { ...list, sensors: [{ ...AIR, staleAfter: iso(NOW - H) }, { ...HUM, staleAfter: iso(NOW - H) }] };
    const { container } = renderCard();
    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelector("[data-measured-now]")).toBeNull();
  });
});
