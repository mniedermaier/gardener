import { test, expect } from "@playwright/test";

// The command palette is loaded on first use (its own chunk): Ctrl+K and the top bar's search field must still open it
// at once, with the focus in its input, and it must open again after Esc.

test.describe("command palette", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("opens with Ctrl+K and from the search field, focus in the input, again after Esc", async ({ page }) => {
    await page.route(/open-meteo|openweathermap/, (r) => r.abort());
    await page.goto("/");
    await page.evaluate(() => {
      const now = new Date().toISOString();
      localStorage.setItem("gardener-storage", JSON.stringify({
        state: { locale: "en", gardens: [{ id: "g", name: "G", season: "2026", createdAt: now, updatedAt: now, beds: [] }], activeGardenId: "g", onboardingDone: true, hasCompletedOnboarding: true },
        version: 3,
      }));
    });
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
});
