import { test, expect, type Page } from "@playwright/test";
import { pinClock } from "./clock";

// Dates, the sun and "today" come from E2E_NOW, never the wall clock.
test.beforeEach(({ page }) => pinClock(page));

/** Seeds a garden with two beds (one with crops), no map yet; optional extra state. */
async function seed(page: Page, extra: Record<string, unknown> = {}) {
  await page.route(/api\.(openweathermap|open-meteo)\.|nominatim/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate((extraState) => {
    const now = new Date().toISOString();
    const state = {
      state: {
        locale: "en",
        gardens: [{
          id: "g1",
          name: "Home",
          season: "2026",
          beds: [
            {
              id: "b1", name: "Tomatoes", x: 0, y: 0, width: 4, height: 8, environmentType: "raised_bed",
              cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }, { cellX: 1, cellY: 0, plantId: "basil" }], plantings: [],
            },
            { id: "b2", name: "Roots", x: 0, y: 1, width: 4, height: 6, cells: [], plantings: [] },
          ],
          createdAt: now,
          updatedAt: now,
        }],
        activeGardenId: "g1",
        tasks: [],
        harvests: [],
        customPlants: [],
        lastFrostDate: "2026-05-15",
        gridCellSizeCm: 30,
        ...extraState,
      },
      version: 8,
    };
    localStorage.setItem("gardener-storage", JSON.stringify(state));
  }, extra);
  await page.reload();
}

async function bedPos(page: Page, bedId = "b1") {
  return page.evaluate((id) => {
    const s = JSON.parse(localStorage.getItem("gardener-storage")!);
    const o = s.state.gardens[0].site.objects.find((x: { id: string }) => x.id === `so-bed-${id}`);
    return { x: o.x as number, y: o.y as number };
  }, bedId);
}

async function createMap(page: Page) {
  await page.goto("/#/map");
  await page.getByRole("button", { name: "Create map" }).click();
  await expect(page.locator('[data-site-object="so-bed-b1"]')).toBeVisible();
  // Let the debounced persist run.
  await page.waitForTimeout(300);
}

function centreOf(box: { x: number; y: number; width: number; height: number }) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function rootTransform(page: Page) {
  return page.locator("[data-site-canvas] svg > g").first().getAttribute("transform");
}

test.describe("property map, desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("create a map, drag a bed, open it in the planner", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const before = await bedPos(page);
    const bed = page.locator('[data-site-object="so-bed-b1"]');
    const c = centreOf((await bed.boundingBox())!);
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    await page.mouse.move(c.x + 30, c.y + 10, { steps: 5 });
    await page.mouse.move(c.x + 80, c.y + 40, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const after = await bedPos(page);
    expect(after.x).toBeGreaterThan(before.x);
    expect(after.y).toBeGreaterThan(before.y);

    // The bed is selected: its inspector offers the planner.
    await bed.click();
    await page.getByRole("button", { name: "Open in planner" }).click();
    await expect(page).toHaveURL(/#\/planner\?bed=b1/);
  });

  test("a bed drag and a background pan work in the same session", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const box = (await page.locator("[data-site-canvas]").boundingBox())!;
    const t0 = await rootTransform(page);
    // Background: the canvas corner is empty.
    await page.mouse.move(box.x + box.width - 120, box.y + box.height - 60);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 220, box.y + box.height - 120, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => rootTransform(page)).not.toBe(t0);

    const before = await bedPos(page, "b2");
    const c = centreOf((await page.locator('[data-site-object="so-bed-b2"]').boundingBox())!);
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    await page.mouse.move(c.x - 60, c.y + 30, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const after = await bedPos(page, "b2");
    expect(after.x).toBeLessThan(before.x);
  });

  test("the list view's Show on map focuses the object", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.getByRole("radio", { name: "List" }).click();
    await page.getByRole("button", { name: "Show “Roots” on the map" }).click();
    await expect(page.locator('[data-site-object="so-bed-b2"]')).toBeFocused();
    await expect(page).toHaveURL(/#\/map\?sel=so-bed-b2$/);
  });

  test("Show on map from the planner selects the bed", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.goto("/#/planner");
    await page.getByRole("button", { name: "Actions for Roots" }).click();
    await page.getByRole("menuitem", { name: "Show on map" }).click();
    await expect(page).toHaveURL(/#\/map\?sel=so-bed-b2$/);
    await expect(page.locator('[data-site-object="so-bed-b2"]')).toBeFocused();
  });
});

test.describe("property map, desktop, review round 1", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  for (const how of ["Delete key", "inspector"] as const) {
    test(`deleting the selected bed (${how}) stays on /map; one back then leaves it`, async ({ page }) => {
      await seed(page);
      await page.goto("/#/planner");
      await createMap(page);
      const bed = page.locator('[data-site-object="so-bed-b2"]');
      await bed.click();
      await expect(page).toHaveURL(/sel=so-bed-b2/);
      await expect(page.locator("[data-site-inspector]")).toBeVisible();
      if (how === "inspector") {
        await page.getByRole("button", { name: "Remove from map" }).click();
      } else {
        await bed.focus();
        await page.keyboard.press("Delete");
      }
      await page.waitForTimeout(400);
      await expect(page).toHaveURL(/#\/map$/);
      await expect(page.locator('[data-site-object="so-bed-b2"]')).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(/#\/planner$/);
    });
  }

  test("after Esc and browser Forward onto the selection, Esc and the close button still close it", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const bed = page.locator('[data-site-object="so-bed-b2"]');
    const inspector = page.locator("[data-site-inspector]");
    await bed.click();
    await expect(page).toHaveURL(/sel=so-bed-b2/);
    // The router renders navigations in a transition: wait for the inspector before the next key.
    await expect(inspector).toBeVisible();

    await bed.press("Escape");
    await expect(page).toHaveURL(/#\/map$/);
    await expect(inspector).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(/sel=so-bed-b2/);
    await expect(inspector).toBeVisible();
    await bed.press("Escape");
    await expect(page).toHaveURL(/#\/map$/);
    await expect(inspector).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(/sel=so-bed-b2/);
    await expect(inspector).toBeVisible();
    await page.getByRole("button", { name: "Close details" }).click();
    await expect(page).toHaveURL(/#\/map$/);
    await expect(inspector).toHaveCount(0);
  });

  test("pressing an object near the edge does not pan the map; the drag follows the pointer", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const canvas = (await page.locator("[data-site-canvas]").boundingBox())!;
    const bed = page.locator('[data-site-object="so-bed-b1"]');
    // Pan the bed to the right edge, partly outside the 48 px reveal margin.
    let bb = (await bed.boundingBox())!;
    const dx = canvas.x + canvas.width - 20 - (bb.x + bb.width / 2);
    await page.mouse.move(canvas.x + 10, canvas.y + canvas.height - 10);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 10 + dx, canvas.y + canvas.height - 10, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    bb = (await bed.boundingBox())!;
    const t0 = await rootTransform(page);
    const start = { x: Math.min(bb.x + 10, canvas.x + canvas.width - 5), y: bb.y + 20 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.waitForTimeout(400);
    expect(await rootTransform(page)).toBe(t0);
    await page.mouse.move(start.x - 100, start.y, { steps: 10 });
    await page.waitForTimeout(250);
    const mid = (await bed.boundingBox())!;
    expect(Math.abs(mid.x - (bb.x - 100))).toBeLessThanOrEqual(8);
    await page.mouse.up();
  });

  test("selecting a bed keeps the fitted map in the narrower canvas beside the inspector", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.locator('[data-site-object="so-bed-b1"]').click();
    await expect(page.locator("[data-site-inspector]")).toBeVisible();
    await page.waitForTimeout(400);
    const canvas = (await page.locator("[data-site-canvas]").boundingBox())!;
    let left = Infinity;
    let right = -Infinity;
    for (const id of ["so-bed-b1", "so-bed-b2"]) {
      const b = (await page.locator(`[data-site-object="${id}"]`).boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(canvas.x);
      expect(b.x + b.width).toBeLessThanOrEqual(canvas.x + canvas.width);
      expect(b.y).toBeGreaterThanOrEqual(canvas.y);
      expect(b.y + b.height).toBeLessThanOrEqual(canvas.y + canvas.height);
      left = Math.min(left, b.x);
      right = Math.max(right, b.x + b.width);
    }
    // The untouched fit is fitted again: the plan stays centred in what is left of the canvas.
    expect(Math.abs((left + right) / 2 - (canvas.x + canvas.width / 2))).toBeLessThanOrEqual(24);
  });
});

test.describe("property map, phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  async function touch(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", points: Array<{ x: number; y: number; id: number }>) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id })) });
    return { send };
  }

  test("long-press drags, a quick swipe on an object pans, pinch zooms", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const { send } = await touch(page);
    const bed = page.locator('[data-site-object="so-bed-b1"]');

    // Long press, then move: the bed moves.
    const before = await bedPos(page);
    let c = centreOf((await bed.boundingBox())!);
    await send("touchStart", [{ ...c, id: 1 }]);
    await page.waitForTimeout(300);
    for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: c.x + i * 8, y: c.y + i * 4, id: 1 }]);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    const moved = await bedPos(page);
    expect(moved.x).toBeGreaterThan(before.x);

    // A quick swipe that starts on the bed pans the map; the bed stays.
    const t0 = await rootTransform(page);
    c = centreOf((await bed.boundingBox())!);
    await send("touchStart", [{ ...c, id: 1 }]);
    for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: c.x - i * 12, y: c.y, id: 1 }]);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    expect(await bedPos(page)).toEqual(moved);
    expect(await rootTransform(page)).not.toBe(t0);

    // Pinch on the background zooms.
    const box = (await page.locator("[data-site-canvas]").boundingBox())!;
    const t1 = await rootTransform(page);
    const mid = { x: box.x + box.width / 2, y: box.y + box.height - 80 };
    await send("touchStart", [{ x: mid.x - 20, y: mid.y, id: 1 }, { x: mid.x + 20, y: mid.y, id: 2 }]);
    for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: mid.x - 20 - i * 10, y: mid.y, id: 1 }, { x: mid.x + 20 + i * 10, y: mid.y, id: 2 }]);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    const t2 = await rootTransform(page);
    expect(t2).not.toBe(t1);
    const scale = (m: string | null) => Number(/matrix\(([^ ]+)/.exec(m ?? "")?.[1]);
    expect(scale(t2)).toBeGreaterThan(scale(t1));
  });

  test("a pinch whose first finger is on an object zooms and moves nothing", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const { send } = await touch(page);
    const before = await bedPos(page);
    const t0 = await rootTransform(page);
    const c = centreOf((await page.locator('[data-site-object="so-bed-b1"]').boundingBox())!);
    await send("touchStart", [{ ...c, id: 1 }]);
    await page.waitForTimeout(80);
    await send("touchStart", [{ ...c, id: 1 }, { x: c.x + 40, y: c.y + 40, id: 2 }]);
    for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: c.x - i * 8, y: c.y - i * 8, id: 1 }, { x: c.x + 40 + i * 8, y: c.y + 40 + i * 8, id: 2 }]);
    await page.waitForTimeout(250);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    expect(await bedPos(page)).toEqual(before);
    const scale = (m: string | null) => Number(/matrix\(([^ ]+)/.exec(m ?? "")?.[1]);
    expect(scale(await rootTransform(page))).toBeGreaterThan(scale(t0));
  });

  test("a double tap zooms ×2", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const box = (await page.locator("[data-site-canvas]").boundingBox())!;
    const scale = (m: string | null) => Number(/matrix\(([^ ]+)/.exec(m ?? "")?.[1]);
    const s0 = scale(await rootTransform(page));
    const p = { x: box.x + box.width / 2, y: box.y + box.height - 60 };
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(80);
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(500);
    expect(scale(await rootTransform(page)) / s0).toBeCloseTo(2, 3);
  });

  test("the Map | List switch is at least 44 px high", async ({ page }) => {
    await seed(page);
    await createMap(page);
    for (const name of ["Map", "List"]) {
      const b = (await page.getByRole("radio", { name }).boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(44);
    }
  });

  for (const safe of [0, 34]) {
    test(`the map fills the space between top bar and bottom nav (safe area ${safe} px)`, async ({ page }) => {
      await seed(page);
      await createMap(page);
      if (safe) {
        // env(safe-area-inset-bottom) cannot be set from a test; the shell reads it through --safe-bottom.
        await page.addStyleTag({ content: `:root{--safe-bottom:${safe}px!important}` });
      }
      const main = page.locator("main");
      expect(await main.evaluate((m) => m.scrollHeight - m.clientHeight)).toBeLessThanOrEqual(0);
      const toolbar = (await page.locator("[data-site-toolbar]").boundingBox())!;
      const nav = (await page.locator("nav.fixed.bottom-0").boundingBox())!;
      expect(Math.abs(toolbar.y + toolbar.height - nav.y)).toBeLessThanOrEqual(1);
      const fab = await page.getByRole("button", { name: "Add", exact: true }).boundingBox();
      if (fab) {
        const overlap = fab.x < toolbar.x + toolbar.width && fab.x + fab.width > toolbar.x && fab.y < toolbar.y + toolbar.height && fab.y + fab.height > toolbar.y;
        expect(overlap).toBe(false);
      }
    });
  }
});

/** The stored site objects (after the debounced persist). */
async function storedObjects(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("gardener-storage")!).state.gardens[0].site.objects as Array<Record<string, unknown>>);
}

test.describe("property map, direct manipulation (PR 3), desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("rotate a greenhouse with the handle to 30°: the inspector shows 30°", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("menuitem", { name: "Greenhouse" }).click();
    await expect(page.locator("[data-site-inspector]")).toBeVisible();
    const greenhouse = page.locator('[data-site-object^="so-"]:not([data-site-object^="so-bed-"])');
    const gb = (await greenhouse.boundingBox())!;
    const c = centreOf(gb);
    const h = centreOf((await page.locator('[data-site-handle="rotate"] circle[r="22"]').boundingBox())!);
    const r = Math.hypot(h.x - c.x, h.y - c.y);
    const a = (31 * Math.PI) / 180;
    const t0 = await rootTransform(page);
    await page.mouse.move(h.x, h.y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      const ai = (a * i) / 8;
      await page.mouse.move(c.x + Math.sin(ai) * r, c.y - Math.cos(ai) * r);
    }
    await page.mouse.up();
    await expect(page.getByLabel(/^Rotation in degrees/)).toHaveValue("30");
    expect(await rootTransform(page)).toBe(t0);
    await page.waitForTimeout(300);
    const stored = (await storedObjects(page)).find((o) => o.kind === "greenhouse")!;
    expect(stored.rotationDeg).toBe(30);
    // Turned about its centre: the box around it is centred where it was.
    const after = centreOf((await greenhouse.boundingBox())!);
    expect(Math.hypot(after.x - c.x, after.y - c.y)).toBeLessThanOrEqual(2);
  });

  test("draw a path with 3 clicks", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("menuitem", { name: "Path" }).click();
    await expect(page).toHaveURL(/mode=draw&kind=path/);
    // The URL changes before the router's transition renders Draw mode: wait for its bar.
    await expect(page.getByText("0 points")).toBeVisible();
    const box = (await page.locator("[data-site-canvas]").boundingBox())!;
    for (const [fx, fy] of [[0.15, 0.8], [0.5, 0.85], [0.85, 0.75]]) {
      await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    }
    await expect(page.getByText("3 points")).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page).toHaveURL(/#\/map\?sel=so-/);
    await page.waitForTimeout(300);
    const paths = (await storedObjects(page)).filter((o) => o.kind === "path");
    expect(paths).toHaveLength(1);
    expect(paths[0].points).toHaveLength(3);
    // The new line is selected with its vertex handles.
    await expect(page.locator('[data-site-handle="vertex"]')).toHaveCount(3);
  });

  test("dragging a bed near another snaps its edge and shows a guide", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const a = (await page.locator('[data-site-object="so-bed-b1"]').boundingBox())!;
    const b = page.locator('[data-site-object="so-bed-b2"]');
    const bb = (await b.boundingBox())!;
    // Move b's top edge to 3 px below a's top edge (inside the 8 px tolerance).
    const start = centreOf(bb);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 10, start.y + (a.y + 3 - bb.y) / 2, { steps: 4 });
    await page.mouse.move(start.x + 20, start.y + (a.y + 3 - bb.y), { steps: 4 });
    // A horizontal guide has no height, so it never counts as "visible".
    await expect(page.locator("[data-site-guides] line")).not.toHaveCount(0);
    await page.mouse.up();
    await page.waitForTimeout(300);
    const objects = await storedObjects(page);
    const y = (id: string) => objects.find((o) => o.id === id)!.y;
    expect(y("so-bed-b2")).toBe(y("so-bed-b1"));
  });
});

test.describe("property map, direct manipulation (PR 3), phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  async function touch(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    return (type: "touchStart" | "touchMove" | "touchEnd", points: Array<{ x: number; y: number; id: number }>) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  }

  test("a touch drag on a corner handle resizes and does not pan; a second finger cancels it", async ({ page }) => {
    await seed(page);
    await createMap(page);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: "Building" }).click();
    await expect(page.locator("[data-site-inspector]")).toBeVisible();
    const send = await touch(page);
    const corner = page.locator('[data-site-handle="resize-se"] circle[r="22"]');
    const t0 = await rootTransform(page);
    let c = centreOf((await corner.boundingBox())!);
    await send("touchStart", [{ ...c, id: 1 }]);
    for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: c.x + i * 6, y: c.y + i * 4, id: 1 }]);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    expect(await rootTransform(page)).toBe(t0);
    const building = () => storedObjects(page).then((all) => all.find((o) => o.kind === "building")!);
    const resized = await building();
    expect(resized.widthCm).toBeGreaterThan(300);

    // A second finger turns the gesture into a pinch: the building keeps its size, the map zooms.
    c = centreOf((await corner.boundingBox())!);
    await send("touchStart", [{ ...c, id: 1 }]);
    await send("touchMove", [{ x: c.x + 10, y: c.y + 10, id: 1 }]);
    const far = { x: 60, y: c.y - 120 };
    await send("touchStart", [{ x: c.x + 10, y: c.y + 10, id: 1 }, { ...far, id: 2 }]);
    for (let i = 1; i <= 5; i++) await send("touchMove", [{ x: c.x + 10 + i * 8, y: c.y + 10 + i * 8, id: 1 }, { x: far.x - i * 8, y: far.y - i * 8, id: 2 }]);
    await send("touchEnd", []);
    await page.waitForTimeout(300);
    const after = await building();
    expect([after.widthCm, after.heightCm]).toEqual([resized.widthCm, resized.heightCm]);
    expect(await rootTransform(page)).not.toBe(t0);
  });

  test("Draw mode by touch; back leaves it without creating anything; taps then Done draw a fence", async ({ page }) => {
    await seed(page);
    await createMap(page);
    const before = (await storedObjects(page)).length;
    const fab = page.getByRole("button", { name: "Add", exact: true });
    await fab.click();
    await page.getByRole("button", { name: "Fence" }).click();
    await expect(page).toHaveURL(/mode=draw&kind=fence/);
    await expect(page.getByText("0 points")).toBeVisible();
    const box = (await page.locator("[data-site-canvas]").boundingBox())!;
    await page.touchscreen.tap(box.x + 80, box.y + 120);
    await page.waitForTimeout(400);
    await page.touchscreen.tap(box.x + 280, box.y + 140);
    await page.waitForTimeout(400);
    await page.goBack();
    await expect(page).toHaveURL(/#\/map$/);
    await page.waitForTimeout(300);
    expect(await storedObjects(page)).toHaveLength(before);

    await fab.click();
    await page.getByRole("button", { name: "Fence" }).click();
    await expect(page.getByText("0 points")).toBeVisible();
    for (const [x, y] of [[80, 120], [280, 140], [260, 320]]) {
      await page.touchscreen.tap(box.x + x, box.y + y);
      // Taps further apart in time than a double tap.
      await page.waitForTimeout(400);
    }
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page).toHaveURL(/sel=so-/);
    await page.waitForTimeout(300);
    const fences = (await storedObjects(page)).filter((o) => o.kind === "fence");
    expect(fences).toHaveLength(1);
    expect(fences[0].points).toHaveLength(3);
    // The draw bar sits on the bottom nav like the toolbar.
    await page.goBack();
    await expect(page).toHaveURL(/#\/map$/);
  });
});
