import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { CellInspector } from "@/components/planner/CellInspector";
import type { Bed, CellPlanting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import plants from "@/data/plants.json";

const plant = (plants as Plant[]).find((p) => p.id === "tomato")!;

function renderInspector(notes?: string) {
  const cell: CellPlanting = { cellX: 0, cellY: 0, plantId: plant.id, notes };
  const bed: Bed = { id: "b1", name: "Bed 1", x: 0, y: 0, width: 4, height: 4, cells: [cell], plantings: [], environmentType: "outdoor_bed" };
  render(
    <MemoryRouter>
      <CellInspector
        gardenId="g1" bed={bed} cellX={0} cellY={0} cell={cell} plant={plant} frostProtectionWeeks={0} conflictPartners={[]}
        onClose={() => {}} onPlantMore={() => {}} onRemove={() => {}} onUpdate={() => {}}
      />
    </MemoryRouter>,
  );
  return screen.getByLabelText(/harvest\.notes/);
}

describe("CellInspector notes field", () => {
  it("grows with the text: 5 rows as fallback with a note, 2 without", () => {
    expect(renderInspector("a long note").getAttribute("rows")).toBe("5");
  });

  it("uses 2 rows without a note", () => {
    expect(renderInspector().getAttribute("rows")).toBe("2");
  });

  it("sizes to its content between 2 and 8 lines", () => {
    const cls = renderInspector("x").className;
    expect(cls).toContain("field-sizing-content");
    expect(cls).toContain("min-h-[calc(2lh+1.5rem)]");
    expect(cls).toContain("max-h-[calc(8lh+1.5rem)]");
  });
});
