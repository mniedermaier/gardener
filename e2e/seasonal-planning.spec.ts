import { test, expect, type Page } from "@playwright/test";

/**
 * Seasonal planning (design docs/design/seasonal-planning.md §4, PR 3):
 * the time bar, plans in a coming month, Now unchanged, the overlap warning,
 * and the inspector timeline in the mobile sheet.
 *
 * The bed holds one leek planted today (an old v3 state: the migration turns
 * the cell into a growing planting). Leek stands ~150 days, so a plan in this
 * month on its cell overlaps it.
 */
async function seed(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const state = {
      state: {
        locale: "en",
        gardens: [{
          id: "g1",
          name: "Plan Garden",
          season: String(now.getFullYear()),
          beds: [{
            id: "b1", name: "Main bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed",
            cells: [{ cellX: 0, cellY: 0, plantId: "leek", plantedDate: today }],
          }],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        }],
        activeGardenId: "g1",
        tasks: [], harvests: [], journalEntries: [], weatherHistory: [], customPlants: [], expenses: [],
        seeds: [], soilTests: [], amendments: [], pests: [], waterEntries: [], animals: [], animalProducts: [],
        feedEntries: [], healthEvents: [], pantryItems: [], seasonArchives: [],
        weatherApiKey: "", locationLat: null, locationLon: null, locationName: "",
        lastFrostDate: "2026-05-15", gridCellSizeCm: 30, backendUrl: null, theme: "system",
        alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
      },
      version: 3,
    };
    localStorage.setItem("gardener-storage", JSON.stringify(state));
  });
  // Same document, only the hash changes: reload so the store hydrates from the seed.
  await page.goto("/#/planner?bed=b1");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Main bed" })).toBeVisible({ timeout: 10000 });
}

const cell = (page: Page, x: number, y: number) => page.locator(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`);

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("plan lettuce next season; Now shows the bed unchanged", async ({ page }) => {
    await seed(page);
    const timeBar = page.getByRole("group", { name: "Time view" });
    await expect(timeBar.getByRole("radio", { name: "Now" })).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("[data-plan-banner]")).toHaveCount(0);

    await timeBar.getByRole("radio", { name: "Next season" }).click();
    await expect(page).toHaveURL(/[?&]at=\d{4}-\d{2}/);
    const banner = page.locator("[data-plan-banner]");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("changes here do not affect what is growing now");

    const palette = page.locator("aside");
    await palette.getByPlaceholder("Search plants…").fill("lettuce");
    await palette.getByRole("button", { name: /Lettuce/ }).first().click();
    await cell(page, 1, 0).click();
    await expect(cell(page, 1, 0)).toHaveAttribute("data-status", "planned");
    await expect(cell(page, 1, 0)).toHaveAttribute("aria-label", /^Lettuce, planned from /);
    // A second tap on the next cell joins the same plan.
    await cell(page, 2, 0).click();
    await expect(cell(page, 2, 0)).toHaveAttribute("data-status", "planned");

    await banner.getByRole("button", { name: "Back to now" }).click();
    await expect(page).not.toHaveURL(/[?&]at=/);
    await expect(page.locator("[data-plan-banner]")).toHaveCount(0);
    // Only the leek grows now; the plans do not touch today's bed.
    await expect(page.locator("[data-bed-grid] [data-planted]")).toHaveCount(1);
    await expect(cell(page, 0, 0)).toHaveAttribute("aria-label", /^Leek/);
    await expect(cell(page, 1, 0)).not.toHaveAttribute("data-planted", "true");

    // The browser back button returns to the planned month.
    await page.goBack();
    await expect(page).toHaveURL(/[?&]at=\d{4}-\d{2}/);
    await expect(cell(page, 1, 0)).toHaveAttribute("data-status", "planned");
  });

  test("planning on the leek before it ends warns about the overlap", async ({ page }) => {
    await seed(page);
    await page.getByRole("group", { name: "Time view" }).getByRole("radio", { name: "This season" }).click();
    await expect(page.locator("[data-plan-banner]")).toBeVisible();

    const palette = page.locator("aside");
    await palette.getByPlaceholder("Search plants…").fill("lettuce");
    const source = palette.getByRole("button", { name: /Lettuce/ }).first();
    const target = cell(page, 0, 0);
    const from = (await source.boundingBox())!;
    const to = (await target.boundingBox())!;
    // Grab the item by its icon: the drag overlay (a 48 px tile) keeps the grab offset from the item's corner.
    const grab = { x: from.x + 20, y: from.y + from.height / 2 };
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x - 10, grab.y, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();

    await expect(page.getByText(/Overlaps Leek by \d+ days/)).toBeVisible();
  });
});

test.describe("mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("plan in the next season from the sheet, inspect it, delete the plan", async ({ page }) => {
    await seed(page);
    await page.getByRole("group", { name: "Time view" }).getByRole("radio", { name: "Next season" }).tap();
    await expect(page.locator("[data-plan-banner]")).toBeVisible();

    const sheet = page.locator("[data-planner-sheet]");
    await sheet.locator("button[aria-expanded]").first().tap();
    await sheet.getByPlaceholder("Search plants…").fill("lettuce");
    await sheet.getByRole("button", { name: /Lettuce/ }).first().tap();
    await cell(page, 1, 1).tap();
    await expect(cell(page, 1, 1)).toHaveAttribute("data-status", "planned");

    // A tap on the planned cell opens its timeline in the sheet.
    await cell(page, 1, 1).tap();
    await expect(sheet.getByRole("heading", { name: "Timeline" })).toBeVisible();
    // The time bar scrolls inside the card: nothing widens the page.
    const overflow = await page.evaluate(() => {
      const main = document.getElementById("main");
      return { doc: document.documentElement.scrollWidth, main: main ? main.scrollWidth - main.clientWidth : 0 };
    });
    expect(overflow.doc).toBeLessThanOrEqual(390);
    expect(overflow.main).toBeLessThanOrEqual(0);
    await expect(sheet.getByText("Planned", { exact: true })).toBeVisible();
    await sheet.getByRole("button", { name: "Delete plan" }).tap();
    await expect(cell(page, 1, 1)).not.toHaveAttribute("data-status", "planned");
    await expect(page.getByText(/Plan for Lettuce deleted/)).toBeVisible();

    await page.locator("[data-plan-banner]").getByRole("button", { name: "Back to now" }).tap();
    await expect(page.locator("[data-plan-banner]")).toHaveCount(0);
    await expect(page.locator("[data-bed-grid] [data-planted]")).toHaveCount(1);
  });
});
