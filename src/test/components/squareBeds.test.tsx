import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import type { ReactNode } from "react";
import plants from "@/data/plants.json";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useStore } from "@/store";
import { withPlantings } from "@/lib/plantings";

/**
 * Square beds in the UI (design plant-counts §7.1, §7.2, §7.4, §12 component
 * tests): the inspector's count field in both forms, the bed dialog's layout,
 * square size and "Create a new bed with this grid", the save flow with its
 * one undo, and the grid's count badges and accessible names.
 */

const toasts: Array<{ message: string; type: string; undo?: () => void }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string, opts?: { action?: { onClick: () => void } }) => toasts.push({ message, type, undo: opts?.action?.onClick }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { PlantCountField } = await import("@/components/planner/PlantCountField");
const { BedDialog } = await import("@/components/planner/PlannerDialogs");
const { useBedSave } = await import("@/components/planner/useBedSave");
const { EditableBedGrid } = await import("@/components/planner/BedGrid");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;

const plantMap = new Map((plants as Plant[]).map((p) => [p.id, p]));
const carrot = plantMap.get("carrot")!;
const FT = 30.48;
const T = "2026-04-01T10:00:00.000Z";
const growing = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "carrot", cells, status: "growing", plantedDate: "2026-04-10", plannedDate: "2026-04-10", updatedAt: T, ...over,
});
const squareBed = (plantings: Planting[], over: Partial<Bed> = {}): Bed =>
  withPlantings({ id: "b1", name: "Square bed", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: FT, ...over }, plantings);

function seed(beds: Bed[], over: Partial<Garden> = {}) {
  useStore.setState({
    gardens: [{ id: "g1", name: "G", season: "2026", beds, createdAt: T, updatedAt: T, ...over }],
    activeGardenId: "g1", gridCellSizeCm: 30, unitSystem: "metric",
  });
}
const storedBed = (id = "b1") => useStore.getState().gardens[0].beds.find((b) => b.id === id)!;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); });
});
beforeEach(() => { toasts.length = 0; });

/** The count field on the stored bed, re-rendered on every store change (as the inspector is). */
function CountHarness({ x = 0 }: { x?: number }) {
  const { gardens } = useStore(useShallow((s) => ({ gardens: s.gardens })));
  const bed = gardens[0].beds[0];
  const planting = bed.plantings.find((p) => p.cells.includes(`${x}-0`))!;
  return <PlantCountField gardenId="g1" bed={bed} planting={planting} plant={carrot} cellX={x} cellY={0} />;
}

describe("PlantCountField: whole densities", () => {
  beforeEach(() => seed([squareBed([growing("c", ["0-0", "1-0", "2-0", "3-0"])])]));

  it("shows plants per square with the crop's default as the hint and how many squares it applies to", () => {
    render(wrap(<CountHarness />));
    const field = screen.getByRole("textbox", { name: "Plants per square" });
    expect(field).toHaveValue("16");
    expect(field).toHaveAccessibleDescription(/Default for Carrot: 16.*Applies to all 4 squares of this planting/);
    expect(screen.getByRole("button", { name: "This square only" })).toBeInTheDocument();
  });

  it("− and + write the whole planting (density × keys); − stops at 1", async () => {
    render(wrap(<CountHarness />));
    await userEvent.click(screen.getByRole("button", { name: "Fewer plants" }));
    expect(storedBed().plantings[0].count).toEqual({ plants: 60, cells: 4, plantId: "carrot" });
    expect(screen.getByRole("textbox", { name: "Plants per square" })).toHaveValue("15");
    await userEvent.click(screen.getByRole("button", { name: "More plants" }));
    // Back at the default: no count is stored.
    expect(storedBed().plantings[0].count).toBeUndefined();
    act(() => useStore.getState().updatePlanting("g1", "b1", "c", { count: 4 }));
    expect(screen.getByRole("button", { name: "Fewer plants" })).toBeDisabled();
  });

  it("keyboard: Tab reaches −, the field and +; typing a number writes it; other text is never written and keeps its range error", async () => {
    render(wrap(<CountHarness />));
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("button", { name: "Fewer plants" })).toHaveFocus();
    await user.tab();
    const field = screen.getByRole("textbox", { name: "Plants per square" });
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, "9");
    expect(storedBed().plantings[0].count).toEqual({ plants: 36, cells: 4, plantId: "carrot" });
    await user.clear(field);
    await user.type(field, "x");
    expect(field).toHaveValue("x");
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription(/^Between 1 and 100/);
    expect(storedBed().plantings[0].count?.plants).toBe(36);
    // The unwritable text stays with its error instead of vanishing on blur.
    await user.tab();
    expect(field).toHaveValue("x");
    expect(screen.getByRole("button", { name: "More plants" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(storedBed().plantings[0].count).toEqual({ plants: 40, cells: 4, plantId: "carrot" });
    expect(field).toHaveValue("10");
    expect(field).toBeValid();
  });

  it("a number above the limit is not written and shows the range", () => {
    render(wrap(<CountHarness />));
    const field = screen.getByRole("textbox", { name: "Plants per square" });
    fireEvent.change(field, { target: { value: "101" } });
    expect(field).toBeInvalid();
    expect(screen.getByText("Between 1 and 100")).toBeInTheDocument();
    expect(storedBed().plantings[0].count).toBeUndefined();
    // 100 per square is the ceiling: written, and + stops there.
    fireEvent.change(field, { target: { value: "100" } });
    expect(storedBed().plantings[0].count).toEqual({ plants: 400, cells: 4, plantId: "carrot" });
    expect(screen.getByRole("button", { name: "More plants" })).toBeDisabled();
    expect(field).toBeValid();
  });

  it("an empty field is no error while typing, only after leaving it", () => {
    render(wrap(<CountHarness />));
    const field = screen.getByRole("textbox", { name: "Plants per square" });
    fireEvent.change(field, { target: { value: "" } });
    expect(field).toBeValid();
    expect(screen.queryByText("Between 1 and 100")).toBeNull();
    fireEvent.blur(field);
    expect(field).toBeInvalid();
    expect(field.className).toContain("border-danger!");
    expect(storedBed().plantings[0].count).toBeUndefined();
  });

  it("a total (uneven density) keeps the store's cap, not the per-square ceiling", () => {
    act(() => useStore.getState().updatePlanting("g1", "b1", "c", { count: 10 }));
    act(() => useStore.getState().splitCell("g1", "b1", 0, 0));
    act(() => useStore.getState().updatePlanting("g1", "b1", useStore.getState().gardens[0].beds[0].plantings.find((p) => p.cells.length === 3)!.id, { count: 500 }));
    render(wrap(<CountHarness x={1} />));
    const field = screen.getByRole("textbox", { name: "Plants in this planting" });
    expect(field).toHaveValue("500");
    expect(field).toBeValid();
    expect(screen.getByRole("button", { name: "More plants" })).toBeEnabled();
  });

  it("shows the density note above twice the default", async () => {
    render(wrap(<CountHarness />));
    const field = screen.getByRole("textbox", { name: "Plants per square" });
    fireEvent.change(field, { target: { value: "33" } });
    expect(screen.getByRole("note")).toHaveTextContent("Carrot: 33 per square, denser than the spacing allows");
    fireEvent.change(field, { target: { value: "32" } });
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("\"This square only\" splits the square off; the field then applies to it alone", async () => {
    render(wrap(<CountHarness x={1} />));
    await userEvent.click(screen.getByRole("button", { name: "This square only" }));
    expect(storedBed().plantings.map((p) => p.cells)).toEqual([["0-0", "2-0", "3-0"], ["1-0"]]);
    expect(screen.queryByRole("button", { name: "This square only" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Plants per square" }), { target: { value: "4" } });
    expect(storedBed().plantings[1].count).toEqual({ plants: 4, cells: 1, plantId: "carrot" });
    expect(storedBed().plantings[0].count).toBeUndefined();
  });
});

describe("PlantCountField: uneven densities", () => {
  beforeEach(() => seed([squareBed([growing("c", ["0-0", "1-0", "2-0"], { count: { plants: 10, cells: 3, plantId: "carrot" } })])]));

  it("shows the total with the per-square caption; editing writes the total; Per square rounds to a whole number", async () => {
    render(wrap(<CountHarness />));
    const field = screen.getByRole("textbox", { name: "Plants in this planting" });
    expect(field).toHaveValue("10");
    expect(field).toHaveAccessibleDescription(/≈ 3\.3 per square/);
    fireEvent.change(field, { target: { value: "11" } });
    expect(storedBed().plantings[0].count).toEqual({ plants: 11, cells: 3, plantId: "carrot" });
    await userEvent.click(screen.getByRole("button", { name: "Per square" }));
    expect(storedBed().plantings[0].count).toEqual({ plants: 12, cells: 3, plantId: "carrot" });
    expect(screen.getByRole("textbox", { name: "Plants per square" })).toHaveValue("4");
  });
});

describe("BedDialog: layout and square size", () => {
  const open = (props: Partial<Parameters<typeof BedDialog>[0]> = {}) => {
    const onSave = vi.fn();
    render(wrap(<BedDialog open gridCellSizeCm={30} onClose={() => {}} onSave={onSave} {...props} />));
    return { onSave, dialog: within(screen.getByRole("dialog")) };
  };
  const customize = (dialog: ReturnType<typeof within>) => dialog.getByText("Customize square size");

  it("saves the metric default with the field collapsed and keeps a custom size after closing it", async () => {
    seed([]);
    const { dialog, onSave } = open();
    expect(dialog.getByRole("radio", { name: "Grid" })).toBeChecked();
    expect(dialog.queryByLabelText(/size \(cm\)/)).toBeNull();
    await userEvent.click(dialog.getByRole("radio", { name: "Squares" }));
    const disclosure = customize(dialog);
    expect(disclosure.closest("details")).not.toHaveAttribute("open");
    expect(dialog.getByText(/4 × 8 squares \(30\scm each\)/)).toBeInTheDocument();
    await userEvent.type(dialog.getByLabelText("Name"), "SFG");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ layout: "squares", cellSizeCm: 30 }));

    await userEvent.click(disclosure);
    expect(dialog.getByLabelText("Square size (cm)")).toHaveValue("30");
    fireEvent.change(dialog.getByLabelText("Square size (cm)"), { target: { value: "40" } });
    await userEvent.click(disclosure);
    expect(disclosure.closest("details")).not.toHaveAttribute("open");
    expect(dialog.getByText(/3 × 6 squares \(40\scm each\)/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ layout: "squares", cellSizeCm: 40 }));
  });

  it("saves the exact 12 in default in imperial and opens the field in inches", async () => {
    seed([]);
    useStore.setState({ unitSystem: "imperial" });
    const { dialog, onSave } = open();
    await userEvent.click(dialog.getByRole("radio", { name: "Squares" }));
    const disclosure = customize(dialog);
    expect(disclosure.closest("details")).not.toHaveAttribute("open");
    expect(dialog.getByText(/4 × 8 squares \(12\sin each\)/)).toBeInTheDocument();
    await userEvent.type(dialog.getByLabelText("Name"), "SFG");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ layout: "squares", cellSizeCm: 30.48 }));
    await userEvent.click(disclosure);
    expect(dialog.getByLabelText("Square size (in)")).toHaveValue("12");
  });

  it("stores a size typed in inches converted to cm", async () => {
    seed([]);
    useStore.setState({ unitSystem: "imperial" });
    const { dialog, onSave } = open();
    await userEvent.type(dialog.getByLabelText("Name"), "SFG");
    await userEvent.click(dialog.getByRole("radio", { name: "Squares" }));
    await userEvent.click(customize(dialog));
    await userEvent.clear(dialog.getByLabelText("Square size (in)"));
    await userEvent.type(dialog.getByLabelText("Square size (in)"), "18");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ layout: "squares", cellSizeCm: 45.72 }));
  });

  it("an out-of-range size keeps Save disabled and says the range", async () => {
    seed([]);
    const { dialog } = open();
    await userEvent.type(dialog.getByLabelText("Name"), "SFG");
    await userEvent.click(dialog.getByRole("radio", { name: "Squares" }));
    const disclosure = customize(dialog);
    await userEvent.click(disclosure);
    await userEvent.clear(dialog.getByLabelText("Square size (cm)"));
    await userEvent.type(dialog.getByLabelText("Square size (cm)"), "5");
    const details = disclosure.closest("details")!;
    expect(within(details).getByText(/^Between 10\scm and 1\sm$/)).toBeInTheDocument();
    await userEvent.click(disclosure);
    expect(details.nextElementSibling).toHaveTextContent(/^Between 10\scm and 1\sm$/);
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("a bed with plantings: a new effective size offers a new bed (and the map switch), a layout switch alone saves", async () => {
    const bed = squareBed([growing("c", ["0-0"])]);
    seed([bed]);
    const { dialog, onSave } = open({ bed, placedOnMap: true });
    await userEvent.click(customize(dialog));
    const details = () => customize(dialog).closest("details")!;
    expect(within(details()).getByText(/keeps its own cell size/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.change(dialog.getByLabelText("Square size (cm)"), { target: { value: "30" } });
    expect(dialog.queryByRole("button", { name: "Save" })).toBeNull();
    expect(within(details()).getByText(/Beds with crops or history keep their cell size/)).toBeInTheDocument();
    // Closing the field keeps the reason for "Create a new bed" in view (a copy below it, hidden by CSS while open).
    await userEvent.click(customize(dialog));
    await waitFor(() => expect(details()).not.toHaveAttribute("open"));
    expect(details().nextElementSibling).toHaveTextContent(/Beds with crops or history keep their cell size/);
    // Also after the field remounts closed (layout round trip).
    await userEvent.click(customize(dialog));
    await userEvent.click(dialog.getByRole("radio", { name: "Grid" }));
    await userEvent.click(dialog.getByRole("radio", { name: "Squares" }));
    expect(details()).not.toHaveAttribute("open");
    expect(details().nextElementSibling).toHaveTextContent(/Beds with crops or history keep their cell size/);
    const place = dialog.getByRole("checkbox", { name: "Use the old bed’s place on the map" });
    expect(place).toBeChecked();
    await userEvent.click(dialog.getByRole("button", { name: "Create a new bed with this grid" }));
    // The confirmation step suggests renaming the old bed, which keeps its history.
    const step = within(screen.getByRole("dialog"));
    expect(step.getByLabelText("Name of the old bed")).toHaveValue(`Square bed (until ${new Date().getFullYear()})`);
    expect(step.getByText(/“Square bed \(new grid\)” is created empty/)).toBeInTheDocument();
    await userEvent.click(step.getByRole("button", { name: "Create bed" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ cellSizeCm: 30 }), { oldName: `Square bed (until ${new Date().getFullYear()})`, usePlace: true });
  });

  it("Bed.replaces: the hints say the rotation carries over; a replacing bed's dialog names the bed it continues", async () => {
    const bed = squareBed([growing("c", ["0-0"])]);
    seed([bed]);
    const first = open({ bed });
    await userEvent.click(customize(first.dialog));
    fireEvent.change(first.dialog.getByLabelText("Square size (cm)"), { target: { value: "30" } });
    expect(within(customize(first.dialog).closest("details")!).getByText(/its rotation hints still count what grew in the old bed/)).toBeInTheDocument();
    await userEvent.click(first.dialog.getByRole("button", { name: "Create a new bed with this grid" }));
    expect(within(screen.getByRole("dialog")).getByText(/rotation hints still count what grew in the old bed/)).toBeInTheDocument();
    cleanup();

    const replacing = squareBed([], { id: "b2", name: "Square bed (new grid)", replaces: "b1" });
    seed([bed, replacing]);
    const second = open({ bed: replacing });
    expect(second.dialog.getByText((_, el) => el?.tagName === "P" && el.textContent === "Continues the rotation of Square bed")).toBeInTheDocument();
    cleanup();
    // The old bed itself, and a link to a bed that is gone, show nothing.
    seed([bed, { ...replacing, replaces: "gone" }]);
    expect(open({ bed }).dialog.queryByText(/Continues the rotation/)).toBeNull();
    cleanup();
    expect(open({ bed: { ...replacing, replaces: "gone" } }).dialog.queryByText(/Continues the rotation/)).toBeNull();
  });

  it("a bed with plantings switched to another layout at the same size saves normally; an empty bed may change its size", async () => {
    const classic = withPlantings({ id: "b2", name: "Classic", x: 0, y: 0, width: 4, height: 8, environmentType: "outdoor_bed", cells: [], plantings: [] }, [growing("c", ["0-0"])]);
    seed([classic]);
    const first = open({ bed: classic });
    await userEvent.click(first.dialog.getByRole("radio", { name: "Squares" }));
    // The bed keeps its 30 cm: the size field shows it and Save stays.
    await userEvent.click(customize(first.dialog));
    expect(first.dialog.getByLabelText("Square size (cm)")).toHaveValue("30");
    expect(first.dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    cleanup();

    const empty = squareBed([]);
    seed([empty]);
    const second = open({ bed: empty });
    await userEvent.click(customize(second.dialog));
    fireEvent.change(second.dialog.getByLabelText("Square size (cm)"), { target: { value: "30" } });
    expect(second.dialog.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});

describe("useBedSave", () => {
  const hook = () => {
    const pushUndo = vi.fn();
    const { result } = renderHook(() => useBedSave("g1", { pushUndo, guardUndo: (fn) => fn }), { wrapper: ({ children }) => wrap(children) });
    return { save: result.current, pushUndo };
  };
  const draft = (over: Record<string, unknown> = {}) => ({
    name: "Square bed", widthM: 1.2, heightM: 2.4, environmentType: "outdoor_bed" as const,
    greenhouseConfig: { material: "glass" as const, heated: false, ventilation: "manual" as const, minTempC: 5, maxTempC: 35, frostProtectionWeeks: 4 },
    coldFrameConfig: { frostProtectionWeeks: 3 }, raisedBedConfig: { heightCm: 80 }, containerConfig: { volumeLiters: 30, material: "terracotta" as const },
    layout: "squares" as const, cellSizeCm: 30, ...over,
  });

  it("creates a square bed with its own size; a classic bed without one", () => {
    seed([]);
    const { save } = hook();
    const r = save(draft(), undefined);
    expect(r.kind).toBe("created");
    expect(useStore.getState().gardens[0].beds[0]).toMatchObject({ layout: "squares", cellSizeCm: 30, width: 4, height: 8 });
    save(draft({ name: "Classic", layout: "grid" }), undefined);
    expect(useStore.getState().gardens[0].beds[1].cellSizeCm).toBeUndefined();
  });

  it("switches a planted classic bed to squares at the same size through setBedGrid", () => {
    const classic = withPlantings({ id: "b2", name: "Classic", x: 0, y: 0, width: 4, height: 8, environmentType: "outdoor_bed", cells: [], plantings: [] }, [growing("c", ["0-0"])]);
    seed([classic]);
    const { save } = hook();
    expect(save(draft({ name: "Classic" }), classic).kind).toBe("saved");
    expect(storedBed("b2")).toMatchObject({ layout: "squares", cellSizeCm: 30, width: 4, height: 8 });
    expect(storedBed("b2").plantings[0].cells).toEqual(["0-0"]);
  });

  it("replace: a new empty bed with the grid, the old one renamed and its map place taken; one undo puts everything back", () => {
    const bed = squareBed([growing("c", ["0-0"])], { width: 4, height: 8 });
    seed([bed]);
    useStore.getState().initSite("g1");
    const oldPlace = useStore.getState().gardens[0].site!.objects[0];
    const { save, pushUndo } = hook();
    const r = save(draft(), bed, { oldName: "Square bed (until 2026)", usePlace: true });
    expect(r).toMatchObject({ kind: "replaced", placement: "swapped" });
    const beds = useStore.getState().gardens[0].beds;
    expect(beds.map((b) => b.name)).toEqual(["Square bed (until 2026)", "Square bed (new grid)"]);
    expect(beds[1]).toMatchObject({ layout: "squares", cellSizeCm: 30, plantings: [] });
    expect(beds[0].plantings).toHaveLength(1);
    const site = useStore.getState().gardens[0].site!;
    expect(site.objects.map((o) => (o.kind === "bed" ? o.bedId : o.id))).toEqual([beds[1].id]);
    expect(toasts.map((x) => x.message)).toContain("“Square bed (new grid)” created with the new grid");
    expect(pushUndo).toHaveBeenCalledTimes(1);

    act(() => toasts.find((x) => x.undo)!.undo!());
    const after = useStore.getState().gardens[0];
    expect(after.beds.map((b) => b.name)).toEqual(["Square bed"]);
    expect(after.site!.objects).toEqual([{ ...oldPlace, updatedAt: expect.any(String) }]);
  });

  it("replace: the new bed replaces the old one for the rotation (Bed.replaces); other saves set no link", () => {
    const bed = squareBed([growing("c", ["0-0"])]);
    seed([bed]);
    const { save } = hook();
    const r = save(draft(), bed, { oldName: "Square bed", usePlace: false });
    if (r.kind !== "replaced") throw new Error(r.kind);
    expect(storedBed(r.bedId).replaces).toBe("b1");
    expect(storedBed("b1")).not.toHaveProperty("replaces");
    const created = save(draft({ name: "Fresh" }), undefined);
    if (created.kind !== "created") throw new Error(created.kind);
    expect(storedBed(created.bedId)).not.toHaveProperty("replaces");
  });

  it("the undo does nothing once the new bed has crops", () => {
    const bed = squareBed([growing("c", ["0-0"])]);
    seed([bed]);
    const { save } = hook();
    const r = save(draft(), bed, { oldName: "Square bed", usePlace: false });
    if (r.kind !== "replaced") throw new Error(r.kind);
    act(() => useStore.getState().setCell("g1", r.bedId, { cellX: 0, cellY: 0, plantId: "carrot" }));
    act(() => toasts.find((x) => x.undo)!.undo!());
    expect(useStore.getState().gardens[0].beds).toHaveLength(2);
    expect(toasts.at(-1)?.message).toBe("Undo is no longer available: the new bed already has crops.");
  });
});

describe("EditableBedGrid in square beds", () => {
  it("names the count of every square, draws dots for perfect squares and a badge otherwise", () => {
    const bed = squareBed([
      growing("c", ["0-0"]),
      growing("b", ["1-0", "2-0", "3-0"], { plantId: "bean", count: { plants: 10, cells: 3, plantId: "bean" } }),
      growing("t", ["0-1"], { plantId: "tomato" }),
    ]);
    const getPlantName = (id: string) => en.plants.catalog[id]?.name ?? id;
    const { container } = render(wrap(
      <EditableBedGrid bed={bed} plantMap={plantMap} getPlantName={getPlantName} mode="inspect" conflicts={new Map()} selectedKey={null} zoom={1} onActivate={() => {}} gridCellSizeCm={30} />,
    ));
    expect(screen.getByRole("group", { name: "Square bed grid, 4 × 4 squares" })).toBeInTheDocument();
    const cell = (x: number, y: number) => container.querySelector<HTMLElement>(`[data-x="${x}"][data-y="${y}"]`)!;
    expect(cell(0, 0)).toHaveAccessibleName("Carrot, 16 plants, Row 1, square 1");
    expect(cell(0, 0).querySelector("[data-dots='16']")).not.toBeNull();
    expect(cell(1, 0)).toHaveAccessibleName(/≈ 3\.3 per square/);
    expect(cell(1, 0).querySelector("[data-count-badge]")).toHaveTextContent("3.3");
    // One plant per square: the icon says it, no mark.
    expect(cell(0, 1)).toHaveAccessibleName(/Tomato, 1 plant, Row 2, square 1/);
    expect(cell(0, 1).querySelector("[data-count-badge], [data-dots]")).toBeNull();
    expect(cell(3, 3)).toHaveAccessibleName("Empty square, Row 4, square 4");
  });
});
