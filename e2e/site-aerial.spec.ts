import { test, expect, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

/**
 * The aerial image (docs/design/property-map.md §18 PR 4): import a real PNG,
 * calibrate 10 m between its two marked crosses, and check that a bed is
 * drawn at that scale. Real decoding and encoding in the browser.
 */

const AERIAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "aerial.png");
/** The crosses in aerial.png (1200 × 800 px): 500 px apart, so 10 m gives 2 cm per px. */
const CROSS_A = [300, 400];
const CROSS_B = [800, 400];

async function seed(page: Page) {
  await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en",
        gardens: [{
          id: "g1", name: "Home", season: "2026", createdAt: now, updatedAt: now,
          beds: [
            { id: "b1", name: "Tomatoes", x: 0, y: 0, width: 4, height: 8, environmentType: "raised_bed", cells: [], plantings: [] },
            { id: "b2", name: "Roots", x: 0, y: 1, width: 4, height: 6, cells: [], plantings: [] },
          ],
        }],
        activeGardenId: "g1", tasks: [], harvests: [], customPlants: [], lastFrostDate: "2026-05-15", gridCellSizeCm: 30, unitSystem: "metric",
      },
      version: 8,
    }));
  });
  await page.reload();
}

const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("gardener-storage")!).state.gardens[0].site);

/** A point of the image (image px) on the screen. */
async function onImage(page: Page, p: number[]) {
  const box = (await page.locator("[data-site-image] image").boundingBox())!;
  return { x: box.x + (p[0] / 1200) * box.width, y: box.y + (p[1] / 800) * box.height };
}

test.describe("aerial image, desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("import a PNG, calibrate 10 m between two marked points, a bed is drawn at that scale", async ({ page }) => {
    await seed(page);
    await page.goto("/#/map");
    await page.getByRole("button", { name: "Create map" }).click();
    await expect(page.locator('[data-site-object="so-bed-b1"]')).toBeVisible();

    await page.getByRole("button", { name: "Aerial image" }).click();
    await expect(page.getByText("Location data in the file is removed.").first()).toBeVisible();
    await page.locator("[data-site-image-input]").setInputFiles(AERIAL);

    // Calibrate mode: the picture only, at its stored size (1200 px wide, under the 3072 px cap).
    await expect(page.locator("[data-site-calibrate-bar]")).toBeVisible();
    await expect(page).toHaveURL(/mode=calibrate/);
    await expect(page.locator("[data-site-image] image")).toBeVisible();
    await expect(page.locator("[data-site-object]")).toHaveCount(0);

    const a = await onImage(page, CROSS_A);
    await page.mouse.click(a.x, a.y);
    await expect(page.locator('[data-site-handle="calibrate-a"]')).toBeVisible();
    const b = await onImage(page, CROSS_B);
    await page.mouse.click(b.x, b.y);
    await expect(page.locator('[data-site-handle="calibrate-b"]')).toBeVisible();
    await page.getByLabel(/Distance between the points/).fill("10");
    await expect(page.locator("[data-site-calibrate-result]")).toHaveText(/1 px ≈ 2(\.0)?\s*cm/);
    await page.getByRole("button", { name: "Save" }).click();

    // The map has beds: the image is centred on them and Align mode follows; Done locks it.
    await expect(page.locator("[data-site-align-bar]")).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page).not.toHaveURL(/mode=/);

    await page.waitForTimeout(300);
    const site = await stored(page);
    expect(site.image.widthPx).toBe(1200);
    expect(site.image.heightPx).toBe(800);
    expect(site.image.cmPerPx).toBeGreaterThan(1.96);
    expect(site.image.cmPerPx).toBeLessThan(2.04);
    expect(site.image.locked).toBe(true);
    expect(site.image.ref).toMatch(/^photo:site-[0-9a-z]{21}$/);

    // Place a bed at that scale: take Roots off the map and place it again from the tray.
    await page.locator('[data-site-object="so-bed-b2"]').click();
    await page.getByRole("button", { name: "Remove from map" }).click();
    await expect(page.locator('[data-site-object="so-bed-b2"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Place “Roots” on the map" }).click();
    await expect(page.locator('[data-site-object="so-bed-b2"]')).toBeVisible();

    // Roots is 4 cells × 30 cm = 120 cm wide: 60 image px at 2 cm per px, 5 % of the image's width.
    // Poll: placing the bed may re-render or re-fit the view, so measure once both boxes have settled.
    const ratios = async () => {
      const img = await page.locator("[data-site-image] image").boundingBox();
      const bed = await page.locator('[data-site-object="so-bed-b2"] rect').first().boundingBox();
      if (!img || !bed) return { w: 0, h: 0 };
      return { w: bed.width / img.width, h: bed.height / img.height };
    };
    await expect.poll(async () => (await ratios()).w, { timeout: 5000 }).toBeGreaterThan(0.048);
    const r = await ratios();
    expect(r.w).toBeLessThan(0.052);
    expect(r.h).toBeGreaterThan((180 / 1600) * 0.96);
    expect(r.h).toBeLessThan((180 / 1600) * 1.04);
  });

  test("the image survives a reload and its blob is not in localStorage", async ({ page }) => {
    await seed(page);
    await page.goto("/#/map");
    await page.getByRole("button", { name: "Create map" }).click();
    await page.getByRole("button", { name: "Aerial image" }).click();
    await page.locator("[data-site-image-input]").setInputFiles(AERIAL);
    await expect(page.locator("[data-site-calibrate-bar]")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator("[data-site-image-uncalibrated]")).toBeVisible();
    await page.waitForTimeout(300);
    const raw = await page.evaluate(() => localStorage.getItem("gardener-storage")!);
    expect(raw.length).toBeLessThan(20_000);
    expect(raw).not.toContain("data:image");
    await page.reload();
    await expect(page.locator("[data-site-image] image")).toBeVisible();
  });
});
