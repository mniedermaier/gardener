import { test, expect, type Page } from "./clock";

/**
 * Square beds with plant counts (docs/design/plant-counts-and-free-beds.md §7,
 * §12 E2E): create a square bed in the bed dialog, place carrots, set the
 * count per square and check that the bed header, the dashboard's plant
 * figure and the harvest forecast follow it. On a desktop and a phone.
 */

async function seed(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en",
        gardens: [{ id: "g1", name: "E2E Garden", season: "2026", beds: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
        activeGardenId: "g1",
        tasks: [], harvests: [], journalEntries: [], weatherHistory: [], customPlants: [], expenses: [], seeds: [], soilTests: [],
        amendments: [], pests: [], waterEntries: [], animals: [], animalProducts: [], feedEntries: [], healthEvents: [], pantryItems: [],
        seasonArchives: [], weatherApiKey: "", locationLat: null, locationLon: null, locationName: "", lastFrostDate: "2026-05-15",
        gridCellSizeCm: 25, unitSystem: "metric", backendUrl: null, theme: "light",
      },
      version: 3,
    }));
  });
  await page.reload();
}

/** Picks a plant from the palette: the side panel on wide screens, the bottom sheet on phones. */
async function pickPlant(page: Page, phone: boolean, query: string, name: RegExp) {
  if (phone) {
    const sheet = page.locator("[data-planner-sheet]");
    await sheet.getByRole("button", { expanded: false }).first().click();
    await sheet.getByPlaceholder("Search plants…").fill(query);
    await sheet.getByRole("button", { name }).first().click();
  } else {
    const palette = page.locator("aside");
    await palette.getByPlaceholder("Search plants…").fill(query);
    await palette.getByRole("button", { name }).first().click();
  }
}

/** The dashboard's harvest forecast in kg ("Forecast 1.2 kg"). */
async function forecastKg(page: Page): Promise<number> {
  const text = await page.getByText(/^Forecast /).first().textContent();
  const m = /Forecast ([\d.,]+)\s*(kg|g)/.exec(text ?? "");
  if (!m) throw new Error(`no forecast in "${text}"`);
  const n = Number(m[1].replace(",", ""));
  return m[2] === "g" ? n / 1000 : n;
}

for (const phone of [false, true]) {
  test.describe(phone ? "phone" : "desktop", () => {
    if (phone) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("places a tomato in two squares or one and keeps the trellis edge", async ({ page }) => {
      await seed(page);
      await page.goto("/#/planner");
      await page.getByRole("button", { name: /Add bed/i }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name").fill("Tomato bed");
      await dialog.getByRole("radio", { name: "Squares" }).click();
      await dialog.getByLabel("Trellis edge").selectOption("top");
      await dialog.getByRole("button", { name: /^Save$/ }).click();
      await expect(page.getByRole("img", { name: "Trellis · Top edge" })).toBeVisible();

      await pickPlant(page, phone, "tomato", /^Tomato/);
      await page.getByRole("button", { name: "One plant footprint" }).click();
      const grid = page.locator("[data-bed-grid]");
      const square = (x: number, y: number) => grid.locator(`[data-x="${x}"][data-y="${y}"]`);
      await square(0, 0).click();
      await square(1, 0).click();
      await expect(grid.locator("[data-square-footprint]")).toHaveCount(2);
      await expect(square(1, 0)).toHaveAccessibleName(/Tomato, 1 plant across 2 squares/);

      await square(2, 0).click();
      await square(2, 0).click();
      await expect(square(2, 0)).toHaveAccessibleName(/Tomato, 1 plant,/);
      await expect(page.locator("[data-bed-header]").getByText(/2\u00a0plants/)).toBeVisible();

      // A taken first corner is refused right away; the chosen corner is pressed and named.
      await square(0, 0).click();
      await expect(page.getByText("This square is taken. Choose an empty square as the first corner.")).toBeVisible();
      await square(0, 1).click();
      await expect(square(0, 1)).toHaveAccessibleName(/first corner/);
      await expect(square(0, 1)).toHaveAttribute("aria-pressed", "true");
      await square(1, 0).click();
      await expect(page.getByText("Choose a rectangle with empty squares and no paths.")).toBeVisible();
      // Refused: nothing placed, and the first corner stays chosen for another try.
      await expect(square(0, 1)).toHaveAccessibleName(/^Empty square, Row 2, square 1, first corner$/);
      await expect(square(0, 1)).toHaveAttribute("aria-pressed", "true");

      // A bad neighbour: placed with a warning and a one-tap undo, like a single square.
      await pickPlant(page, phone, "potato", /^Potato/);
      await square(3, 3).click();
      await pickPlant(page, phone, "tomato", /^Tomato/);
      await page.getByRole("button", { name: "One plant footprint" }).click();
      await square(2, 2).click();
      await square(2, 3).click();
      const warning = page.getByRole("status").filter({ hasText: /Potato/ });
      await expect(warning).toBeVisible();
      await warning.getByRole("button", { name: "Undo" }).click();
      await expect(square(2, 3)).toHaveAccessibleName(/Empty square/);
      await page.reload();
      await expect(page.getByRole("img", { name: "Trellis · Top edge" })).toBeVisible();
      await expect(grid.locator("[data-square-footprint]")).toHaveCount(2);
    });

    test("square bed: create, place carrots, set plants per square; labels and forecast follow", async ({ page }) => {
      await seed(page);
      await page.goto("/#/planner");
      await page.getByRole("button", { name: /Add bed/i }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name").fill("Square bed");
      await dialog.getByRole("radio", { name: "Squares" }).click();
      // Metric default: 30 cm squares, although the global grid is 25 cm.
      const squareSize = dialog.getByLabel("Square size (cm)");
      await expect(squareSize).toBeHidden();
      const customize = dialog.getByText("Customize square size");
      await customize.click();
      await expect(squareSize).toBeVisible();
      await expect(squareSize).toHaveValue("30");
      await customize.click();
      await expect(squareSize).toBeHidden();
      await dialog.getByLabel("Width (m)").fill("1.2");
      await dialog.getByLabel("Length (m)").fill("1.2");
      await expect(dialog.getByText(/4 × 4 squares/)).toBeVisible();
      await dialog.getByRole("button", { name: /^Save$/ }).click();
      await expect(page.getByRole("heading", { name: "Square bed" })).toBeVisible();
      await expect(page.getByRole("group", { name: /Square bed grid, 4 × 4 squares/ })).toBeVisible();

      await pickPlant(page, phone, "carrot", /Carrot/);
      for (let x = 0; x < 4; x++) await page.locator(`[data-bed-grid] [data-x="${x}"][data-y="0"]`).click();
      await expect(page.locator("[data-bed-grid] [data-planted]")).toHaveCount(4);
      // The default for carrots at 30 cm is 16 per square: dots, and the count in the name.
      const first = page.locator('[data-bed-grid] [data-x="0"][data-y="0"]');
      await expect(first).toHaveAccessibleName(/Carrot, 16 plants, Row 1, square 1/);
      await expect(first.locator("[data-dots='16']")).toBeVisible();
      await expect(page.locator("[data-bed-header]").getByText(/64\u00a0plants/)).toBeVisible();

      // Inspect a carrot square: the count field applies to all four squares.
      if (!phone) await page.getByRole("button", { name: /^Done$/ }).click();
      await first.click();
      if (phone) await page.locator("[data-planner-sheet]").getByRole("button", { name: /^Details/ }).first().click();
      // The inspector: the side panel on wide screens, the bottom sheet on phones (both are rendered).
      const inspector = page.locator(phone ? "[data-planner-sheet]" : "aside");
      const field = inspector.getByLabel("Plants per square");
      await expect(field).toHaveValue("16");
      await expect(inspector.getByText("Applies to all 4 squares of this planting")).toBeVisible();
      await expect(inspector.getByText("Default for Carrot: 16")).toBeVisible();
      await inspector.getByRole("button", { name: "Fewer plants" }).click();
      await expect(field).toHaveValue("15");
      await field.fill("4");
      await expect(first).toHaveAccessibleName(/Carrot, 4 plants/);
      await expect(first.locator("[data-dots='4']")).toBeVisible();
      await expect(page.locator("[data-bed-header]").getByText(/16\u00a0plants/)).toBeVisible();

      // The dashboard counts plants and forecasts from the count: 4 carrots per square credit less area than 16.
      const bedUrl = page.url();
      await page.goto("/#/");
      await expect(page.getByText("Plantings").first()).toBeVisible();
      const plantings = page.locator("a[href='#/planner']").filter({ hasText: "Plantings" }).first();
      await expect(plantings).toContainText("16");
      const at4 = await forecastKg(page);
      await page.goto(bedUrl);
      await page.locator('[data-bed-grid] [data-x="0"][data-y="0"]').click();
      if (phone) await page.locator("[data-planner-sheet]").getByRole("button", { name: /^Details/ }).first().click();
      await inspector.getByLabel("Plants per square").fill("16");
      await page.goto("/#/");
      await expect(page.locator("a[href='#/planner']").filter({ hasText: "Plantings" }).first()).toContainText("64");
      expect(await forecastKg(page)).toBeGreaterThan(at4);
    });
  });
}
