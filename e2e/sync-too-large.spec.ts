import { test, expect, type Page } from "./clock";

/**
 * A snapshot the backend refuses with 413 (backend/src/limits.ts BODY_LIMITS.sync):
 * the top bar names the reason and one toast explains it, also when the next
 * push is refused again.
 */

const BACKEND = "http://backend.test";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, HEAD, OPTIONS", "access-control-allow-headers": "*" };

async function stubBackend(page: Page) {
  const pushes: number[] = []; // body sizes of the refused pushes
  await page.route(`${BACKEND}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const json = (data: unknown, status = 200) => route.fulfill({ status, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (url.pathname === "/api/health") return json({ status: "ok" });
    if (url.pathname === "/api/sync" && req.method() === "GET") return json({ gardens: [], tasks: [], savedAt: null });
    if (url.pathname === "/api/sync") {
      pushes.push(req.postDataBuffer()?.length ?? 0);
      return json({ error: "Request body too large" }, 413);
    }
    if (url.pathname === "/api/sensors") return json({ sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } });
    return json({ error: "Not found" }, 404);
  });
  return pushes;
}

test("a push refused as too large: the top bar says so and one toast explains it", async ({ page }) => {
  await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  const pushes = await stubBackend(page);
  await page.addInitScript((url) => {
    if (sessionStorage.getItem("__seeded")) return;
    sessionStorage.setItem("__seeded", "1");
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", backendUrl: url, unitSystem: "metric", activeGardenId: "g1", tasks: [], harvests: [], customPlants: [],
        gardens: [{ id: "g1", name: "Home", season: "2026", createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-01T08:00:00.000Z", beds: [] }],
      },
      version: 8,
    }));
  }, BACKEND);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#/settings");
  await expect(page.getByRole("status", { name: "Connected to the server" })).toBeVisible({ timeout: 10_000 });

  const units = page.getByRole("radiogroup", { name: "Units" });
  await units.getByRole("radio", { name: "Imperial (US)" }).click();
  await expect(page.getByRole("status", { name: "Data too large for the server – changes stay on this device" })).toBeVisible({ timeout: 10_000 });
  const toast = page.getByText("Sync failed: your data is larger than the server accepts.", { exact: false });
  await expect(toast).toHaveCount(1);

  await expect.poll(() => pushes.length).toBe(1);

  // "metric" is shorter than "imperial": the smaller snapshot is tried, refused again, still one toast.
  await units.getByRole("radio", { name: "Metric" }).click();
  await expect.poll(() => pushes.length, { timeout: 10_000 }).toBe(2);
  expect(pushes[1]).toBeLessThan(pushes[0]);
  await expect(toast).toHaveCount(1);

  // Back to the larger one: not resent (the push debounce is 2 s; wait past it on the page clock).
  await units.getByRole("radio", { name: "Imperial (US)" }).click();
  await page.clock.runFor(5_000);
  await page.waitForTimeout(500);
  expect(pushes).toHaveLength(2);
  await expect(page.getByRole("status", { name: "Data too large for the server – changes stay on this device" })).toBeVisible();
});
