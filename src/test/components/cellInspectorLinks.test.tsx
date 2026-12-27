import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import { useCallback } from "react";
import { CellInspector } from "@/components/planner/CellInspector";
import { useOpenAddParamsOnNavigate } from "@/hooks/useOpenAddOnNavigate";
import { useAddFromUrl, type AddParams } from "@/components/records/useAddFromUrl";
import plants from "@/data/plants.json";
import type { Bed, CellPlanting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { en, i18n, stubBrowser } from "./siteTestUtils";

/**
 * The inspector's "Log harvest / Report problem / Note" links open the target
 * page's add dialog once. They used to send both triggers (the ?plant=…&bed=…
 * deep link and the navigation state), and pages that listen to both
 * (HarvestLog, PestTracker, GardenJournal) opened the dialog twice.
 */

const opened: AddParams[] = [];

/** Listens exactly like HarvestLog, PestTracker and GardenJournal. */
function AddPage() {
  const open = useCallback((p: AddParams = {}) => { opened.push(p); }, []);
  useOpenAddParamsOnNavigate(open);
  useAddFromUrl(open);
  const { search } = useLocation();
  return <p data-testid="search">{search}</p>;
}

const tomato = (plants as Plant[]).find((p) => p.id === "tomato")!;
const cell: CellPlanting = { cellX: 1, cellY: 0, plantId: "tomato", plantingId: "pl-1" };
const bed = { id: "b-1", name: "Bed", x: 0, y: 0, width: 3, height: 2, cells: [cell], plantings: [], environmentType: "outdoor" } as unknown as Bed;

function renderInspector(plant: Plant = tomato) {
  const shown = { ...cell, plantId: plant.id };
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/planner"]}>
        <Routes>
          <Route
            path="/planner"
            element={
              <CellInspector
                gardenId="g-1" bed={{ ...bed, cells: [shown] }} cellX={1} cellY={0} cell={shown} plant={plant}
                frostProtectionWeeks={0} conflictPartners={[]}
                onClose={() => {}} onPlantMore={() => {}} onRemove={() => {}} onUpdate={() => {}}
                compact
              />
            }
          />
          {["/harvest", "/pests", "/journal"].map((p) => <Route key={p} path={p} element={<AddPage />} />)}
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  stubBrowser();
  opened.length = 0;
});

describe("CellInspector links", () => {
  it("Log harvest opens the dialog once, with plant, bed and planting", async () => {
    renderInspector();
    await userEvent.click(screen.getByRole("button", { name: en.planner.actions.harvest }));
    await screen.findByTestId("search");
    expect(opened).toEqual([{ plant: "tomato", bed: "b-1", planting: "pl-1" }]);
    expect(screen.getByTestId("search")).toHaveTextContent(/^$/);
  });

  for (const action of ["problem", "note"] as const) {
    it(`${action} opens the dialog once, without a planting`, async () => {
      renderInspector();
      await userEvent.click(screen.getByRole("button", { name: en.planner.actions[action] }));
      await screen.findByTestId("search");
      expect(opened).toEqual([{ plant: "tomato", bed: "b-1", planting: undefined }]);
    });
  }

  it("offers Log harvest for a zinnia, not for a bedding flower (petunia)", () => {
    const find = (id: string) => (plants as Plant[]).find((p) => p.id === id)!;
    const { unmount } = renderInspector(find("zinnia"));
    expect(screen.getByRole("button", { name: en.planner.actions.harvest })).toBeInTheDocument();
    unmount();
    renderInspector(find("petunia"));
    expect(screen.queryByRole("button", { name: en.planner.actions.harvest })).toBeNull();
    expect(screen.getByRole("button", { name: en.planner.actions.problem })).toBeInTheDocument();
  });
});
