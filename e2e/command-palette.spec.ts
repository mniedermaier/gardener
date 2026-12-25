import { test, expect, type Page } from "@playwright/test";

// The command palette is its own chunk, mounted closed once the browser is idle. Ctrl+K must still behave like a
// static import: it opens at once with the focus in its input, keys typed right after it land in the query (never in
// the page field that had the focus), even when the chunk is slow, and a failed load does not disable it for the session.

const PALETTE_CHUNK = /\/assets\/CommandPalette-[^/]*\.js$/;

async function seed(page: Page) {
  await page.route(/open-meteo|openweathermap/, (r) => r.abort());
  await page.goto("/");
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: { locale: "en", gardens: [{ id: "g", name: "G", season: "2026", createdAt: now, updatedAt: now, beds: [] }], activeGardenId: "g", onboardingDone: true, hasCompletedOnboarding: true },
      version: 3,
    }));
  });
}

/** The plant list with the focus in its search field. */
async function focusPlantSearch(page: Page) {
  await page.goto("/#/plants");
  await page.reload();
  const field = page.locator("main input").first();
  await expect(field).toBeVisible();
  await field.focus();
  return field;
}

test.describe("command palette", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("opens with Ctrl+K and from the search field, focus in the input, again after Esc", async ({ page }) => {
    await seed(page);
    await page.reload();
    await expect(page.locator("main h1").first()).toBeVisible();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toHaveCount(0);

    await page.keyboard.press("Control+k");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    const trigger = page.locator("[data-palette-trigger]").filter({ visible: true }).first();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("keys typed right after Ctrl+K land in the palette, not in the focused page field", async ({ page }) => {
    await seed(page);
    const field = await focusPlantSearch(page);
    await page.keyboard.press("Control+k");
    await page.keyboard.type("tom");
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("input")).toHaveValue("tom");
    await expect(field).toHaveValue("");
  });

  test("a slow palette chunk loses no keys", async ({ page }) => {
    await page.route(PALETTE_CHUNK, async (r) => { await new Promise((res) => setTimeout(res, 1000)); await r.continue(); });
    await seed(page);
    const field = await focusPlantSearch(page);
    await page.keyboard.press("Control+k");
    await page.keyboard.type("tom");
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("input")).toHaveValue("tom");
    await expect(dialog.locator("input")).toBeFocused();
    await expect(field).toHaveValue("");
    // The query works as if typed into the palette: it finds the tomato.
    await expect(dialog.getByRole("option", { name: /Tomato/ }).first()).toBeVisible();
  });

  test.describe("without a service worker", () => {
    // A service worker could answer the chunk from its precache and bypass page.route.
    test.use({ serviceWorkers: "block" });

    test("a failed chunk load says so, and the next Ctrl+K loads it again", async ({ page }) => {
      let fail = true;
      await page.route(PALETTE_CHUNK, (r) => (fail ? r.abort() : r.continue()));
      await seed(page);
      await page.reload();
      await expect(page.locator("main h1").first()).toBeVisible();
      await page.keyboard.press("Control+k");
      await expect(page.getByText("Search could not be loaded")).toBeVisible();
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await expect(page.locator("main h1").first()).toBeVisible();

      fail = false;
      await page.keyboard.press("Control+k");
      await expect(page.locator("dialog[open]")).toBeVisible();
      await expect(page.locator("dialog[open] input")).toBeFocused();
    });
  });
});
