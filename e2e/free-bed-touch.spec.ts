import { test, expect, type CDPSession, type Page } from "./clock";

/**
 * Touch drags in the free-bed editor on a phone (#125): Chrome ignores
 * `touch-action` on SVG children, so without help it starts to scroll after a
 * few moves and cancels the pointer. The selected planting's body and handles
 * must move and resize under a real finger (CDP touch input, not synthetic
 * pointer events), for a main crop and an intercrop, while a swipe anywhere
 * else (the ground, an unselected planting) still scrolls.
 */

const block = (x: number, y: number, w: number, h: number) => Array.from({ length: w * h }, (_, i) => `${x + (i % w)}-${y + Math.floor(i / w)}`);

/** A 3 × 1.2 m free bed at 10 cm: corn (8 × 6 cells) with beans over it as intercrop, garlic (6 × 5) further right. */
async function seed(page: Page) {
  const at = "2026-12-01T10:00:00.000Z";
  const planting = (id: string, plantId: string, cells: string[]) => ({ id, plantId, cells, status: "growing", plannedDate: "2026-12-01", plantedDate: "2026-12-01", updatedAt: at });
  const main = [planting("corn", "corn", block(0, 0, 8, 6)), planting("ga", "garlic", block(14, 3, 6, 5))];
  const cells = main.flatMap((p) => p.cells.map((key) => {
    const [cellX, cellY] = key.split("-").map(Number);
    return { cellX, cellY, plantId: p.plantId, plantedDate: p.plantedDate, plantingId: p.id };
  }));
  const bed = {
    id: "b1", name: "Free bed", x: 0, y: 0, width: 30, height: 12, layout: "free", cellSizeCm: 10, environmentType: "outdoor_bed",
    cells, plantings: main, intercrops: [planting("bean", "bean", block(0, 0, 8, 6))],
  };
  await page.goto("/");
  await page.evaluate(([bed, at]) => {
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", unitSystem: "metric", gardens: [{ id: "g1", name: "G", season: "2026", createdAt: at, updatedAt: at, beds: [bed] }], activeGardenId: "g1",
        lastFrostDate: "2026-05-15", gridCellSizeCm: 30, onboardingDone: true, hasCompletedOnboarding: true,
      },
      version: 8,
    }));
  }, [bed, at] as const);
  await page.reload();
}

type Point = { x: number; y: number };

/** One finger from `from` to `to` in `steps` moves, through the browser's real touch input (gestures, scrolling, pointer events). */
async function swipe(cdp: CDPSession, from: Point, to: Point, steps = 10) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

const centre = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

/** How far the page and every scroll container around the canvas are scrolled, summed. */
const scrolled = (page: Page) => page.locator("[data-free-bed]").evaluate((el) => {
  let sum = window.scrollY;
  for (let n: HTMLElement | null = el as HTMLElement; n; n = n.parentElement) sum += n.scrollTop;
  return sum;
});

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test.describe("free-bed editor with a finger", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "CDP touch input");

  test("the selected garlic moves by its body and resizes by its right handle; a swipe elsewhere scrolls", async ({ page }) => {
    await seed(page);
    await page.goto("/#/planner?bed=b1");
    const cdp = await page.context().newCDPSession(page);
    const canvas = page.locator("[data-free-bed]");
    const garlic = canvas.locator('[data-planting="ga"]');
    await expect(garlic).toHaveAccessibleName(/^Garlic, 60 × 50\s?cm/);
    await garlic.scrollIntoViewIfNeeded();
    const cell = (await canvas.locator("[data-ground]").boundingBox())!.width / 30;

    // A tap selects.
    await garlic.locator("rect[data-area]").tap();
    await expect(garlic).toHaveAttribute("aria-pressed", "true");
    // With intercrops in the bed its handles lie in a last layer above them.
    const handles = canvas.locator('[data-late-handles="ga"]');
    await expect(handles.locator("[data-handle]")).toHaveCount(4);

    // The body, 4 cells to the right and 2 up: 1.8 m from the left, 10 cm from the top. Nothing scrolls meanwhile.
    const before = await scrolled(page);
    const body = centre((await garlic.locator("rect[data-area]").boundingBox())!);
    await swipe(cdp, body, { x: body.x + 4 * cell, y: body.y - 2 * cell });
    await expect(garlic).toHaveAttribute("aria-label", /^Garlic, 60 × 50\s?cm/);
    await expect(page.locator("[data-free-live]")).toContainText(/1\.8\s?m from the left, 10\s?cm from the top/);
    expect(await scrolled(page)).toBe(before);

    // The right handle, 3 cells outwards: 90 cm wide.
    const handle = centre((await handles.locator('[data-handle="right"] rect').first().boundingBox())!);
    await swipe(cdp, handle, { x: handle.x + 3 * cell, y: handle.y });
    await expect(garlic).toHaveAccessibleName(/^Garlic, 90 × 50\s?cm/);
    expect(await scrolled(page)).toBe(before);

    // A vertical swipe on empty ground (below the garlic, right of the corn) still scrolls, the garlic stays.
    const ground = (await canvas.locator("[data-ground]").boundingBox())!;
    const empty = { x: ground.x + 11 * cell, y: ground.y + 10 * cell };
    await swipe(cdp, empty, { x: empty.x, y: empty.y - 300 });
    await expect.poll(() => scrolled(page)).toBeGreaterThan(before);
    await expect(garlic).toHaveAccessibleName(/^Garlic, 90 × 50\s?cm/);

    // A tap on the selected garlic with a finger's 1–2 px jitter is still a click, not a drag: it ends the selection, as a
    // tap on the selected planting does.
    await garlic.scrollIntoViewIfNeeded();
    await expect(garlic).toHaveAttribute("aria-pressed", "true");
    const tapAt = centre((await garlic.locator("rect[data-area]").boundingBox())!);
    await swipe(cdp, tapAt, { x: tapAt.x + 1.5, y: tapAt.y + 1 }, 2);
    await expect(garlic).toHaveAttribute("aria-pressed", "false");
    await expect(garlic).toHaveAccessibleName(/^Garlic, 90 × 50\s?cm/);
  });

  test("a swipe on an unselected planting scrolls and moves nothing", async ({ page }) => {
    await seed(page);
    await page.goto("/#/planner?bed=b1");
    const cdp = await page.context().newCDPSession(page);
    const garlic = page.locator('[data-free-bed] [data-planting="ga"]');
    await garlic.scrollIntoViewIfNeeded();
    const before = await scrolled(page);
    const body = centre((await garlic.locator("rect[data-area]").boundingBox())!);
    await swipe(cdp, body, { x: body.x, y: body.y - 300 });
    await expect.poll(() => scrolled(page)).toBeGreaterThan(before);
    await expect(garlic).toHaveAttribute("aria-pressed", "false");
    await expect(garlic).toHaveAccessibleName(/^Garlic, 60 × 50\s?cm/);
  });

  test("the selected intercrop moves by its body over the corn", async ({ page }) => {
    await seed(page);
    await page.goto("/#/planner?bed=b1");
    const cdp = await page.context().newCDPSession(page);
    const canvas = page.locator("[data-free-bed]");
    const bean = canvas.locator('[data-planting="bean"]');
    await bean.scrollIntoViewIfNeeded();
    const cell = (await canvas.locator("[data-ground]").boundingBox())!.width / 30;

    // A tap on its icon selects it.
    await bean.locator("[data-ic-icon-hit]").tap();
    await expect(bean).toHaveAttribute("aria-pressed", "true");

    // Its body (inside, clear of the handles), 5 cells to the right: 50 cm from the left. The corn stays.
    const before = await scrolled(page);
    const body = centre((await bean.locator("rect[data-area]").boundingBox())!);
    await swipe(cdp, body, { x: body.x + 5 * cell, y: body.y });
    await expect(page.locator("[data-free-live]")).toContainText(/^Bush Bean, intercrop, 80\s?×\s?60\s?cm, \d+ plants?, 50\s?cm from the left/);
    await expect(canvas.locator('[data-planting="corn"]')).toHaveAttribute("aria-label", /^Corn, 80\s?×\s?60\s?cm/);
    expect(await scrolled(page)).toBe(before);
  });
});
