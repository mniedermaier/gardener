import { readFileSync } from "node:fs";
import { test, expect, type Page } from "./clock";

const demoState = JSON.parse(readFileSync(new URL("./fixtures/demo-state.json", import.meta.url), "utf8")) as Record<string, unknown>;

/**
 * Printing: the app shell is exactly as high as the window and clips the rest,
 * which must not hold on paper. The bed plan prints every bed, not only what
 * fits on the first page, and a long page (the calendar) prints to its end.
 * `page.pdf` applies the print styles as the browser's own print does.
 */

/** Four free beds, 1.2 × 4.8 m: each fills a page of its own. */
async function seed(page: Page) {
  const at = "2026-12-01T10:00:00.000Z";
  const beds = [1, 2, 3, 4].map((n) => ({
    id: `b${n}`, name: `Bed ${n}`, x: 0, y: 0, width: 12, height: 48, environmentType: "outdoor_bed", layout: "free", cellSizeCm: 10, cells: [], plantings: [],
  }));
  await page.goto("/");
  await page.evaluate(([beds, at]) => {
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", unitSystem: "metric", gardens: [{ id: "g1", name: "G", season: "2026", createdAt: at, updatedAt: at, beds }], activeGardenId: "g1",
        lastFrostDate: "2026-05-15", gridCellSizeCm: 30, onboardingDone: true, hasCompletedOnboarding: true,
      },
      version: 8,
    }));
  }, [beds, at] as const);
  await page.reload();
}

/** The number of pages of the page's print output: the page objects of the PDF. */
async function printedPages(page: Page) {
  const pdf = await page.pdf({ format: "A4" });
  return pdf.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
}

test.describe("printing", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "page.pdf");

  test("the bed plan prints every bed", async ({ page }) => {
    await seed(page);
    await page.goto("/#/planner");
    await page.getByRole("button", { name: "Garden actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Print bed layout" }).click();
    await expect(page.locator("#print-bed-layout").getByRole("heading", { name: /^Bed 4/ })).toBeVisible();
    expect(await printedPages(page)).toBe(4);
  });

  test("the calendar prints beyond the first page", async ({ page }) => {
    await page.goto("/");
    await page.evaluate((state) => localStorage.setItem("gardener-storage", JSON.stringify({ state: { ...state, locale: "en" }, version: 3 })), demoState);
    await page.reload();
    await page.goto("/#/calendar");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // Its content is higher than an A4 page (1123 px).
    expect(await page.locator("main").evaluate((el) => el.scrollHeight)).toBeGreaterThan(1300);
    expect(await printedPages(page)).toBeGreaterThan(1);
  });
});
