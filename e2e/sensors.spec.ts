import { test, expect, type Page, type Route } from "@playwright/test";
import { E2E_NOW, pinClock } from "./clock";

/**
 * Settings → Sensors against a stubbed backend (docs/design/iot.md §15 "E2E",
 * PR 1): accept a pending rain sensor (with the value-mode question), ignore
 * another; without a backend URL there is no sensor UI and no request.
 * PR 2: assign a sensor to a bed created a moment ago and see it in the bed
 * panel and on the bed's overview card.
 * PR 3: a dry bed shows an alert on Heute with the weather failing; "Add
 * watering task" adds one task; "Not today" hides a sensor alert and a
 * weather alert (on Heute and on the weather page, also after a reload).
 * PR 5: a valve's run is logged on the water page in one tap; a failed run
 * alerts on Heute with a check task; a dry bed being watered offers no water
 * task.
 */

const BACKEND = "http://backend.test";
const NOW = E2E_NOW.toISOString();

const sensor = (o: Record<string, unknown>) => ({
  source: "ha", status: "pending", valueMode: "gauge", unit: "%", reportsUnchanged: false, silent: false, latest: { value: 41, at: NOW }, ...o,
});

function sensorState() {
  return {
    sources: [{ kind: "ha", state: "connected", since: NOW }],
    limits: { maxSensors: 100, accepted: 0 },
    sensors: [
      sensor({ id: "ha-0000000000000001", kind: "soil_moisture", name: "Beet 1 Moisture", origin: "sensor.beet_1_moisture", device: { name: "Beet 1", key: "beet_1" } }),
      sensor({ id: "ha-0000000000000002", kind: "rain", valueMode: "counter", unit: "mm", name: "Rain today", origin: "sensor.rain_today", problem: "value_mode", latest: { value: 1.2, at: NOW } }),
      sensor({ id: "ha-0000000000000003", kind: "battery", name: "Beet 1 Battery", origin: "sensor.beet_1_battery", device: { name: "Beet 1", key: "beet_1" }, latest: { value: 87, at: NOW } }),
    ] as Array<Record<string, unknown>>,
  };
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, PATCH, PUT, HEAD, OPTIONS", "access-control-allow-headers": "*" };

/** A backend with Home Assistant connected; records every request. */
async function stubBackend(page: Page, state: ReturnType<typeof sensorState> = sensorState(), runs: Array<Record<string, unknown>> = []) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route(`${BACKEND}/**`, async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const body = req.postData() ? JSON.parse(req.postData()!) : undefined;
    requests.push({ method: req.method(), path: url.pathname + url.search, body });
    const json = (data: unknown, status = 200) => route.fulfill({ status, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (url.pathname === "/api/health") return json({ status: "ok" });
    if (url.pathname === "/api/sync") return req.method() === "GET" ? json({ gardens: [], tasks: [], savedAt: null }) : json({ ok: true, savedAt: NOW });
    if (url.pathname === "/api/media/missing") return json({ missing: [] });
    if (url.pathname === "/api/sensors") return json(state);
    if (url.pathname === "/api/sensors/runs") return json({ runs });
    if (url.pathname === "/api/sensors/readings") {
      const ids = url.searchParams.get("ids")!.split(",");
      // The last 24 hours of the range, whatever its length.
      const hour = Math.floor(Date.parse(url.searchParams.get("to")!) / 3_600_000) * 3_600_000;
      const points = Array.from({ length: 24 }, (_, i) => [new Date(hour - (23 - i) * 3_600_000).toISOString(), 40 - i / 2, 39, 41, 1]);
      return json({ series: ids.map((id) => ({ id, resolution: "hour", valueMode: "gauge", points })) });
    }
    if (url.pathname.endsWith("/assignment") && req.method() === "PUT") {
      const id = url.pathname.split("/")[3];
      const s = state.sensors.find((x) => x.id === id)!;
      // The bed was created after the last sync: the server stores it as an orphan.
      s.assignment = { ...body, assignedAt: new Date(E2E_NOW.getTime() - 7 * 86_400_000).toISOString(), orphaned: true };
      return json(s.assignment);
    }
    if (url.pathname.startsWith("/api/sensors/") && req.method() === "PATCH") {
      const id = url.pathname.split("/").pop();
      const s = state.sensors.find((x) => x.id === id)!;
      Object.assign(s, body, { problem: undefined });
      state.limits.accepted = state.sensors.filter((x) => x.status === "accepted").length;
      return json(s);
    }
    return json({ error: "Not found" }, 404);
  });
  return requests;
}

async function seed(page: Page, backendUrl: string | null, path = "/#/settings", extra: Record<string, unknown> = {}, opts: { weather?: boolean } = {}) {
  if (!opts.weather) await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate(([url, more]) => {
    const now = new Date().toISOString();
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", backendUrl: url, unitSystem: "metric",
        gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: now, updatedAt: now, beds: [] }],
        activeGardenId: "g1", tasks: [], harvests: [], customPlants: [], lastFrostDate: "2026-05-15", gridCellSizeCm: 30,
        ...more,
      },
      version: 8,
    }));
  }, [backendUrl, extra] as const);
  await page.goto(path);
  await page.reload();
}

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeEach(({ page }) => pinClock(page));

test("accept a pending rain sensor after choosing how it counts, ignore another", async ({ page }) => {
  const requests = await stubBackend(page);
  await seed(page, BACKEND);
  const section = page.getByRole("region", { name: "Sensors" });
  await expect(section.getByText("Home Assistant connected")).toBeVisible({ timeout: 10000 });
  await expect(section.getByRole("region", { name: "Newly found" }).getByText("Rain today")).toBeVisible();

  await section.getByRole("button", { name: "Use “Rain today”" }).click();
  const dialog = page.getByRole("dialog", { name: "Rain today" });
  await expect(dialog.getByRole("button", { name: "Use" })).toBeDisabled();
  await dialog.getByLabel("As a total that resets (e.g. daily)").check();
  await dialog.getByRole("button", { name: "Use" }).click();
  await expect(dialog).toBeHidden();
  await expect(section.getByRole("region", { name: "In use" }).getByText("Rain today")).toBeVisible();
  expect(requests.find((r) => r.method === "PATCH")).toEqual({ method: "PATCH", path: "/api/sensors/ha-0000000000000002", body: { status: "accepted", valueMode: "counter" } });

  await section.getByRole("button", { name: "Ignore “Beet 1 Battery”" }).click();
  await expect(section.getByRole("button", { name: /^Ignored/ })).toBeVisible();
  await expect(section.getByRole("region", { name: "Newly found" }).getByText("Beet 1 Battery")).toBeHidden();
  expect(requests.filter((r) => r.method === "PATCH").at(-1)).toMatchObject({ body: { status: "ignored" } });
  expect(requests.some((r) => r.path.includes("discover=1"))).toBe(true);
});

test("no backend URL: no sensor UI and no /api/sensors request", async ({ page }) => {
  const sensorRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/sensors")) sensorRequests.push(req.url());
  });
  await seed(page, null);
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible({ timeout: 10000 });
  await page.waitForTimeout(1500);
  await expect(page.getByRole("region", { name: "Sensors" })).toHaveCount(0);
  expect(sensorRequests).toEqual([]);
});

test("assign a sensor in use to a freshly created bed and see it in the bed panel and on the overview card", async ({ page }) => {
  const requests = await stubBackend(page, sensorStateProbe());
  await seed(page, BACKEND, "/#/planner");

  await page.getByRole("button", { name: "Add bed" }).first().click();
  const bedDialog = page.getByRole("dialog");
  await bedDialog.locator("input").first().fill("Fresh bed");
  await bedDialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Fresh bed" })).toBeVisible();

  const panel = page.getByRole("region", { name: "Sensors" });
  await expect(panel.getByText("No sensor measures in this bed yet.")).toBeVisible({ timeout: 10000 });
  await panel.getByRole("button", { name: "Assign sensor" }).click();
  const dialog = page.getByRole("dialog", { name: "Assign sensor" });
  await dialog.getByRole("radio", { name: /Bed probe/ }).check();
  await dialog.getByRole("button", { name: "Assign" }).click();
  await expect(dialog).toBeHidden();

  const put = requests.find((r) => r.method === "PUT")!;
  expect(put.path).toBe("/api/sensors/ha-0000000000000009/assignment");
  expect(put.body).toMatchObject({ gardenId: "g1" });
  const bedId = (put.body as { bedId: string }).bedId;
  expect(bedId).toBeTruthy();

  // Orphaned on the server (not synced yet), shown here at once because the bed exists on this device.
  const meter = panel.getByRole("meter");
  await expect(meter).toHaveAttribute("aria-valuenow", "33");
  await expect(meter).toHaveAttribute("aria-label", /Soil moisture · Fresh bed: 33\s?%/);
  await expect(panel.getByRole("img", { name: /Soil moisture, last 7 days/ })).toBeVisible();
  expect(requests.some((r) => r.path.startsWith("/api/sensors/readings") && r.path.includes("ha-0000000000000009") && r.path.includes("resolution=hour"))).toBe(true);

  await page.getByRole("button", { name: "All beds" }).click();
  const card = page.getByRole("article").filter({ hasText: "Fresh bed" });
  await expect(card.getByRole("list", { name: "Sensors" })).toContainText(/33\s?%/);
});

/** The list for the assignment test: one moisture sensor in use, no place yet; PUT answers update it. */
function sensorStateProbe(): ReturnType<typeof sensorState> {
  return {
    sources: [{ kind: "ha", state: "connected", since: NOW }],
    limits: { maxSensors: 100, accepted: 1 },
    sensors: [sensor({ id: "ha-0000000000000009", status: "accepted", kind: "soil_moisture", name: "Bed probe", origin: "sensor.bed_probe", latest: { value: 33, at: NOW }, staleAfter: new Date(E2E_NOW.getTime() + 86_400_000).toISOString() })] as Array<Record<string, unknown>>,
  };
}

// ---- PR 3: alerts on Heute --------------------------------------------------

const BED = { id: "b1", name: "Beet 1", width: 2, height: 2, cells: [], plantings: [], environmentType: "raised_bed" };

/** One moisture sensor on "Beet 1", dry (22 % below its own 40 %), fresh. */
function sensorStateDry(): ReturnType<typeof sensorState> {
  return {
    sources: [{ kind: "ha", state: "connected", since: NOW }],
    limits: { maxSensors: 100, accepted: 1 },
    sensors: [sensor({
      id: "ha-0000000000000010", status: "accepted", kind: "soil_moisture", name: "Beet probe", origin: "sensor.beet_probe",
      latest: { value: 22, at: NOW }, staleAfter: new Date(E2E_NOW.getTime() + 86_400_000).toISOString(),
      assignment: { gardenId: "g1", bedId: "b1", assignedAt: new Date(E2E_NOW.getTime() - 7 * 86_400_000).toISOString(), dryBelowPct: 40 },
    })] as Array<Record<string, unknown>>,
  };
}

const storedTasks = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("gardener-storage") ?? "{}").state?.tasks ?? []) as Array<{ type: string; bedId?: string; title: string }>);

test("a dry bed shows an alert on Heute with the weather failing; Add watering task adds one task; Not today hides it", async ({ page }) => {
  await stubBackend(page, sensorStateDry());
  // A location, so the weather is configured; its requests fail (seed aborts them).
  await seed(page, BACKEND, "/#/", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], locationLat: 52.5, locationLon: 13.4 });

  const card = page.getByRole("region", { name: "Sensors" });
  const alert = card.getByText("Beet 1: soil is dry");
  await expect(alert).toBeVisible({ timeout: 10000 });
  await expect(card.getByText(/Soil moisture 22\s?%, dry below 40\s?%/)).toBeVisible();

  await card.getByRole("button", { name: "Add watering task: Beet 1" }).click();
  await expect(card.getByRole("button", { name: "Watering planned for today: Beet 1" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Add watering task: Beet 1" })).toHaveCount(0);
  await expect.poll(async () => (await storedTasks(page)).filter((t) => t.type === "water" && t.bedId === "b1")).toHaveLength(1);
  // The task is on Heute's list too.
  await expect(page.getByText("Water · Beet 1").first()).toBeVisible();

  await card.getByRole("button", { name: "Not today: Beet 1: soil is dry" }).click();
  await expect(alert).toBeHidden();
  await page.reload();
  await expect(page.getByRole("region", { name: "Sensors" }).getByRole("link", { name: /Driest bed/ })).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("Beet 1: soil is dry")).toHaveCount(0);
  expect((await storedTasks(page)).filter((t) => t.type === "water")).toHaveLength(1);
});

/** Open-Meteo with two frost nights from tomorrow. */
function openMeteo() {
  const time: string[] = [];
  for (let d = 0; d < 7; d++) {
    const day = new Date(E2E_NOW);
    day.setDate(day.getDate() + d);
    time.push(`${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`);
  }
  return {
    current: { temperature_2m: 6, apparent_temperature: 4, relative_humidity_2m: 78, weather_code: 3, wind_speed_10m: 11, is_day: 1 },
    daily: {
      time, weather_code: [3, 0, 0, 2, 3, 3, 3],
      temperature_2m_max: [9, 6, 5, 9, 10, 11, 12], temperature_2m_min: [4, -2, -3, 4, 5, 6, 6],
      precipitation_probability_max: [10, 0, 0, 10, 20, 20, 20], precipitation_sum: [0, 0, 0, 0, 0, 0, 0],
    },
  };
}

test("Not today hides a weather alert on Heute and on the weather page, also after a reload", async ({ page }) => {
  await page.route(/api\.open-meteo\.com\/v1\/forecast/, (r) => r.fulfill({ json: openMeteo() }));
  await page.route(/openweathermap|nominatim/, (r) => r.abort());
  await seed(page, null, "/#/", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], locationLat: 52.5, locationLon: 13.4, locationName: "Berlin" }, { weather: true });

  const weather = page.getByRole("region", { name: "Weather" });
  const notToday = weather.getByRole("button", { name: /^Not today: .*frost/i });
  await expect(notToday).toBeVisible({ timeout: 10000 });
  await notToday.click();
  await expect(weather.getByRole("button", { name: /^Not today: .*frost/i })).toHaveCount(0);
  await expect(page.getByText("Hidden until tomorrow")).toBeVisible();

  await page.goto("/#/weather");
  await expect(page.getByRole("heading", { name: "Weather", level: 1 })).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("region", { name: /alerts/i }).getByText(/frost/i)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Weather", level: 1 })).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("button", { name: /^Not today: .*frost/i })).toHaveCount(0);
});

// ---- PR 5: irrigation runs --------------------------------------------------

const VALVE_ID = "ha-0000000000000020";
/** A valve on "Beet 1" (closed, or open now), optionally with the dry probe next to it. */
function sensorStateValve(open = false, withDryProbe = false): ReturnType<typeof sensorState> {
  const valve = sensor({
    id: VALVE_ID, status: "accepted", kind: "valve", unit: "", name: "Beet valve", origin: "valve.beet_1",
    latest: { value: open ? 1 : 0, at: NOW },
    assignment: { gardenId: "g1", bedId: "b1", assignedAt: new Date(E2E_NOW.getTime() - 7 * 86_400_000).toISOString() },
  });
  const sensors = withDryProbe ? [...sensorStateDry().sensors, valve] : [valve];
  return { sources: [{ kind: "ha", state: "connected", since: NOW }], limits: { maxSensors: 100, accepted: sensors.length }, sensors };
}
const ago = (min: number) => new Date(E2E_NOW.getTime() - min * 60_000).toISOString();
const storedWater = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("gardener-storage") ?? "{}").state?.waterEntries ?? []) as Array<Record<string, unknown>>);

test("a valve's run is logged on the water page in one tap and stays logged after a reload", async ({ page }) => {
  const started = ago(120);
  const requests = await stubBackend(page, sensorStateValve(), [{ sensorId: VALVE_ID, started, ended: ago(95), liters: 42, outcome: "ok" }]);
  await seed(page, BACKEND, "/#/water-log", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], waterEntries: [] });

  const card = page.getByRole("region", { name: "Automatic irrigation" });
  await expect(card.getByText("Beet 1", { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(card.getByText(/25\smins/)).toBeVisible();
  await card.getByRole("button", { name: /^Log 42\sl: Beet 1, / }).click();
  await expect(card.getByText("Logged")).toBeVisible();
  await expect.poll(async () => storedWater(page)).toEqual([expect.objectContaining({ bedId: "b1", liters: 42, method: "drip", duration: 25, irrigationRunId: `${VALVE_ID}@${started}` })]);
  // In the log below as a drip entry.
  await expect(page.getByRole("region", { name: "Log" }).getByText(/Drip line/).first()).toBeVisible();
  // Read-only towards the devices: only GETs went to the sensor API.
  expect(requests.filter((r) => r.path.startsWith("/api/sensors") && r.method !== "GET")).toEqual([]);

  await page.reload();
  await expect(page.getByRole("region", { name: "Automatic irrigation" }).getByText("Logged")).toBeVisible({ timeout: 10000 });
});

test("a failed run alerts on Heute with a check task; a dry bed being watered offers no water task", async ({ page }) => {
  await stubBackend(page, sensorStateValve(), [{ sensorId: VALVE_ID, started: ago(40), ended: ago(35), outcome: "no_flow" }]);
  await seed(page, BACKEND, "/#/", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], locationLat: 52.5, locationLon: 13.4 });
  const card = page.getByRole("region", { name: "Sensors" });
  await expect(card.getByText("Beet 1: irrigation problem")).toBeVisible({ timeout: 10000 });
  await expect(card.getByText(/but no water flowed/)).toBeVisible();
  await card.getByRole("button", { name: "Add check task: Beet 1" }).click();
  await expect(card.getByRole("button", { name: "Check planned for today: Beet 1" })).toBeVisible();
  await expect.poll(async () => (await storedTasks(page)).filter((t) => t.title === "Check irrigation · Beet 1")).toHaveLength(1);

  // The valve is open now and the bed is dry: the alert says so, no water task.
  const page2 = await page.context().newPage();
  await stubBackend(page2, sensorStateValve(true, true), [{ sensorId: VALVE_ID, started: ago(10), liters: 9, outcome: "running" }]);
  await seed(page2, BACKEND, "/#/", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], locationLat: 52.5, locationLon: 13.4 });
  const card2 = page2.getByRole("region", { name: "Sensors" });
  await expect(card2.getByText("Beet 1: soil is dry")).toBeVisible({ timeout: 10000 });
  await expect(card2.getByText(/^Irrigation running since/)).toBeVisible();
  await expect(card2.getByRole("button", { name: "Add watering task: Beet 1" })).toHaveCount(0);
});


// ---- PR 6: map badges, the detail chart, measured weather ------------------------------

const BIG_BED = { ...BED, width: 4, height: 6 };
const BED_2 = { id: "b2", name: "Beet 2", width: 4, height: 6, cells: [], plantings: [], environmentType: "outdoor_bed" };
const siteOf = (ids: string[]) => ({
  version: 1, northDeg: 0, snapStepCm: 50, snap: true, updatedAt: NOW,
  objects: ids.map((id, i) => ({ id: `so-${id}`, kind: "bed", bedId: id, x: i * 200, y: 0, rotationDeg: 0, z: 100, updatedAt: NOW })),
});

/** The dry probe on Beet 1, a probe on Beet 2, an air sensor and a rain gauge for the whole garden. */
function sensorStateMap(): ReturnType<typeof sensorState> {
  const state = sensorStateDry();
  const fresh = new Date(E2E_NOW.getTime() + 86_400_000).toISOString();
  const assignedAt = new Date(E2E_NOW.getTime() - 400 * 86_400_000).toISOString();
  state.sensors.push(
    sensor({ id: "ha-0000000000000011", status: "accepted", kind: "soil_moisture", name: "Beet 2 probe", origin: "sensor.b2", latest: { value: 48, at: NOW }, staleAfter: fresh, assignment: { gardenId: "g1", bedId: "b2", assignedAt } }),
    sensor({ id: "ha-0000000000000012", status: "accepted", kind: "temperature", medium: "air", unit: "°C", name: "Garden air", origin: "sensor.air", latest: { value: 14, at: NOW }, staleAfter: fresh, assignment: { gardenId: "g1", assignedAt } }),
    sensor({ id: "ha-0000000000000013", status: "accepted", kind: "rain", valueMode: "counter", unit: "mm", name: "Rain gauge", origin: "sensor.rain", latest: { value: 0.4, at: NOW }, staleAfter: fresh, assignment: { gardenId: "g1", assignedAt } }),
  );
  state.limits.accepted = state.sensors.length;
  return state;
}

test("a sensor badge on the map opens the history; a range switch asks for the new window", async ({ page }) => {
  const requests = await stubBackend(page, sensorStateMap());
  await seed(page, BACKEND, "/#/map", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BIG_BED, BED_2], site: siteOf(["b1", "b2"]) }] });

  const badge = page.getByRole("button", { name: /^Soil moisture 22\s?%, .*Beet 1\. Beet 1: soil is dry\. History$/ });
  await expect(badge).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("button", { name: /^Soil moisture 48\s?%/ })).toBeVisible();
  await expect(page.locator("[data-site-badge-legend]").getByText("Whole garden")).toBeVisible();

  await badge.click();
  const dialog = page.getByRole("dialog", { name: "Soil moisture · Beet 1" });
  await expect(dialog).toBeVisible();
  // The bed is not selected by the tap: no inspector, the URL unchanged.
  await expect(page).toHaveURL(/#\/map$/);
  const chart = dialog.getByRole("slider", { name: /^Soil moisture, last 7 days: between/ });
  await expect(chart).toBeVisible();
  const auto = () => requests.filter((r) => r.path.startsWith("/api/sensors/readings") && r.path.includes("resolution=auto"));
  await expect.poll(() => auto().length).toBe(1);

  await dialog.getByRole("radio", { name: "30 days" }).click();
  await expect(dialog.getByRole("slider", { name: /last 30 days/ })).toBeVisible();
  await expect.poll(() => auto().length).toBe(2);
  const q = new URL(`${BACKEND}${auto()[1].path}`).searchParams;
  expect((Date.parse(q.get("to")!) - Date.parse(q.get("from")!)) / 86_400_000).toBeCloseTo(30, 0);
  expect(q.get("ids")).toBe("ha-0000000000000010");

  await dialog.getByRole("button", { name: "Show as table" }).click();
  await expect(dialog.getByRole("table")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The Sensors layer switch hides the badges.
  await page.getByRole("button", { name: "Sensors", exact: true }).click();
  await expect(page).toHaveURL(/sensors=0/);
  await expect(badge).toHaveCount(0);
});

test("the weather page shows what the garden measured beside the forecast", async ({ page }) => {
  await page.route(/api\.open-meteo\.com\/v1\/forecast/, (r) => r.fulfill({ json: openMeteo() }));
  await page.route(/openweathermap|nominatim/, (r) => r.abort());
  await stubBackend(page, sensorStateMap());
  await seed(page, BACKEND, "/#/weather", { gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: NOW, updatedAt: NOW, beds: [BED] }], locationLat: 52.5, locationLon: 13.4, locationName: "Berlin" }, { weather: true });

  const measured = page.getByRole("list", { name: "Measured in the garden" });
  await expect(measured).toBeVisible({ timeout: 10000 });
  await expect(measured.getByText("Air temperature")).toBeVisible();
  await expect(measured.getByText(/^14\s?°C$/)).toBeVisible();
  await expect(measured.getByText("Rain today")).toBeVisible();
  await expect(measured.getByText(/Forecast today: 10\s?% chance of rain/)).toBeVisible();
  await measured.getByRole("button", { name: "History: Air temperature" }).click();
  await expect(page.getByRole("dialog", { name: "Temperature (Air)" })).toBeVisible();
});
