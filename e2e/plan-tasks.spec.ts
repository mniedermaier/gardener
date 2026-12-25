import { test, expect, type Page } from "@playwright/test";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

/**
 * Tasks from the bed plan (design docs/design/seasonal-planning.md §6.2,
 * PR 6): a crop planned for next season brings its tasks to the task page;
 * checking off its transplant task marks it planted, so it shows in Now.
 */
async function seed(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    const now = new Date();
    const state = {
      state: {
        locale: "en",
        planTaskMode: "auto",
        gardens: [{
          id: "g1",
          name: "Plan Garden",
          season: String(now.getFullYear()),
          beds: [{ id: "b1", name: "Main bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [] }],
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
  await page.goto("/#/planner?bed=b1");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Main bed" })).toBeVisible({ timeout: 10000 });
}

const cell = (page: Page, x: number, y: number) => page.locator(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`);

test.use({ viewport: { width: 1440, height: 900 } });

test("plan a crop next season: its tasks appear; checking off the transplant task plants it in Now", async ({ page }) => {
  await seed(page);
  await page.getByRole("group", { name: "Time view" }).getByRole("radio", { name: "Next season" }).click();
  const palette = page.locator("aside");
  await palette.getByPlaceholder("Search plants…").fill("tomato");
  await palette.getByRole("button", { name: /Tomato/ }).first().click();
  await cell(page, 1, 0).click();
  await expect(cell(page, 1, 0)).toHaveAttribute("data-status", "planned");

  await page.goto("/#/tasks");
  const list = page.locator("main");
  for (const title of ["Sow indoors: Tomato", "Harden off: Tomato", "Transplant: Tomato", "Harvest: Tomato", "Clear: Tomato"]) {
    await expect(list.getByRole("button", { name: title, exact: true })).toBeVisible();
  }
  await expect(list.getByRole("link", { name: "Open in planner: Transplant: Tomato" })).toHaveAttribute("href", /#\/planner\?bed=b1&at=\d{4}-\d{2}/);

  await list.getByRole("button", { name: "Mark “Transplant: Tomato” as done" }).click();
  await expect(page.getByText("Done and marked planted: Transplant: Tomato")).toBeVisible();
  // Planted: the sowing tasks are gone, harvest stays.
  await expect(list.getByRole("button", { name: "Sow indoors: Tomato", exact: true })).toHaveCount(0);
  await expect(list.getByRole("button", { name: "Harvest: Tomato", exact: true })).toBeVisible();

  await page.goto("/#/planner?bed=b1");
  await expect(cell(page, 1, 0)).toHaveAttribute("data-planted", "true");
  await expect(cell(page, 1, 0)).toHaveAttribute("aria-label", /^Tomato/);
});
