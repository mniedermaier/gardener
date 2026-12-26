import { test, expect, type Page } from "./clock";

/**
 * Free beds, stage 3a (docs/design/plant-counts-and-free-beds.md §7.1, §7.3,
 * §12 E2E): create a free bed in the bed dialog, place garlic (a tap on the
 * desktop, "Place at a free spot" on a phone), reload, and find it drawn on
 * the canvas and listed under it with its size and plants; a size above the
 * cell cap cannot be saved. The editor (stage 3b): resize garlic to a row with
 * the keyboard, set its length in the inspector, move it, reload.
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
        gridCellSizeCm: 30, unitSystem: "metric", backendUrl: null, theme: "light",
      },
      version: 3,
    }));
  });
  await page.reload();
}

/** A garden with one 3 × 1.2 m free bed at 10 cm holding one garlic station (20 × 30 cm) in the corner. */
async function seedFree(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    const keys = ["0-0", "1-0", "0-1", "1-1", "0-2", "1-2"];
    const T = "2026-12-01T10:00:00.000Z";
    const bed = {
      id: "b1", name: "Free bed", x: 0, y: 0, width: 30, height: 12, environmentType: "outdoor_bed", layout: "free", cellSizeCm: 10,
      plantings: [{ id: "ga", plantId: "garlic", cells: keys, status: "growing", plantedDate: "2026-10-10", plannedDate: "2026-10-10", updatedAt: T }],
      cells: keys.map((k) => ({ cellX: Number(k.split("-")[0]), cellY: Number(k.split("-")[1]), plantId: "garlic", plantedDate: "2026-10-10", plantingId: "ga" })),
    };
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en",
        gardens: [{ id: "g1", name: "E2E Garden", season: "2026", beds: [bed], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: T }],
        activeGardenId: "g1",
        tasks: [], harvests: [], journalEntries: [], weatherHistory: [], customPlants: [], expenses: [], seeds: [], soilTests: [],
        amendments: [], pests: [], waterEntries: [], animals: [], animalProducts: [], feedEntries: [], healthEvents: [], pantryItems: [],
        seasonArchives: [], weatherApiKey: "", locationLat: null, locationLon: null, locationName: "", lastFrostDate: "2026-05-15",
        gridCellSizeCm: 30, unitSystem: "metric", backendUrl: null, theme: "light",
      },
      version: 6,
    }));
  });
  await page.reload();
}

async function pickPlant(page: Page, phone: boolean, query: string, name: RegExp) {
  const scope = phone ? page.locator("[data-planner-sheet]") : page.locator("aside");
  if (phone) await scope.getByRole("button", { expanded: false }).first().click();
  await scope.getByPlaceholder("Search plants…").fill(query);
  await scope.getByRole("button", { name }).first().click();
}

for (const phone of [false, true]) {
  test.describe(phone ? "phone" : "desktop", () => {
    if (phone) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("free bed: create, place garlic, reload; the cell cap holds in the dialog", async ({ page }) => {
      await seed(page);
      await page.goto("/#/planner");
      await page.getByRole("button", { name: /Add bed/i }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name").fill("Free bed");
      await dialog.getByRole("radio", { name: "Free" }).click();
      await expect(dialog.getByLabel("Grid size (cm)")).toHaveValue("10");
      await dialog.getByLabel("Width (m)").fill("6");
      await dialog.getByLabel("Length (m)").fill("1.2");
      await expect(dialog.getByText(/60 × 12 cells/)).toBeVisible();
      await dialog.getByRole("button", { name: /^Save$/ }).click();
      await expect(page.getByRole("heading", { name: "Free bed" })).toBeVisible();
      const canvas = page.getByRole("group", { name: /^Free bed, free bed/ });
      await expect(canvas).toBeVisible();
      // Never BedGrid: no cell buttons.
      await expect(page.locator("[data-bed-grid] [data-x]")).toHaveCount(0);

      await pickPlant(page, phone, "garlic", /Garlic/);
      if (phone) {
        await page.getByRole("button", { name: "Place at a free spot" }).click();
      } else {
        // A tap near the right end: the 20 × 30 cm station goes there.
        const box = (await page.locator("[data-ground]").boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.9, box.y + box.height * 0.3);
      }
      const garlic = canvas.getByRole("button", { name: /^Garlic, 20 × 30\s?cm, 1 plant$/ });
      await expect(garlic).toBeVisible();

      await page.reload();
      await expect(canvas.getByRole("button", { name: /^Garlic/ })).toBeVisible();
      const list = page.locator("section").filter({ has: page.getByRole("heading", { name: "In this bed" }) });
      await expect(list.getByRole("button", { name: /Garlic/ })).toContainText(/1 plant · 20 × 30\s?cm/);

      // The cell cap: 6 × 20 m at 10 cm is 12,000 cells.
      await page.getByRole("button", { name: "Actions for Free bed" }).click();
      await page.getByRole("menuitem", { name: "Edit bed" }).click();
      await dialog.getByLabel("Length (m)").fill("20");
      await expect(dialog.getByText(/At this grid a free bed holds at most 20\s?m² \(2,000 cells\)\./)).toBeVisible();
      await expect(dialog.getByRole("button", { name: /^Save$/ })).toBeDisabled();
    });

    test("free-bed editor: a garlic row by keyboard, its length in the inspector, a move; kept after reload", async ({ page }) => {
      await seedFree(page);
      await page.goto("/#/planner?bed=b1");
      const canvas = page.getByRole("group", { name: /^Free bed, free bed/ });
      const garlic = canvas.locator('[data-planting="ga"]');
      await expect(garlic).toHaveAccessibleName(/^Garlic, 20 × 30\s?cm, 1 plant/);
      // Select it; the selected planting shows its four resize handles.
      await garlic.click();
      await expect(garlic).toHaveAttribute("aria-pressed", "true");
      await expect(garlic.locator("[data-handle]")).toHaveCount(4);
      await garlic.focus();
      // Shift + → ten times: 12 cells wide, a 120 cm row; each step is read out.
      for (let i = 0; i < 10; i++) await page.keyboard.press("Shift+ArrowRight");
      await expect(garlic).toHaveAccessibleName(/^Garlic, 120 × 30\s?cm, /);
      await expect(page.locator("[data-free-live]")).toContainText(/Garlic, 120 × 30\s?cm, \d+ plants, 0\s?cm from the left, 0\s?cm from the top/);
      // Against the bed's edge: refused and said so.
      await page.keyboard.press("ArrowUp");
      await expect(page.locator("[data-free-live]")).toContainText("that is the edge of the bed");

      // The inspector: the side pane, or the sheet's details on a phone.
      const inspector = phone ? page.locator("[data-planner-sheet]") : page.locator("aside");
      if (phone) await inspector.getByRole("button", { name: /^Details/ }).first().click();
      const length = inspector.getByLabel("Length (cm)");
      await expect(length).toHaveValue("30");
      await length.fill("20");
      await length.press("Enter");
      await expect(garlic).toHaveAccessibleName(/^Garlic, 120 × 20\s?cm, /);
      const left = inspector.getByLabel("From left (cm)");
      await left.fill("50");
      await left.press("Enter");
      await expect(inspector.getByLabel("From left (cm)")).toHaveValue("50");
      // A size that does not fit keeps the planting and says why.
      const width = inspector.getByLabel("Width (cm)");
      await width.fill("400");
      await width.press("Enter");
      await expect(inspector.getByText("that is the edge of the bed")).toBeVisible();
      await expect(garlic).toHaveAccessibleName(/^Garlic, 120 × 20\s?cm, /);

      await page.reload();
      const after = page.getByRole("group", { name: /^Free bed, free bed/ }).locator('[data-planting="ga"]');
      await expect(after).toHaveAccessibleName(/^Garlic, 120 × 20\s?cm, /);
      await after.click();
      if (phone) await inspector.getByRole("button", { name: /^Details/ }).first().click();
      await expect(inspector.getByLabel("From left (cm)")).toHaveValue("50");
    });

    test("free-bed editor: a garlic row counts its length; turned and reloaded it keeps its plants", async ({ page }) => {
      await seedFree(page);
      await page.goto("/#/planner?bed=b1");
      const garlic = page.locator('[data-planting="ga"]');
      await garlic.click();
      const inspector = phone ? page.locator("[data-planner-sheet]") : page.locator("aside");
      if (phone) await inspector.getByRole("button", { name: /^Details/ }).first().click();
      const width = inspector.getByLabel("Width (cm)");
      await width.fill("120");
      await width.press("Enter");
      const length = inspector.getByLabel("Length (cm)");
      await length.fill("20");
      await length.press("Enter");
      await expect(garlic).toHaveAccessibleName(/^Garlic, 120 × 20\s?cm, 5 plants/);
      await inspector.getByRole("radio", { name: "Row across" }).click();
      await expect(garlic).toHaveAccessibleName(/^Garlic, 120 × 20\s?cm, 8 plants/);
      await inspector.getByRole("button", { name: "Rotate" }).click();
      await expect(garlic).toHaveAccessibleName(/^Garlic, 20 × 120\s?cm, 8 plants/);
      await expect(inspector.getByRole("radio", { name: "Row down" })).toBeChecked();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      await page.reload();
      await expect(garlic).toHaveAccessibleName(/^Garlic, 20 × 120\s?cm, 8 plants/);
    });

    if (!phone) {
      test("free-bed editor with the mouse: drag the right edge, then the body; it stops at the bed's edge", async ({ page }) => {
        await seedFree(page);
        await page.goto("/#/planner?bed=b1");
        const garlic = page.locator('[data-planting="ga"]');
        await garlic.click();
        const ground = (await page.locator("[data-ground]").boundingBox())!;
        const cell = ground.width / 30;
        // The right handle: 8 cells to the right → 100 cm wide.
        const handle = (await garlic.locator('[data-handle="right"]').boundingBox())!;
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x + handle.width / 2 + 4 * cell, handle.y + handle.height / 2, { steps: 4 });
        await page.mouse.move(handle.x + handle.width / 2 + 8 * cell, handle.y + handle.height / 2, { steps: 4 });
        await page.mouse.up();
        await expect(garlic).toHaveAccessibleName(/^Garlic, 100 × 30\s?cm, /);
        // The body, far to the right: it stops at the edge (30 cells − 10 = from left 200 cm).
        const body = (await garlic.locator("rect[data-area]").boundingBox())!;
        // Grabbed between the left and the top handle's 44 px hit areas.
        const grab = { x: body.x + body.width * 0.3, y: body.y + body.height / 2 };
        await page.mouse.move(grab.x, grab.y);
        await page.mouse.down();
        await page.mouse.move(grab.x + 40 * cell, grab.y, { steps: 8 });
        await page.mouse.up();
        await expect(page.locator("aside").getByLabel("From left (cm)")).toHaveValue("200");
        // One undo puts it back to the left edge; the inspector stays on it.
        await page.getByRole("button", { name: "Undo (Ctrl+Z)" }).click();
        await expect(page.locator("aside").getByLabel("From left (cm)")).toHaveValue("0");
        await expect(garlic).toHaveAccessibleName(/^Garlic, 100 × 30\s?cm, /);
      });
    }
  });
}
