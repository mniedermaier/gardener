import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

// The planner's mode bar on phones: fixed height, and nothing in it is cut off, in every mode and in the
// languages with the longest texts. Geometry, not class names: the browser decides what fits.

type Dict = Record<string, unknown>;
const locales: Record<string, Dict> = {};
const dict = (l: string) => (locales[l] ??= JSON.parse(readFileSync(new URL(`../public/locales/${l}/translation.json`, import.meta.url), "utf8")));
const tr = (l: string, key: string) => key.split(".").reduce<unknown>((o, k) => (o as Dict | undefined)?.[k], dict(l)) as string;

async function openBed(page: Page, locale: string, at?: string) {
  await page.goto("/");
  await page.evaluate((locale) => {
    const now = new Date().toISOString();
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale, gardens: [{ id: "g", name: "G", season: "2026", createdAt: now, updatedAt: now,
          beds: [{ id: "b1", name: "Bed", x: 0, y: 0, width: 8, height: 12, cells: [], plantings: [], paths: ["3-0"], environmentType: "outdoor_bed" }] }],
        activeGardenId: "g", tasks: [], harvests: [], journalEntries: [], customPlants: [], expenses: [], seeds: [], soilTests: [], amendments: [], pests: [],
        animals: [], animalProducts: [], feedEntries: [], seasonArchives: [], lastFrostDate: "2026-05-15", gridCellSizeCm: 30,
        onboardingDone: true, hasCompletedOnboarding: true,
      },
      version: 3,
    }));
  }, locale);
  await page.goto(`/#/planner?bed=b1${at ? `&at=${at}` : ""}`);
  await page.reload();
  await expect(page.locator("[data-bed-grid]")).toBeVisible();
  await expect(page.locator("[data-mode-bar]")).toBeVisible();
}

/** Texts in the mode bar that do not fit their box (clamped or truncated), plus anything sticking out of the bar. */
const cutTexts = (page: Page) => page.locator("[data-mode-bar]").evaluate((bar) => {
  const ancestorsUpTo = (e: Element, stop: Element) => { const out: Element[] = []; for (let p = e.parentElement; p && p !== stop; p = p.parentElement) out.push(p); return out; };
  const els = [...bar.querySelectorAll<HTMLElement>("[data-mode-text], [data-mode-text] *, [data-feedback], [data-feedback] *, button, button *")];
  // Visually hidden labels (sr-only: 1 px, clipped) are for screen readers, not cut text.
  const srOnly = (e: Element) => { const st = getComputedStyle(e); return st.position === "absolute" && e.getBoundingClientRect().width <= 1; };
  const cut = els
    .filter((e) => ![e, ...ancestorsUpTo(e, bar)].some(srOnly))
    .filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1)
    .map((e) => `cut: ${e.textContent}`);
  const b = bar.getBoundingClientRect();
  const out = [...bar.children].filter((c) => {
    const r = c.getBoundingClientRect();
    return r.width > 0 && (r.right > b.right + 1 || r.bottom > b.bottom + 1 || r.left < b.left - 1 || r.top < b.top - 1);
  }).map((c) => `outside: ${c.textContent}`);
  return [...cut, ...out];
});

const barHeight = async (page: Page) => (await page.locator("[data-mode-bar]").boundingBox())!.height;

for (const width of [360, 390]) {
  test.describe(`planner mode bar on a ${width} px phone`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });

    for (const locale of ["en", "es", "fr"]) {
      test(`${locale}: inspect, place and path mode keep the height and show everything uncut`, async ({ page }) => {
        await openBed(page, locale);
        const height = await barHeight(page);
        const cell = (x: number, y: number) => page.locator(`[data-x="${x}"][data-y="${y}"]`);
        const bar = page.locator("[data-mode-bar]");

        // Inspect: the hint, then a message ("choose a plant first")
        expect(await cutTexts(page)).toEqual([]);
        await cell(0, 0).tap();
        await expect(bar.locator("[data-feedback]")).toBeVisible();
        expect(await cutTexts(page)).toEqual([]);
        expect(await barHeight(page)).toBe(height);

        // Place: name and hint, then a message (a path is in the way)
        const sheet = page.locator("[data-planner-sheet]");
        const toggle = sheet.locator("button[aria-expanded]").first();
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.tap();
        const plant = tr(locale, "plants.catalog.pumpkin.name");
        await sheet.getByPlaceholder(tr(locale, "plants.search")).fill(plant);
        await sheet.getByRole("button", { name: new RegExp(plant) }).first().tap();
        await expect(bar.getByRole("button", { name: tr(locale, "planner.done") })).toBeVisible();
        expect(await cutTexts(page)).toEqual([]);
        expect(await barHeight(page)).toBe(height);
        await cell(3, 0).tap();
        await expect(bar.locator("[data-feedback]")).toBeVisible();
        expect(await cutTexts(page)).toEqual([]);
        expect(await barHeight(page)).toBe(height);

        // Path mode, via the bed menu
        await bar.getByRole("button", { name: tr(locale, "planner.done") }).tap();
        await page.locator("[data-bed-header] button[aria-haspopup=menu]").tap();
        await page.getByRole("menuitem", { name: tr(locale, "planner.pathMode") }).tap();
        await expect(bar.getByRole("button", { name: tr(locale, "planner.pathModeDone") })).toBeVisible();
        // The path message from place mode is still up for a moment; measure the path hint itself.
        await expect(bar.locator("[data-feedback]")).toHaveCount(0, { timeout: 6000 });
        await expect(bar.locator("[data-mode-text]:visible")).toHaveCount(1);
        expect(await cutTexts(page)).toEqual([]);
        expect(await barHeight(page)).toBe(height);
      });
    }
  });
}

test.describe("planner plan view on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("a cell scrolled into view lands below the sticky banner and mode bar", async ({ page }) => {
    await openBed(page, "fr", "2027-06");
    const result = await page.evaluate(() => {
      const main = document.getElementById("main")!;
      main.scrollTop = main.scrollHeight; // the first row is far above
      const cell = document.querySelector<HTMLElement>('[data-x="0"][data-y="0"]')!;
      cell.scrollIntoView({ block: "nearest" });
      cell.focus({ preventScroll: true });
      const top = document.querySelector("[data-bed-top]")!.getBoundingClientRect();
      return { cellTop: cell.getBoundingClientRect().top, stuckBottom: top.bottom, stuckHeight: top.height };
    });
    // The banner and the bar are taller than a fixed guess would be on a narrow phone in French.
    expect(result.stuckHeight).toBeGreaterThan(100);
    expect(result.cellTop).toBeGreaterThanOrEqual(result.stuckBottom);
  });
});
