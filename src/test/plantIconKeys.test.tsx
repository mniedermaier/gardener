import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { hasPlantSvg, PlantIcon, plantSymbolMarkup } from "@/components/ui/PlantIcon";
import { familyOf } from "@/data/plantFamilies";
import plants from "@/data/plants.json";

/** Plant ids come from user data (custom plants, imports, sync): Object.prototype keys must find nothing. */
describe("plant icon lookups use own keys only", () => {
  const inherited = ["toString", "__proto__", "constructor", "hasOwnProperty"];

  it("hasPlantSvg and plantSymbolMarkup", () => {
    for (const id of inherited) {
      expect(hasPlantSvg(id)).toBe(false);
      expect(plantSymbolMarkup(id, "s")).toBeNull();
    }
    expect(hasPlantSvg("tomato")).toBe(true);
  });

  it("PlantIcon renders nothing instead of throwing", () => {
    for (const id of inherited) {
      const { container, unmount } = render(<PlantIcon plantId={id} />);
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });

  it("familyOf falls back to the plant's family", () => {
    expect(familyOf("toString")).toBe("other");
    expect(familyOf("constructor", { family: "solanaceae" })).toBe("solanaceae");
  });
});

it("gives each catalog flower its own planner icon", () => {
  const icons = plants
    .filter(plant => plant.category === "flower")
    .map(plant => plantSymbolMarkup(plant.id, "flower"));

  expect(icons).not.toContain(null);
  expect(new Set(icons).size).toBe(icons.length);
});
