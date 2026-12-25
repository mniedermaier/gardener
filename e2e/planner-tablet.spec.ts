import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

// The bed card at tablet and small-laptop widths: beside the planner palette it is only ~376 px wide (768 and 1024 px
// windows), so its header and season tabs must lay out by the card, not the window. Touch screens keep 44 px targets at
// every width; the compact 32 px controls are for a mouse or trackpad only. Geometry, not class names.

// The time bar by its hook, or by its place right under the header (so the spec also measures code without the hook).
const TIME_BAR = "[data-time-bar], [data-bed-header] + [role=group]";
const en = JSON.parse(readFileSync(new URL("../public/locales/en/translation.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;

async function openBed(page: Page, locale: string, opts: { at?: string; tunnel?: boolean }) {
  await page.goto("/");
  await page.evaluate(({ locale, tunnel }) => {
    const now = new Date().toISOString();
    const bed = tunnel
      ? { id: "b1", name: "Folientunnel am Südhang", x: 0, y: 0, width: 8, height: 12, cells: [], plantings: [], environmentType: "polytunnel" }
      : { id: "b1", name: "Hochbeet am Zaun", x: 0, y: 0, width: 8, height: 12, cells: [], plantings: [], environmentType: "outdoor_bed" };
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale, gardens: [{ id: "g", name: "G", season: "2026", createdAt: now, updatedAt: now, beds: [bed] }],
        activeGardenId: "g", tasks: [], harvests: [], journalEntries: [], customPlants: [], expenses: [], seeds: [], soilTests: [], amendments: [], pests: [],
        animals: [], animalProducts: [], feedEntries: [], seasonArchives: [], lastFrostDate: "2026-05-15", gridCellSizeCm: 30,
        onboardingDone: true, hasCompletedOnboarding: true,
      },
      version: 3,
    }));
  }, { locale, tunnel: !!opts.tunnel });
  await page.goto(`/#/planner?bed=b1${opts.at ? `&at=${opts.at}` : ""}`);
  await page.reload();
  await expect(page.locator("[data-bed-grid]")).toBeVisible();
  await expect(page.locator(TIME_BAR)).toBeVisible();
}

/** Problems in the bed card's header and time bar: items outside the padding, overlapping each other or with cut text. */
const layoutProblems = (page: Page) => page.locator("[data-bed-header]").evaluate((header, TIME_BAR) => {
  // Leaves and controls of the header: back, type icon, name, meta line, frost badge, zoom, menu.
  const HEADER_ITEMS = "button, h2, p, span.rounded-full, span[title], span.tabular-nums";
  const card = header.parentElement!;
  const timeBar = card.querySelector<HTMLElement>(TIME_BAR)!;
  const problems: string[] = [];
  const visible = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden"; };
  const name = (e: Element) => (e.getAttribute("aria-label") ?? e.textContent ?? e.tagName).trim().slice(0, 40);
  const c = card.getBoundingClientRect();
  // Header and time bar keep their content inside the card's padding (px-4 from sm on).
  for (const [box, items] of [
    [header, header.querySelectorAll(HEADER_ITEMS)],
    [timeBar, timeBar.querySelectorAll("[role=radiogroup], select, button, time")],
  ] as const) {
    const pad = parseFloat(getComputedStyle(box).paddingRight);
    for (const e of [...items].filter(visible)) {
      const r = e.getBoundingClientRect();
      // Buttons may sit up to 4 px into the padding (the -mr-1 / -ml-1 that aligns an icon's glyph with the text edge).
      const slack = e.tagName === "BUTTON" && !e.closest("[role=radiogroup]") ? 5 : 1;
      if (r.right > c.right - pad + slack || r.left < c.left + pad - slack) problems.push(`outside padding: ${name(e)} (${Math.round(c.right - r.right)} px from the edge)`);
    }
  }
  // Header items: no two overlap (only leaves and controls, not their containers).
  const leaves = [...header.querySelectorAll(HEADER_ITEMS)].filter(visible)
    .filter((e) => !e.closest("button") || e.tagName === "BUTTON");
  for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
    if (leaves[i].contains(leaves[j]) || leaves[j].contains(leaves[i])) continue;
    const a = leaves[i].getBoundingClientRect(), b = leaves[j].getBoundingClientRect();
    if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) problems.push(`overlap: ${name(leaves[i])} / ${name(leaves[j])}`);
  }
  // Cut text: a truncated bed name is the last resort and then has the full name as its title; nothing else is cut.
  for (const e of [...header.querySelectorAll<HTMLElement>("h2, p, span.rounded-full, .truncate"), ...timeBar.querySelectorAll<HTMLElement>("[role=radio], time")].filter(visible)) {
    const cut = e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1;
    if (cut && !(e.tagName === "H2" && e.title === e.textContent)) problems.push(`cut: ${name(e)}`);
  }
  return problems;
}, TIME_BAR);

/** Heights (and widths of icon-only buttons) of the controls in the card's header, time bar, banner and mode bar. */
const controls = (page: Page) => page.locator("[data-bed-header]").evaluate((header, TIME_BAR) => {
  const card = header.parentElement!;
  const bar = card.querySelector(TIME_BAR)!;
  return [...card.querySelectorAll<HTMLElement>("[data-bed-header] button, [data-plan-banner] button, [data-mode-bar] button"), ...bar.querySelectorAll<HTMLElement>("button, select")]
    .filter((e) => e.getBoundingClientRect().width > 1)
    .map((e) => { const r = e.getBoundingClientRect(); return { name: (e.getAttribute("aria-label") ?? e.textContent ?? "").trim(), h: Math.round(r.height), w: Math.round(r.width), iconOnly: !e.textContent?.trim() }; });
}, TIME_BAR);

const viewports = [
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
];

for (const { width, height } of viewports) {
  for (const touch of [true, false]) {
    test.describe(`bed card at ${width}×${height}, ${touch ? "touch" : "mouse"}`, () => {
      test.use({ viewport: { width, height }, isMobile: touch, hasTouch: touch });

      for (const locale of ["en", "es", "fr", "de", "sv"]) {
        // Now with a plain bed; a planned month (banner, month stepper) with a polytunnel (frost badge, longer name).
        for (const [label, view] of [["now", {}], ["month", { at: "2027-06", tunnel: true }]] as const) {
          test(`${locale}, ${label}: header and season tabs fit the card, targets fit the pointer`, async ({ page }) => {
            expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(!touch);
            await openBed(page, locale, view);
            expect.soft(await layoutProblems(page)).toEqual([]);
            // Touch: 44 px everywhere. Mouse: the compact controls may be 32 px.
            const min = touch ? 44 : 32;
            expect((await controls(page)).filter((b) => b.h < min || (touch && b.iconOnly && b.w < 44))).toEqual([]);
          });
        }
      }
    });
  }
}

const demoState = JSON.parse(readFileSync(new URL("./fixtures/demo-state.json", import.meta.url), "utf8")) as Record<string, unknown>;

/** The demo garden (English), seeded once per tab before the app boots; no weather requests. */
async function seedDemo(page: Page) {
  await page.route(/open-meteo|openweathermap/, (r) => r.abort());
  await page.addInitScript((state) => {
    if (sessionStorage.getItem("__seeded")) return;
    sessionStorage.setItem("__seeded", "1");
    localStorage.clear();
    localStorage.setItem("gardener-storage", JSON.stringify({ state: { ...state, locale: "en" }, version: 4 }));
  }, demoState);
}

/** Heights of the visible controls matching `selector` (name: aria-label or text). */
const heights = (page: Page, selector: string) => page.locator(selector).evaluateAll((els) => els
  .filter((e) => e.getBoundingClientRect().width > 1)
  .map((e) => ({ name: (e.getAttribute("aria-label") ?? e.textContent ?? "").trim().slice(0, 40), h: Math.round(e.getBoundingClientRect().height) })));

/** Opens the bed menu (the header's "…") and returns its items. */
async function openBedMenu(page: Page) {
  await page.locator("[data-bed-header] button[aria-haspopup=menu]").click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
}

/** Menu, dialog and toast of the bed: their controls, measured on the way (edit dialog, delete confirmation, undo toast). */
async function menuDialogToast(page: Page) {
  const out: Record<string, { name: string; h: number }[]> = {};
  await openBedMenu(page);
  out.menu = [...await heights(page, "[data-bed-header] button[aria-haspopup=menu]"), ...await heights(page, "[role=menuitem]")];
  await page.getByRole("menuitem", { name: en.planner.editBed }).click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toBeVisible();
  out.dialog = await heights(page, `dialog[open] button[aria-label="${en.common.closeDialog}"]`);
  out.input = await heights(page, "dialog[open] input[type=text], dialog[open] input:not([type])");
  await dialog.getByRole("button", { name: en.common.closeDialog }).click();
  await expect(dialog).toHaveCount(0);
  await openBedMenu(page);
  await page.getByRole("menuitem", { name: en.planner.deleteBed }).click();
  await expect(dialog).toBeVisible();
  out.confirm = await heights(page, "dialog[open] button");
  await dialog.getByRole("button", { name: en.common.delete, exact: true }).click();
  const undo = page.getByRole("button", { name: en.common.undo, exact: true });
  await expect(undo).toBeVisible();
  out.toast = [...await heights(page, `button:text-is("${en.common.undo}")`), ...await heights(page, `button[aria-label="${en.common.dismissNotice}"]`)];
  return out;
}

test.describe("menu, dialog and toast on a touch tablet", () => {
  test.use({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });

  test("menu items, the dialog's buttons and the toast's actions are 44 px", async ({ page }) => {
    await openBed(page, "en", {});
    const all = await menuDialogToast(page);
    for (const [where, list] of Object.entries(all)) {
      expect(list.length, where).toBeGreaterThan(0);
      expect(list.filter((b) => b.h < 44), where).toEqual([]);
    }
  });
});

for (const width of [1280, 1440]) {
  test.describe(`compact controls stay compact for a mouse at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("the cell inspector's notes field keeps two lines", async ({ page }) => {
      await seedDemo(page);
      await page.goto("/#/planner?bed=b-hochbeet");
      await page.locator('[data-x="0"][data-y="0"]').click();
      const notes = page.getByRole("textbox", { name: new RegExp(`^${en.harvest.notes}`) });
      await expect(notes).toBeVisible();
      expect((await notes.boundingBox())!.height).toBeGreaterThanOrEqual(64);
    });

    test("each primitive keeps its desktop height", async ({ page }) => {
      await openBed(page, "en", { at: "2027-06" });
      const h = async (selector: string) => [...new Set((await heights(page, selector)).map((b) => b.h))];
      expect(await h(`[data-plan-banner] button`), "Button sm").toEqual([32]);
      expect(await h(`[data-bed-header] button[aria-label="${en.planner.allBeds}"], [data-bed-header] button[aria-label="${en.planner.zoomIn}"], :is(${TIME_BAR}) button[aria-label]`), "IconButton md").toEqual([36]);
      expect(await h(`[data-bed-header] button[aria-haspopup=menu]`), "Menu trigger").toEqual([36]);
      expect(await h(`:is(${TIME_BAR}) [role=radio]`), "SegmentedControl md").toEqual([36]);
      expect(await h(`:is(${TIME_BAR}) select`), "Select in the time bar (its text sets 38 px)").toEqual([38]);
      await page.goto("/#/planner?bed=b1");
      await expect(page.locator("[data-bed-grid]")).toBeVisible();
      const all = await menuDialogToast(page);
      expect([...new Set(all.menu.slice(1).map((b) => b.h))], "Menu items").toEqual([36]);
      expect(all.dialog.map((b) => b.h), "Modal close").toEqual([36]);
      expect([...new Set(all.confirm.filter((b) => b.name !== en.common.closeDialog).map((b) => b.h))], "Button md").toEqual([40]);
      expect(all.toast.map((b) => b.h), "Toast action, close").toEqual([36, 32]);
      expect([...new Set(all.input.map((b) => b.h))], "Input (natural height)").toEqual([38]);
    });
  });
}

// Every page with the demo garden: on a touch tablet each visible control in the top bar and <main> is at least 44 px
// tall, and icon-only ones at least 44 px wide.

test.describe("touch targets on a touch tablet", () => {
  test.use({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });

  for (const route of ["/", "/livestock", "/journal", "/seeds", "/settings", "/companions"]) {
    test(`every control on ${route} is at least 44 px tall`, async ({ page }) => {
      await seedDemo(page);
      await page.goto(`/#${route}`);
      await expect(page.locator("main h1").first()).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 10_000 });
      const small = await page.locator("body").evaluate((body) => {
        // Exempt: links inside running text (a paragraph or list item's sentence), whose height is the line's.
        const inText = (e: Element) => e.tagName === "A" && !!e.parentElement?.closest("p, li") && !e.closest("nav") && getComputedStyle(e).display === "inline";
        const shown = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden"; };
        // The hit area: a stretched ::after (after:absolute after:inset-0, the row-link pattern) counts with its box.
        // The hit area: a stretched ::before/::after (after:absolute after:inset-0, the row-link pattern, or
        // before:-inset-y-2.5 on a small chip) counts with its box.
        const hitHeight = (e: HTMLElement) => {
          const own = e.getBoundingClientRect().height;
          const cb = getComputedStyle(e).position !== "static" ? e : e.offsetParent;
          const inset = (v: string) => (v.endsWith("px") ? parseFloat(v) : 0);
          return Math.max(own, ...["::before", "::after"].map((p) => {
            const st = getComputedStyle(e, p);
            if (!cb || st.position !== "absolute" || st.content === "none" || st.display === "none") return 0;
            return cb.getBoundingClientRect().height - inset(st.top) - inset(st.bottom);
          }));
        };
        const CONTROLS = "button, a[href], [role=button], [role=tab], [role=radio], summary, select, textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range])";
        const iconOnly = (e: Element) => !e.textContent?.trim() && !["INPUT", "SELECT", "TEXTAREA"].includes(e.tagName);
        return [...body.querySelectorAll<HTMLElement>(`header ${CONTROLS.split(", ").join(", header ")}, main ${CONTROLS.split(", ").join(", main ")}`)]
          .filter(shown).filter((e) => !inText(e))
          .filter((e) => hitHeight(e) < 43.5 || (iconOnly(e) && e.getBoundingClientRect().width < 43.5))
          .map((e) => `${e.tagName.toLowerCase()} ${Math.round(e.getBoundingClientRect().width)}×${Math.round(hitHeight(e))} px: ${(e.getAttribute("aria-label") ?? e.textContent ?? "").trim().slice(0, 40)}`);
      });
      expect(small).toEqual([]);
    });
  }
});
