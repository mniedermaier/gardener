import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * Settings → Sensors against a stubbed backend (docs/design/iot.md §15 "E2E",
 * PR 1): accept a pending rain sensor (with the value-mode question), ignore
 * another; without a backend URL there is no sensor UI and no request.
 * PR 2: assign a sensor to a bed created a moment ago and see it in the bed
 * panel and on the bed's overview card.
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
async function stubBackend(page: Page, state: ReturnType<typeof sensorState> = sensorState()) {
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
    if (url.pathname === "/api/sensors/readings") {
      const ids = url.searchParams.get("ids")!.split(",");
      const from = Date.parse(url.searchParams.get("from")!);
      const points = Array.from({ length: 24 }, (_, i) => [new Date(from + (144 + i) * 3_600_000).toISOString(), 40 - i / 2, 39, 41, 1]);
      return json({ series: ids.map((id) => ({ id, resolution: "hour", valueMode: "gauge", points })) });
    }
    if (url.pathname.endsWith("/assignment") && req.method() === "PUT") {
      const id = url.pathname.split("/")[3];
      const s = state.sensors.find((x) => x.id === id)!;
      // The bed was created after the last sync: the server stores it as an orphan.
      s.assignment = { ...body, assignedAt: new Date(Date.now() - 7 * 86_400_000).toISOString(), orphaned: true };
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

async function seed(page: Page, backendUrl: string | null, path = "/#/settings") {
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
  await page.goto(path);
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
    sensors: [sensor({ id: "ha-0000000000000009", status: "accepted", kind: "soil_moisture", name: "Bed probe", origin: "sensor.bed_probe", latest: { value: 33, at: NOW }, staleAfter: new Date(Date.now() + 86_400_000).toISOString() })] as Array<Record<string, unknown>>,
  };
}
