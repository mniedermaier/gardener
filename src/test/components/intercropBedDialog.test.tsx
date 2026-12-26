import { describe, it, expect, vi, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import type { Bed, Planting } from "@/types/garden";
import { useStore } from "@/store";
import { withPlantings } from "@/lib/plantings";
import { withIntercrops } from "@/lib/layers";

/**
 * The bed dialog on a bed with only intercrops (docs/design/intercropping.md
 * §4, §13 "Bed dialog"): the size lock offers a new bed instead of a plain save,
 * and a shrink that cuts a planned or growing intercrop shows the warning.
 */

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: () => {}, confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { BedDialog } = await import("@/components/planner/PlannerDialogs");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;

const T = "2026-04-01T10:00:00.000Z";
const FT = 30.48;
const plan = (id: string, cells: string[]): Planting => ({ id, plantId: "bean", cells, status: "planned", plannedDate: "2027-05-01", updatedAt: T });
const intercropBed = (intercrops: Planting[], over: Partial<Bed> = {}): Bed =>
  withIntercrops(withPlantings({ id: "b1", name: "Three sisters", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [], ...over }, []), intercrops);

function open(bed: Bed) {
  useStore.setState({ gardens: [{ id: "g1", name: "G", season: "2026", beds: [bed], createdAt: T, updatedAt: T }], activeGardenId: "g1", gridCellSizeCm: 30, unitSystem: "metric" });
  render(wrap(<BedDialog open bed={bed} gridCellSizeCm={30} onClose={() => {}} onSave={vi.fn()} />));
  return within(screen.getByRole("dialog"));
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); });
});

describe("BedDialog on a bed with only intercrops", () => {
  it("a new effective cell size offers a new bed, no plain save", async () => {
    const dialog = open(intercropBed([plan("bean", ["0-0"])], { layout: "squares", cellSizeCm: FT }));
    expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.click(dialog.getByText("Customize square size"));
    fireEvent.change(dialog.getByLabelText("Square size (cm)"), { target: { value: "30" } });
    expect(dialog.queryByRole("button", { name: "Save" })).toBeNull();
    expect(dialog.getByRole("button", { name: "Create a new bed with this grid" })).toBeInTheDocument();
  });

  it("a shrink that cuts a planned intercrop shows the warning; one that cuts none does not", async () => {
    let dialog = open(intercropBed([plan("bean", ["3-0"])]));
    const width = dialog.getByLabelText(/^Width/);
    await userEvent.clear(width);
    await userEvent.type(width, "0.9");
    expect(dialog.getByText("The bed gets smaller – plants outside the new size will be removed.")).toBeInTheDocument();
    cleanup();

    dialog = open(intercropBed([plan("bean", ["0-0"])]));
    const w2 = dialog.getByLabelText(/^Width/);
    await userEvent.clear(w2);
    await userEvent.type(w2, "0.9");
    expect(dialog.queryByText("The bed gets smaller – plants outside the new size will be removed.")).toBeNull();
  });
});
