import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { Bed, Planting } from "@/types/garden";
import { withPlantings } from "@/lib/plantings";
import { PlantingDateDialog, type PlantingDateMode } from "@/components/planner/PlantingDateDialog";

/**
 * The date dialog with one plant across squares (design plant-counts §7.2): promote and clear act on the whole
 * footprint, so "Only this cell" is not offered; an intercrop may still go on one of its squares.
 */
const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

/** "Only this cell", or in intercrop mode on a square bed "Only this square". */
const ONLY = /^Only this (cell|square)$/;
const T1 = "2026-04-01T10:00:00.000Z";
const count = { plants: 1, cells: 2, plantId: "tomato" };
const footprint = (status: Planting["status"], over: Partial<Planting> = {}): Planting => ({
  id: "fp", plantId: "tomato", cells: ["0-0", "1-0"], status, plannedDate: "2026-04-10", updatedAt: T1, onePlant: true, count,
  ...(status === "growing" ? { plantedDate: "2026-04-10" } : {}), ...over,
});
const squareBed = (p: Planting): Bed => withPlantings({
  id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: 30.48,
}, [p]);

function open(mode: PlantingDateMode, planting: Planting, onConfirm = vi.fn()) {
  render(
    <I18nextProvider i18n={i18n}>
      <PlantingDateDialog mode={mode} planting={planting} bed={squareBed(planting)} cellKey="1-0" todayIso="2026-04-20"
        intercropPlantId={mode === "intercrop" ? "basil" : undefined} onConfirm={onConfirm} onClose={() => {}} />
    </I18nextProvider>,
  );
  return { dialog: screen.getByRole("dialog"), onConfirm };
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
});

describe("PlantingDateDialog and one plant across squares", () => {
  it("Mark planted on a footprint offers no 'Only this cell' and confirms for all keys", () => {
    const { dialog, onConfirm } = open("promote", footprint("planned"));
    expect(within(dialog).queryByRole("checkbox", { name: ONLY })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark planted" }));
    expect(onConfirm).toHaveBeenCalledWith("2026-04-20", undefined, undefined);
  });

  it("Clear on a footprint offers no 'Only this cell'", () => {
    const { dialog } = open("clear", footprint("growing"));
    expect(within(dialog).queryByRole("checkbox", { name: ONLY })).toBeNull();
  });

  it("an intercrop on a footprint may still go on one square", () => {
    const { dialog } = open("intercrop", footprint("growing"));
    expect(within(dialog).getByRole("checkbox", { name: ONLY })).toBeInTheDocument();
  });

  it("an ordinary block of the same squares keeps 'Only this cell'", () => {
    const { onePlant: _o, ...plain } = footprint("planned");
    void _o;
    const { dialog } = open("promote", plain);
    expect(within(dialog).getByRole("checkbox", { name: ONLY })).toBeInTheDocument();
  });
});
