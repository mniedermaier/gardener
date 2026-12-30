import { expect, test } from "./clock";

test("saves a custom plant without harvest timing and filters families by category", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("gardener-storage", JSON.stringify({
      state: {
        locale: "en", unitSystem: "metric", customPlants: [],
        gardens: [{ id: "g1", name: "Garden", season: "2026", beds: [], createdAt: "2026-01-01T00:00:00.000Z" }],
        activeGardenId: "g1",
      },
      version: 3,
    }));
  });
  await page.goto("/#/plants");
  await page.getByRole("button", { name: "Add custom plant" }).first().click();

  const form = page.getByRole("dialog");
  const family = form.getByLabel("Plant family");
  const category = form.getByLabel("Category");
  await expect(family).toBeDisabled();
  await category.selectOption("vegetable");
  await family.selectOption("solanaceae");
  await category.selectOption("herb");
  await expect(family).toHaveValue("");
  await expect(family.getByRole("option", { name: "Nightshades" })).toHaveCount(0);
  await family.selectOption("lamiaceae");

  await form.getByLabel("Name", { exact: true }).fill("Garden mint");
  await form.getByRole("radio", { name: "Direct in the bed" }).click();
  await form.getByLabel("Timing", { exact: true }).selectOption("0");
  await form.getByLabel("Plant spacing").fill("30");
  await form.getByRole("radio", { name: "Full sun" }).click();
  await form.getByRole("radio", { name: "Medium" }).click();
  const from = form.getByLabel(/Harvest from/);
  const until = form.getByLabel(/Harvest until/);
  const save = form.getByRole("button", { name: "Save" });
  await from.fill("60");
  await until.fill("30");
  await expect(save).toBeDisabled();
  await from.clear();
  await expect(save).toBeEnabled();
  await until.clear();
  await save.click();
  await expect(form).toBeHidden();

  const [plant] = await page.evaluate(() => JSON.parse(localStorage.getItem("gardener-storage")!).state.customPlants);
  expect(plant).toMatchObject({ displayName: "Garden mint", category: "herb", family: "lamiaceae", harvestDaysMin: 0, harvestDaysMax: 0 });
});
