import { test, expect, type Page } from "./clock";
import { readFileSync } from "node:fs";

/**
 * Issue #94: Settings › Einheiten switches the whole app to imperial. Stored
 * values stay metric (the seeded v4 state migrates to metric + EUR), only what
 * is shown changes: harvest weights in lb, the frost threshold in °F.
 */

const demoState = JSON.parse(readFileSync(new URL("./fixtures/demo-state.json", import.meta.url), "utf8")) as Record<string, unknown>;

// Mid-August, local time: the fixture's May plantings are ripe, whatever the test date.
test.use({ now: new Date("2026-08-20T10:00:00") });

async function seed(page: Page) {
  await page.route(/open-meteo\.com|openweathermap\.org/, (r) => r.abort());
  await page.addInitScript((state) => {
    if (sessionStorage.getItem("__seeded")) return;
    sessionStorage.setItem("__seeded", "1");
    localStorage.clear();
    localStorage.setItem("gardener-storage", JSON.stringify({ state, version: 4 }));
  }, demoState);
}

test.use({ viewport: { width: 1440, height: 900 } });

test("switching to imperial shows harvests in lb and the frost threshold in °F", async ({ page }) => {
  await seed(page);

  // Existing data (store v4) keeps metric: no surprise switch.
  await page.goto("/#/harvest");
  await expect(page.locator("main h1").first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("main").getByText(/\d\s?kg/).first()).toBeVisible();
  await expect(page.locator("main").getByText(/\d\s?lb\b/)).toHaveCount(0);

  await page.goto("/#/settings");
  const units = page.getByRole("radiogroup", { name: "Einheiten" });
  await expect(units).toBeVisible({ timeout: 10_000 });
  await expect(units.getByRole("radio", { name: "Metrisch" })).toHaveAttribute("aria-checked", "true");
  await units.getByRole("radio", { name: "Imperial (US)" }).click();
  await expect(page.getByLabel("Schwellwert (°F)")).toHaveValue("36");
  await expect(page.getByLabel("Rastergröße (in)")).toBeVisible();

  await page.goto("/#/harvest");
  await expect(page.locator("main h1").first()).toBeVisible();
  await expect(page.locator("main").getByText(/\d\s?lb\b/).first()).toBeVisible();
  await expect(page.locator("main").getByText(/\d\s?kg\b/)).toHaveCount(0);

  // The choice survives a reload (persisted).
  await page.reload();
  await expect(page.locator("main").getByText(/\d\s?lb\b/).first()).toBeVisible({ timeout: 10_000 });
});
