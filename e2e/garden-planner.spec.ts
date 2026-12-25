import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const state = {
      state: {
        locale: "en",
        gardens: [{
          id: "test-garden",
          name: "E2E Garden",
          season: "2026",
          beds: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }],
        activeGardenId: "test-garden",
        tasks: [],
        harvests: [],
        journalEntries: [],
        weatherHistory: [],
        customPlants: [],
        expenses: [],
        seeds: [],
        soilTests: [],
        amendments: [],
        pests: [],
        waterEntries: [],
        animals: [],
        animalProducts: [],
        feedEntries: [],
        healthEvents: [],
        pantryItems: [],
        seasonArchives: [],
        weatherApiKey: "",
        locationLat: null,
        locationLon: null,
        locationName: "",
        lastFrostDate: "2026-05-15",
        gridCellSizeCm: 30,
        backendUrl: null,
        theme: "system",
        alerts: {
          frostAlertEnabled: true,
          frostThresholdC: 2,
          wateringReminders: true,
          greenhouseAlerts: true,
          weeklyDigest: true,
        },
      },
      version: 3,
    };
    localStorage.setItem("gardener-storage", JSON.stringify(state));
  });
  await page.reload();
});

test("dashboard shows the today view", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.getByText(/E2E Garden/)).toBeVisible();
});

test("can navigate to planner and create a bed", async ({ page }) => {
  await page.getByRole("link", { name: /Garden Planner|Planner/i }).first().click();
  await expect(page.getByText("E2E Garden").first()).toBeVisible();

  await page.getByRole("button", { name: /Add bed/i }).first().click();
  // Wait for modal
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").locator("input").first().fill("Tomato Bed");
  await page.getByRole("dialog").getByRole("button", { name: /^Save$/i }).click();

  // A new bed opens straight in the editor
  await expect(page.getByRole("heading", { name: "Tomato Bed" })).toBeVisible();
});

test("imperial bed preview shows the dimensions saved on an existing metric grid", async ({ page }) => {
  await page.goto("/#/settings");
  await page.getByRole("radio", { name: "Imperial (US)" }).click();
  await page.getByRole("link", { name: /Garden Planner|Planner/i }).first().click();
  await page.getByRole("button", { name: /Add bed/i }).first().click();

  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Imperial Bed");
  await expect(dialog.getByLabel("Width (ft)")).toHaveValue("4");
  await expect(dialog.getByText(/Will be saved as 3\.9 × 7\.9\sft.*11\.81\sin/)).toBeVisible();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Imperial Bed" })).toBeVisible();
  await expect(page.getByText(/^3\.9 × 7\.9\sft/)).toBeVisible();
});

test("planner: choose a plant, place it, then inspect the cell", async ({ page }) => {
  await page.getByRole("link", { name: /Garden Planner|Planner/i }).first().click();
  await page.getByRole("button", { name: /Add bed/i }).first().click();
  await page.getByRole("dialog").locator("input").first().fill("Herb Bed");
  await page.getByRole("dialog").getByRole("button", { name: /^Save$/i }).click();
  await expect(page.getByRole("heading", { name: "Herb Bed" })).toBeVisible();

  // Tapping an empty cell without a chosen plant does not plant anything
  await page.locator('[data-x="0"][data-y="0"]').click();
  await expect(page.locator("[data-planted]")).toHaveCount(0);

  // Explicitly choose a plant from the palette → placement mode
  const palette = page.locator("aside");
  await palette.getByPlaceholder("Search plants…").fill("basil");
  await palette.getByRole("button", { name: /Basil/ }).first().click();
  await expect(page.getByText(/Placing Basil/).first()).toBeVisible();

  await page.locator('[data-x="0"][data-y="0"]').click();
  await expect(page.locator("[data-planted]")).toHaveCount(1);

  // Leave placement mode, then a planted cell opens the inspector instead of planting
  await page.getByRole("button", { name: /^Done$/ }).click();
  await page.locator("[data-planted]").first().click();
  await expect(page.getByRole("region", { name: /Planting: Basil/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Log harvest/ })).toBeVisible();
});

test("can navigate to plant database and search", async ({ page }) => {
  await page.getByRole("link", { name: /^Plants$/ }).first().click();

  // Wait for plant list to load
  await expect(page.getByRole("heading", { level: 1, name: "Plants", exact: true })).toBeVisible();

  // Search
  await page.getByPlaceholder("Search plants…").fill("basil");
  await expect(page.getByText("Basil").first()).toBeVisible();
});

test("can navigate to harvest log", async ({ page }) => {
  await page.getByRole("link", { name: /^Harvest$/ }).first().click();
  await expect(page.getByText(/No harvests/i)).toBeVisible();
});

test("can navigate to settings", async ({ page }) => {
  await page.getByRole("link", { name: /^Settings$/ }).first().click();
  await expect(page.getByText("Language", { exact: true })).toBeVisible();
  await expect(page.getByText("Theme", { exact: true })).toBeVisible();
});

test("can switch to Swedish in settings and keep the language after a reload", async ({ page }) => {
  // Language is now changed in settings, not top bar
  await page.getByRole("link", { name: /^Settings$/ }).first().click();
  await expect(page.getByText("Deutsch")).toBeVisible();
  await expect(page.getByText("English")).toBeVisible();
  await expect(page.getByText("Español")).toBeVisible();
  await expect(page.getByText("Français")).toBeVisible();
  await page.getByRole("radio", { name: "Svenska" }).click();
  await expect(page.getByRole("heading", { name: "Inställningar", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "sv");
  await expect(page.getByRole("radio", { name: "Svenska" })).toBeChecked();
});

test("planner overview: a tap anywhere on the bed card opens the bed, also on the planted miniature", async ({ page }) => {
  await page.getByRole("link", { name: /Garden Planner|Planner/i }).first().click();
  await page.getByRole("button", { name: /Add bed/i }).first().click();
  await page.getByRole("dialog").locator("input").first().fill("Veg Bed");
  await page.getByRole("dialog").getByRole("button", { name: /^Save$/i }).click();
  await expect(page.locator("[data-bed-grid]")).toBeVisible();
  // Back to the overview, fill every cell through the card's menu.
  await page.getByRole("button", { name: "All beds" }).click();
  const card = page.locator("article").filter({ hasText: "Veg Bed" });
  await card.getByRole("button", { name: /actions/i }).click();
  await page.getByRole("menuitem", { name: /Smart plant suggestions/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Fill bed$/ }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  // Click right on a planted cell of the miniature (a real mouse click at its centre, no forcing).
  const planted = card.locator("[data-mini-grid] > span:has(svg)").first();
  await expect(planted).toBeVisible();
  const box = (await planted.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator("[data-bed-grid]")).toBeVisible();
});
