/**
 * The planner's "Log harvest" link carries the planting (design §6.3): the
 * harvest dialog stores it with the entry, keeps it on edit and drops it when
 * plant or bed change (the entry then falls back to attribution).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { Bed, Garden, Planting } from "@/types/garden";
import { EPOCH, withPlantings } from "@/lib/plantings";
import { HarvestLog } from "@/components/harvest/HarvestLog";
import { ToastProvider } from "@/components/ui/Toast";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const initialState = useStore.getState();

function gardenWith(): Garden {
  const lettuce: Planting = { id: "pl-lettuce", plantId: "lettuce", cells: ["0-0"], status: "growing", plantedDate: "2026-04-01", updatedAt: EPOCH };
  const carrot: Planting = { id: "pl-carrot", plantId: "carrot", cells: ["1-0"], status: "growing", plantedDate: "2026-04-01", updatedAt: EPOCH };
  const mk = (id: string, plantings: Planting[]) =>
    withPlantings({ id, name: id === "b" ? "Bed A" : "Bed B", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, plantings);
  return { id: "g", name: "G", season: "2026", createdAt: "2026-01-01", updatedAt: EPOCH, beds: [mk("b", [lettuce, carrot]), mk("b2", [])] };
}

function open(url: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <MemoryRouter initialEntries={[url]}><HarvestLog /></MemoryRouter>
      </ToastProvider>
    </I18nextProvider>,
  );
}

function save(grams: string) {
  fireEvent.change(screen.getByLabelText(/^Weight/), { target: { value: grams } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

describe("harvest dialog and the planting link", () => {
  beforeEach(() => {
    useStore.setState(initialState, true);
    useStore.setState({ locale: "en", unitSystem: "metric", gardens: [gardenWith()], harvests: [] });
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  });

  it("stores the planting of the deep link", () => {
    open("/harvest?plant=lettuce&bed=b&planting=pl-lettuce");
    save("2");
    expect(useStore.getState().harvests).toHaveLength(1);
    expect(useStore.getState().harvests[0]).toMatchObject({ plantId: "lettuce", bedId: "b", plantingId: "pl-lettuce" });
  });

  it("ignores a planting that is not of that crop in that bed", () => {
    open("/harvest?plant=lettuce&bed=b&planting=pl-carrot");
    save("2");
    expect(useStore.getState().harvests[0].plantingId).toBeUndefined();
  });

  it("drops the link when the bed changes", () => {
    open("/harvest?plant=lettuce&bed=b&planting=pl-lettuce");
    fireEvent.change(screen.getByRole("combobox", { name: /^Bed/ }), { target: { value: "b2" } });
    save("2");
    expect(useStore.getState().harvests[0]).toMatchObject({ bedId: "b2", plantingId: undefined });
  });

  it("keeps the link when an entry is edited without changing plant or bed", () => {
    useStore.setState({ harvests: [{ id: "h1", gardenId: "g", bedId: "b", plantId: "lettuce", plantingId: "pl-lettuce", date: "2026-05-01", weightGrams: 500 }] });
    open("/harvest");
    fireEvent.click(screen.getByRole("button", { name: /Lettuce/ }));
    // 500 g opens in grams.
    save("300");
    expect(useStore.getState().harvests[0]).toMatchObject({ weightGrams: 300, plantingId: "pl-lettuce" });
  });
});
