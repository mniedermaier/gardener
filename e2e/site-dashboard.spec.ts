import { test, expect, type Page } from "@playwright/test";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

/**
 * The dashboard map with a property map, and the sun layer (docs/design/property-map.md §11, §9.1).
 * Without a placed bed, Heute keeps the packed plan (the other specs cover it unchanged).
 */

async function seed(page: Page, extra: Record<string, unknown> = {}) {
  await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate((extraState) => {
    const now = new Date().toISOString();
    const state = {
      state: {
        locale: "en",
        gardens: [{
          id: "g1",
          name: "Home",
          season: "2026",
          beds: [
            { id: "b1", name: "Tomatoes", x: 0, y: 0, width: 4, height: 8, environmentType: "raised_bed", cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [] },
            { id: "b2", name: "Roots", x: 0, y: 1, width: 4, height: 6, cells: [], plantings: [] },
          ],
          createdAt: now,
          updatedAt: now,
        }],
        activeGardenId: "g1",
        tasks: [],
        harvests: [],
        customPlants: [],
        lastFrostDate: "2026-05-15",
        gridCellSizeCm: 30,
        locationLat: 52.52,
        locationLon: 13.405,
        ...extraState,
      },
      version: 8,
    };
    localStorage.setItem("gardener-storage", JSON.stringify(state));
  }, extra);
  await page.reload();
}

async function createMap(page: Page) {
  await page.goto("/#/map");
  await page.getByRole("button", { name: "Create map" }).click();
  await expect(page.locator('[data-site-object="so-bed-b1"]')).toBeVisible();
  await page.waitForTimeout(300);
}

for (const [name, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]] as const) {
  test.describe(`dashboard map, ${name}`, () => {
    test.use({ viewport });

    test("a garden with a map shows its plan on Heute; tapping a bed opens it in the planner", async ({ page }) => {
      await seed(page);
      await page.goto("/#/");
      // No map yet: the packed plan and the hint.
      await expect(page.locator("[data-site-hint]")).toBeVisible();
      await expect(page.locator("[data-site-overview]")).toHaveCount(0);

      await createMap(page);
      await page.goto("/#/");
      const plan = page.locator("[data-site-overview]");
      await expect(plan).toBeVisible();
      await expect(page.locator("[data-site-hint]")).toHaveCount(0);
      // The bed's link for Tab and screen readers; the pointer lands on its padded copy above it.
      await expect(page.getByRole("link", { name: /^Tomatoes/ })).toHaveAttribute("href", "#/planner?bed=b1");
      const bed = page.locator('[data-site-overview-hit="b1"]');
      const box = (await bed.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await bed.click();
      await expect(page).toHaveURL(/#\/planner\?bed=b1$/);
    });
  });
}

test.describe("sun layer", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("the Sun toggle shows the dial and the time slider; Back leaves the map with it on", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.locator("[data-site-sun-button]").click();
    await expect(page).toHaveURL(/sun=1/);
    await expect(page.locator("[data-site-sun-dial]")).toBeVisible();
    const slider = page.getByRole("slider", { name: "Time of day" });
    await expect(slider).toBeVisible();
    await slider.focus();
    const before = await slider.getAttribute("aria-valuetext");
    await page.keyboard.press("ArrowRight");
    await expect(slider).not.toHaveAttribute("aria-valuetext", before!);
    await page.goBack();
    await expect(page).not.toHaveURL(/#\/map/);
  });
});
