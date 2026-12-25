import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * Settings → Sensors against a stubbed backend (docs/design/iot.md §15 "E2E",
 * PR 1): accept a pending rain sensor (with the value-mode question), ignore
 * another; without a backend URL there is no sensor UI and no request.
 */

const BACKEND = "http://backend.test";
const NOW = new Date().toISOString();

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
async function stubBackend(page: Page) {
  const state = sensorState();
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

async function seed(page: Page, backendUrl: string | null) {
  await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate((url) => {
    const now = new Date().toISOString();
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", backendUrl: url, unitSystem: "metric",
        gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: now, updatedAt: now, beds: [] }],
        activeGardenId: "g1", tasks: [], harvests: [], customPlants: [], lastFrostDate: "2026-05-15", gridCellSizeCm: 30,
      },
      version: 8,
    }));
  }, backendUrl);
  await page.goto("/#/settings");
  await page.reload();
}

test.use({ viewport: { width: 1280, height: 900 } });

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
