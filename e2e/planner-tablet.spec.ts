import { test, expect, type Page } from "@playwright/test";

// The bed card at tablet and small-laptop widths: beside the planner palette it is only ~376 px wide (768 and 1024 px
// windows), so its header and season tabs must lay out by the card, not the window. Touch screens keep 44 px targets at
// every width; the compact 32 px controls are for a mouse or trackpad only. Geometry, not class names.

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
  await expect(page.locator("[data-time-bar]")).toBeVisible();
}

/** Problems in the bed card's header and time bar: items outside the padding, overlapping each other or with cut text. */
const layoutProblems = (page: Page) => page.locator("[data-bed-header]").evaluate((header) => {
  // Leaves and controls of the header: back, type icon, name, meta line, frost badge, zoom, menu.
  const HEADER_ITEMS = "button, h2, p, span.rounded-full, span[title], span.tabular-nums";
  const card = header.parentElement!;
  const timeBar = card.querySelector<HTMLElement>("[data-time-bar]")!;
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
});

/** Heights (and widths of icon-only buttons) of the controls in the card's header, time bar, banner and mode bar. */
const controls = (page: Page) => page.locator("[data-bed-header]").evaluate((header) => {
  const card = header.parentElement!;
  return [...card.querySelectorAll<HTMLElement>("[data-bed-header] button, [data-time-bar] button, [data-time-bar] select, [data-plan-banner] button, [data-mode-bar] button")]
    .filter((e) => e.getBoundingClientRect().width > 1)
    .map((e) => { const r = e.getBoundingClientRect(); return { name: (e.getAttribute("aria-label") ?? e.textContent ?? "").trim(), h: Math.round(r.height), w: Math.round(r.width), iconOnly: !e.textContent?.trim() }; });
});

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

test.describe("compact controls stay compact for a mouse", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("small buttons are 32 px and icon buttons 36 px at 1440 px", async ({ page }) => {
    await openBed(page, "en", { at: "2027-06" });
    const all = await controls(page);
    expect(all.find((b) => b.name === "Back to now")?.h).toBe(32);
    expect(all.find((b) => b.iconOnly)?.h).toBe(36);
  });
});
