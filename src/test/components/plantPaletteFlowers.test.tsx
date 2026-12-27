import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { DndContext } from "@dnd-kit/core";
import { PlantPalette } from "@/components/planner/PlantPalette";

/** The planner's plant palette offers the flowers as their own category. */

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

describe("PlantPalette", () => {
  it("lists only flowers under Flowers", async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <DndContext>
          <PlantPalette selectedPlantId={null} onSelectPlant={() => {}} plantableNow={[]} bedFitIds={[]} />
        </DndContext>
      </I18nextProvider>,
    );
    // jsdom applies no container query, so both the segments and the select are in the DOM: use the select.
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter" }), "flower");
    const names = within(screen.getByRole("list")).getAllByRole("button").map((b) => b.getAttribute("title"));
    expect(names).toContain("Zinnia");
    expect(names).toContain("Sunflower");
    expect(names).not.toContain("Tomato");
    expect(names).not.toContain("Basil");
  });
});
