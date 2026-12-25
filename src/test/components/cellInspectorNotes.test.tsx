import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { CellInspector } from "@/components/planner/CellInspector";
import type { Bed, CellPlanting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import plants from "@/data/plants.json";

const plant = (plants as Plant[]).find((p) => p.id === "tomato")!;

function renderInspector(notes?: string) {
  const ui = (n?: string) => {
    const cell: CellPlanting = { cellX: 0, cellY: 0, plantId: plant.id, notes: n };
    const bed: Bed = { id: "b1", name: "Bed 1", x: 0, y: 0, width: 4, height: 4, cells: [cell], plantings: [], environmentType: "outdoor_bed" };
    return (
      <MemoryRouter>
        <CellInspector
          gardenId="g1" bed={bed} cellX={0} cellY={0} cell={cell} plant={plant} frostProtectionWeeks={0} conflictPartners={[]}
          onClose={() => {}} onPlantMore={() => {}} onRemove={() => {}} onUpdate={() => {}}
        />
      </MemoryRouter>
    );
  };
  const r = render(ui(notes));
  return { field: () => screen.getByLabelText(/harvest\.notes/), type: (n?: string) => r.rerender(ui(n)) };
}

describe("CellInspector notes field (rows = fallback where field-sizing is unsupported)", () => {
  it("opens with 5 rows for a cell that has a note, 2 without", () => {
    expect(renderInspector("a long note").field().getAttribute("rows")).toBe("5");
  });

  it("does not jump from 2 to 5 rows on the first keystroke", () => {
    const { field, type } = renderInspector();
    expect(field().getAttribute("rows")).toBe("2");
    type("a");
    expect(field().getAttribute("rows")).toBe("2");
  });

  it("keeps its rows when the note is cleared while typing", () => {
    const { field, type } = renderInspector("note");
    type(undefined);
    expect(field().getAttribute("rows")).toBe("5");
  });
});
