import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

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

// Phones, tablets and the desktop widths where the palette leaves the bed card narrow (~400 px at 1024).
const viewports = [
  { width: 360, height: 800, phone: true, locales: ["en", "es", "fr"] },
  { width: 390, height: 800, phone: true, locales: ["en", "es", "fr"] },
  { width: 768, height: 1024, phone: false, locales: ["en", "es", "fr"] },
  { width: 1024, height: 768, phone: false, locales: ["en", "es", "fr", "de", "sv"] },
  { width: 1280, height: 800, phone: false, locales: ["en", "es", "fr"] },
];

for (const { width, height: vh, phone, locales: langs } of viewports) {
  test.describe(`planner mode bar at ${width}×${vh}`, () => {
    test.use({ viewport: { width, height: vh }, isMobile: phone, hasTouch: phone });

    for (const locale of langs) {
      test(`${locale}: inspect, place and path mode keep the height and show everything uncut`, async ({ page }) => {
        await openBed(page, locale);
        const press = (l: ReturnType<Page["locator"]>) => (phone ? l.tap() : l.click());
        const height = await barHeight(page);
        const cell = (x: number, y: number) => page.locator(`[data-x="${x}"][data-y="${y}"]`);
        const bar = page.locator("[data-mode-bar]");
        const check = async () => {
          expect(await cutTexts(page)).toEqual([]);
          expect(await barHeight(page)).toBe(height);
        };
        const messageGone = () => expect(bar.locator("[data-feedback]")).toHaveCount(0, { timeout: 6000 });

        // Inspect: the hint, then a message ("choose a plant first")
        await check();
        await press(cell(0, 0));
        await expect(bar.locator("[data-feedback]")).toBeVisible();
        await check();

        // Place: name and hint, then the messages (too close to a neighbour, a path in the way)
        let palette = page.locator("aside").filter({ has: page.getByPlaceholder(tr(locale, "plants.search")) }).first();
        if (phone) {
          palette = page.locator("[data-planner-sheet]");
          const toggle = palette.locator("button[aria-expanded]").first();
          if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.tap();
        }
        const plant = tr(locale, "plants.catalog.pumpkin.name");
        await palette.getByPlaceholder(tr(locale, "plants.search")).fill(plant);
        await press(palette.getByRole("button", { name: new RegExp(plant) }).first());
        await expect(bar.getByRole("button", { name: tr(locale, "planner.done") })).toBeVisible();
        await messageGone();
        await check();
        await press(cell(5, 5));
        await press(cell(6, 5));
        await expect(bar.locator("[data-feedback]")).toBeVisible();
        await check();
        await press(cell(3, 0));
        await expect(bar.locator("[data-feedback]")).toBeVisible();
        await check();

        // Path mode, via the bed menu
        await press(bar.getByRole("button", { name: tr(locale, "planner.done") }));
        await press(page.locator("[data-bed-header] button[aria-haspopup=menu]"));
        await press(page.getByRole("menuitem", { name: tr(locale, "planner.pathMode") }));
        await expect(bar.getByRole("button", { name: tr(locale, "planner.pathModeDone") })).toBeVisible();
        // The path message from place mode is still up for a moment; measure the path hint itself.
        await messageGone();
        await expect(bar.locator("[data-mode-text]:visible")).toHaveCount(1);
        await check();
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
