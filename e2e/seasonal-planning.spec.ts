import { E2E_NOW, test, expect, type Page } from "./clock";

/**
 * Seasonal planning (design docs/design/seasonal-planning.md §4, PR 3 + PR 4):
 * the time bar, plans in a coming month, Now unchanged, the overlap warning,
 * the inspector timeline in the mobile sheet, marking a plan planted, and
 * ending the season with the past season viewable afterwards.
 *
 * The bed holds one leek planted today (an old v3 state: the migration turns
 * the cell into a growing planting). Leek stands ~150 days, so a plan in this
 * month on its cell overlaps it. `withOldRadish` adds a radish planted on
 * 1 Jun of last year and never cleared (finished long ago).
 */
async function seed(page: Page, { withOldRadish = false, withSecondBed = false } = {}) {
  await page.goto("/");
  await page.evaluate(({ withOldRadish, withSecondBed }) => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const cells: Array<{ cellX: number; cellY: number; plantId: string; plantedDate: string }> = [{ cellX: 0, cellY: 0, plantId: "leek", plantedDate: today }];
    if (withOldRadish) cells.push({ cellX: 3, cellY: 2, plantId: "radish", plantedDate: `${now.getFullYear() - 1}-06-01` });
    const state = {
      state: {
        locale: "en",
        gardens: [{
          id: "g1",
          name: "Plan Garden",
          season: String(now.getFullYear()),
          beds: [{
            id: "b1", name: "Main bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed",
            cells,
          }, ...(withSecondBed ? [{
            id: "b2", name: "Second bed", x: 5, y: 0, width: 2, height: 2, environmentType: "outdoor_bed",
            cells: [{ cellX: 0, cellY: 0, plantId: "carrot", plantedDate: `${now.getFullYear() - 1}-06-01` }],
          }] : [])],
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
  }, { withOldRadish, withSecondBed });
  // Same document, only the hash changes: reload so the store hydrates from the seed.
  await page.goto("/#/planner?bed=b1");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Main bed" })).toBeVisible({ timeout: 10000 });
}

const cell = (page: Page, x: number, y: number) => page.locator(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`);

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("changes the month for all beds and keeps it when opening a bed", async ({ page }) => {
    await seed(page, { withOldRadish: true, withSecondBed: true });
    const lastYear = E2E_NOW.getFullYear() - 1;
    await page.getByRole("button", { name: "All beds" }).click();
    const beds = page.getByRole("region", { name: "Beds" });
    const timeBar = beds.getByRole("group", { name: "Time view" });
    const main = beds.getByRole("article").filter({ has: page.getByRole("button", { name: "Main bed", exact: true }) });
    const second = beds.getByRole("article").filter({ has: page.getByRole("button", { name: "Second bed", exact: true }) });
    await expect(main.getByText(/2 plants/)).toBeVisible();

    await timeBar.getByRole("combobox", { name: "Season" }).selectOption(String(lastYear));
    await expect(main.getByText(/0 plants/)).toBeVisible();
    await expect(second.getByText(/0 plants/)).toBeVisible();
    await timeBar.getByRole("button", { name: "Next month" }).click();
    await expect(main.getByText(/1 plant/)).toBeVisible();
    await expect(second.getByText(/1 plant/)).toBeVisible();

    await second.getByRole("button", { name: "Second bed", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]at=${lastYear}-06`));
    await expect(cell(page, 0, 0)).toHaveAttribute("aria-label", /^Carrot/);
    await page.getByRole("button", { name: "All beds" }).click();
    await expect(timeBar.getByRole("combobox", { name: "Season" })).toHaveValue(String(lastYear));

    await timeBar.getByRole("radio", { name: "Next season" }).click();
    await expect(main.getByText(/1 plant/)).toBeVisible();
    await expect(second.getByText(/0 plants/)).toBeVisible();
    await timeBar.getByRole("radio", { name: "Now" }).click();
    await expect(main.getByText(/2 plants/)).toBeVisible();
    await expect(second.getByText(/1 plant/)).toBeVisible();
  });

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

    // Self-sufficiency lists the plan's expected yield apart from the forecast (§6.1).
    await page.goto("/#/sufficiency");
    const note = page.locator("[data-planned-yield]");
    await expect(note).toContainText("Planned, not yet planted:");
    await expect(note).toContainText(`in season ${E2E_NOW.getFullYear() + 1}`);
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

  test("plan lettuce this month, mark it planted, it appears in Now", async ({ page }) => {
    await seed(page);
    await page.getByRole("group", { name: "Time view" }).getByRole("radio", { name: "This season" }).click();
    await expect(page.locator("[data-plan-banner]")).toBeVisible();
    const palette = page.locator("aside");
    await palette.getByPlaceholder("Search plants…").fill("lettuce");
    await palette.getByRole("button", { name: /Lettuce/ }).first().click();
    await cell(page, 1, 0).click();
    await expect(cell(page, 1, 0)).toHaveAttribute("data-status", "planned");

    // A second click on the planned cell inspects it.
    await cell(page, 1, 0).click();
    await page.locator("aside").getByRole("button", { name: "Mark planted…" }).click();
    const dialog = page.getByRole("dialog", { name: "Mark planted" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Planted on")).toBeFocused();
    await dialog.getByRole("button", { name: "Mark planted" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Lettuce marked as planted")).toBeVisible();

    await page.locator("[data-plan-banner]").getByRole("button", { name: "Back to now" }).click();
    await expect(page.locator("[data-plan-banner]")).toHaveCount(0);
    await expect(cell(page, 1, 0)).toHaveAttribute("data-planted", "true");
    await expect(cell(page, 1, 0)).toHaveAttribute("aria-label", /^Lettuce/);
    await expect(page.locator("[data-bed-grid] [data-planted]")).toHaveCount(2);
  });

  test("a plan of the same family next season shows in the bed timeline and as a rotation conflict", async ({ page }) => {
    await seed(page);
    const thisYear = E2E_NOW.getFullYear();
    await page.getByRole("group", { name: "Time view" }).getByRole("radio", { name: "Next season" }).click();
    const palette = page.locator("aside");
    await palette.getByPlaceholder("Search plants…").fill("onion");
    await palette.getByRole("button", { name: /Onion/ }).first().click();
    // Beside the leek (it still stands in the spring): the bed-level rotation rule applies.
    await cell(page, 1, 0).click();
    await expect(cell(page, 1, 0)).toHaveAttribute("data-status", "planned");

    // The bed timeline follows the time bar's season.
    await page.locator("[data-bed-timeline] summary").click();
    const timeline = page.getByRole("list", { name: "Plantings in Main bed" });
    await expect(timeline.getByRole("listitem").filter({ hasText: "Onion" })).toContainText("Planned");

    // The overview: onion after leek (both alliums) is a rotation conflict, named with its seasons.
    await page.getByRole("button", { name: "All beds" }).click();
    const row = page.getByRole("listitem", { name: "Main bed" }).filter({ has: page.getByText("Rotation conflict") });
    await expect(row.getByRole("list", { name: "Rotation advice for Main bed" })).toContainText(`Onion (${thisYear + 1}) after Leek (${thisYear})`);
    await row.getByRole("link", { name: `Plan ${thisYear + 1} · Main bed` }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]bed=b1&at=${thisYear + 1}-\\d{2}`));
    await expect(page.locator("[data-plan-banner]")).toBeVisible();
  });

  test("end the season; the past season stays viewable", async ({ page }) => {
    await seed(page, { withOldRadish: true });
    const lastYear = E2E_NOW.getFullYear() - 1;
    await page.goto("/#/planner");
    await page.getByRole("button", { name: "Garden actions" }).click();
    await page.getByRole("menuitem", { name: "End season…" }).click();
    const dialog = page.getByRole("dialog", { name: /^End season \d{4}$/ });
    await expect(dialog).toBeVisible();
    // The leek is still being harvested and stays; the old radish is finished and goes.
    await expect(dialog.getByRole("checkbox", { name: "Clear Radish" })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Clear Leek" })).not.toBeChecked();
    await expect(dialog.getByText("1 crop is cleared · 1 stays")).toBeVisible();
    await dialog.getByRole("button", { name: "End season" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(/ended: 1 crop cleared into history/)).toBeVisible();

    const seasons = page.locator("section").filter({ has: page.getByRole("heading", { name: "Seasons" }) });
    await seasons.getByRole("button", { name: `Open season ${lastYear}` }).click();
    const view = page.getByRole("dialog", { name: `Season ${lastYear}` });
    await expect(view.getByRole("list", { name: "Crops in Main bed" })).toContainText("Radish");
    await view.getByRole("button", { name: /^Open in planner: Main bed, / }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]at=${lastYear}-07`));
    await expect(page.locator("[data-plan-banner]")).toContainText("history, as the bed stood then");
    await expect(cell(page, 3, 2)).toHaveAttribute("aria-label", /^Radish/);
    // Now still shows the leek only.
    await page.locator("[data-plan-banner]").getByRole("button", { name: "Back to now" }).click();
    await expect(page.locator("[data-bed-grid] [data-planted]")).toHaveCount(1);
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
