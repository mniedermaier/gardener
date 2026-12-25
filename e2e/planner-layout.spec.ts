import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

// The empty bed's plant-guild cards and the time bar, measured from phone to desktop in every locale. Beside the bed
// grid (1440 px) or the planner palette (1024–1280 px) the card and its parts are far narrower than the window, so both
// must lay out by their container. Geometry, not class names.

const LOCALES = ["de", "en", "es", "fr", "sv"];
type Strings = { planner: { plan: Record<string, string> } };
const strings = Object.fromEntries(LOCALES.map((l) => [l, JSON.parse(readFileSync(new URL(`../public/locales/${l}/translation.json`, import.meta.url), "utf8")) as Strings]));
const WIDTHS = [
  { width: 390, height: 844, touch: true },
  { width: 768, height: 1024, touch: true },
  { width: 1024, height: 768, touch: true },
  { width: 1280, height: 900, touch: false },
  { width: 1440, height: 900, touch: false },
];

/** An empty 8×12 bed (the guilds show only on an empty bed), opened at Now or at a month. */
async function openEmptyBed(page: Page, locale: string, at?: string) {
  await page.goto("/");
  await page.evaluate((locale) => {
    const now = new Date().toISOString();
    const bed = { id: "b1", name: "Folientunnel am Südhang", x: 0, y: 0, width: 8, height: 12, cells: [], plantings: [], environmentType: "polytunnel" };
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale, gardens: [{ id: "g", name: "G", season: "2026", createdAt: now, updatedAt: now, beds: [bed] }],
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
  await expect(page.locator("[data-time-bar]")).toBeVisible();
}

/** Text that is cut (wider or taller than its box, or past its card's edge) and has no title with the full text. */
const cutText = (root: string) => (page: Page) => page.locator(root).evaluate((el) => {
  const problems: string[] = [];
  const leaves = [...el.querySelectorAll<HTMLElement>("h3, p, span, time, [role=radio], option")]
    .filter((e) => e.getBoundingClientRect().width > 1 && [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim()));
  for (const e of leaves) {
    const titled = e.closest("[title]")?.getAttribute("title") === e.textContent;
    const cut = e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1;
    // Text that overflows visibly past the card or control that holds it.
    const box = e.closest("button, li, [role=radiogroup]") ?? el;
    const r = e.getBoundingClientRect(), b = box.getBoundingClientRect();
    const out = r.right > b.right + 1 || r.left < b.left - 1;
    if ((cut || out) && !titled) problems.push(`${(e.textContent ?? "").trim().slice(0, 30)} (${e.scrollWidth}/${e.clientWidth} px${out ? ", outside its box" : ""})`);
  }
  return problems;
});

for (const { width, height, touch } of WIDTHS) {
  test.describe(`bed card at ${width} px, ${touch ? "touch" : "mouse"}`, () => {
    test.use({ viewport: { width, height }, isMobile: touch, hasTouch: touch });

    for (const locale of LOCALES) {
      test(`${locale}: guild cards show their whole name and description`, async ({ page }) => {
        await openEmptyBed(page, locale);
        const section = page.locator(`section[aria-labelledby="guilds-b1"]`);
        await expect(section).toBeVisible();
        expect(await section.locator("li").count()).toBeGreaterThan(0);
        expect(await cutText(`section[aria-labelledby="guilds-b1"]`)(page)).toEqual([]);
        // Cards keep their touch size and stay inside the section.
        const boxes = await section.locator("li button").evaluateAll((els) => els.map((e) => {
          const r = e.getBoundingClientRect(), s = e.closest("section")!.getBoundingClientRect();
          return { h: r.height, inside: r.left >= s.left - 1 && r.right <= s.right + 1 };
        }));
        expect(boxes.filter((b) => b.h < 44 || !b.inside)).toEqual([]);
      });

      test(`${locale}: the time bar's tabs, stepper and season select are whole`, async ({ page }) => {
        // September: the longest month names (es "septiembre de 2027").
        await openEmptyBed(page, locale, "2027-09");
        expect(await cutText("[data-time-bar]")(page)).toEqual([]);
        const bar = page.locator("[data-time-bar]");
        const tabs = (await bar.getByRole("radiogroup").boundingBox())!;
        const next = (await bar.getByRole("button", { name: strings[locale].planner.plan.nextMonth }).boundingBox())!;
        const select = (await bar.locator("select").boundingBox())!;
        const b = (await bar.boundingBox())!;
        for (const r of [tabs, next, select]) expect(r.x + r.width).toBeLessThanOrEqual(b.x + b.width + 1);
        if (width >= 1280) {
          // Laptop and desktop: the month stepper shares the row with the tabs (it used to wrap below them at 1280).
          expect(Math.abs((next.y + next.height / 2) - (tabs.y + tabs.height / 2)), "stepper on the tabs' row").toBeLessThan(4);
        }
        if (touch) {
          for (const r of [next, select]) expect(r.height).toBeGreaterThanOrEqual(44);
        }
      });
    }
  });
}
