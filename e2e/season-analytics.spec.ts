import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

/**
 * Season review (design docs/design/seasonal-planning.md §6.3): a harvest
 * logged from a planner cell carries the cell's planting and shows up in the
 * season review under its crop.
 */

const demoState = JSON.parse(readFileSync(new URL("./fixtures/demo-state.json", import.meta.url), "utf8")) as Record<string, unknown>;

async function seed(page: Page) {
  // Mid-August: the fixture's May tomatoes are ripe, independent of the test date.
  await page.clock.setFixedTime(new Date("2026-08-20T10:00:00"));
  await page.route(/open-meteo\.com|openweathermap\.org/, (r) => r.abort());
  await page.addInitScript((state) => {
    if (sessionStorage.getItem("__seeded")) return;
    sessionStorage.setItem("__seeded", "1");
    localStorage.clear();
    localStorage.setItem("gardener-storage", JSON.stringify({ state, version: 4 }));
  }, demoState);
}

/** The "n Ernten" count on the tomato row of the per-crop card. */
async function tomatoHarvests(page: Page): Promise<number> {
  const list = page.getByRole("list", { name: "Prognose und Ernte je Kultur" });
  const row = list.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Tomate", exact: true }) });
  await expect(row).toBeVisible();
  const text = await row.innerText();
  const m = /(\d+)\s+Ernten?/.exec(text);
  expect(m).not.toBeNull();
  return Number(m![1]);
}

test.describe("season review", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("a harvest from the cell inspector is credited to its planting and appears in the review", async ({ page }) => {
    await seed(page);
    await page.goto("/#/analytics");
    await expect(page.getByRole("heading", { level: 1, name: "Saisonbilanz" })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("combobox", { name: "Saison" })).toHaveValue("2026");
    const before = await tomatoHarvests(page);

    await page.goto("/#/planner?bed=b-gh");
    await page.locator('[data-bed-grid] [data-x="0"][data-y="0"]').click();
    const inspector = page.getByRole("region", { name: "Pflanzung: Tomate" });
    await expect(inspector).toBeVisible();
    await inspector.getByRole("button", { name: "Ernte erfassen", exact: true }).click();

    await expect(page).toHaveURL(/#\/harvest/);
    const dialog = page.getByRole("dialog", { name: "Ernte erfassen" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/^Gewicht/).fill("1,5");
    await dialog.getByRole("button", { name: "Speichern" }).click();
    await expect(dialog).toBeHidden();

    // The stored entry names the planting of the cell.
    const link = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("gardener-storage") ?? "{}").state;
      const h = s.harvests.at(-1);
      const bed = s.gardens.flatMap((g: { beds: unknown[] }) => g.beds).find((b: { id: string }) => b.id === "b-gh");
      const cell = bed.cells.find((c: { cellX: number; cellY: number }) => c.cellX === 0 && c.cellY === 0);
      return { harvest: h.plantingId, cell: cell.plantingId };
    });
    expect(link.harvest).toBeTruthy();
    expect(link.harvest).toBe(link.cell);

    await page.goto("/#/analytics");
    await expect(page.getByRole("heading", { level: 1, name: "Saisonbilanz" })).toBeVisible();
    expect(await tomatoHarvests(page)).toBe(before + 1);
  });
});
