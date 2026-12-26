import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Planting } from "@/types/garden";
import { useStore } from "@/store";
import { withPlantings } from "@/lib/plantings";
import { bedIntercrops, withIntercrops } from "@/lib/layers";
import { intercropMarks } from "@/lib/intercropMarks";
import type { OccupancyCtx } from "@/lib/occupancy";

/**
 * Intercropping on classic and square beds (docs/design/intercropping.md §8.1,
 * §8.3, §13 "Components"): the chip in its three sizes, accessible names, the
 * inspector's "Intercrops here", the add flow (whole planting, only this cell,
 * the three-per-cell refusal), the intercrop inspector with its keyboard path,
 * undo of every intercrop action, the crop list rows and the glossary terms.
 */

type ToastCall = { message: string; type: string; action?: { label: string; onClick: () => void } };
const toasts: ToastCall[] = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string, opts?: { action?: ToastCall["action"] }) => toasts.push({ message, type, action: opts?.action }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

// The planner's DndContext, wrapped so a test can play a palette drag (its handlers) without pointer geometry.
type DragHandlers = { onDragStart?: (event: unknown) => void; onDragEnd?: (event: unknown) => void };
const dnd = vi.hoisted(() => ({ props: null as DragHandlers | null }));
vi.mock("@dnd-kit/core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...mod,
    DndContext: (props: Parameters<typeof mod.DndContext>[0]) => {
      dnd.props = props as DragHandlers;
      return <mod.DndContext {...props} />;
    },
  };
});

/** A palette drag of `plantId`, dropped on a grid cell (or on nothing). */
function drag(plantId: string, over: { bedId: string; x: number; y: number } | null) {
  const active = { id: `palette-${plantId}`, data: { current: { plantId } }, rect: { current: { initial: null, translated: null } } };
  act(() => dnd.props!.onDragStart!({ active }));
  act(() => dnd.props!.onDragEnd!({ active, over: over && { id: `cell-${over.bedId}-${over.x}-${over.y}`, data: { current: over }, rect: null }, delta: { x: 0, y: 0 } }));
}

const { GardenPlanner } = await import("@/components/planner/GardenPlanner");
const { EditableBedGrid } = await import("@/components/planner/BedGrid");
const { BedCropList } = await import("@/components/planner/BedCropList");
const { useIntercropActions } = await import("@/components/planner/useIntercropActions");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const getPlantName = (id: string) => en.plants.catalog[id]?.name ?? id;
const T = "2026-05-01T10:00:00.000Z";
const all9 = ["0-0", "1-0", "2-0", "0-1", "1-1", "2-1", "0-2", "1-2", "2-2"];
const grow = (id: string, plantId: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId, cells, status: "growing", plantedDate: "2026-05-10", plannedDate: "2026-05-10", updatedAt: T, ...over,
});
const plan = (id: string, plantId: string, cells: string[], plannedDate: string): Planting => ({ id, plantId, cells, status: "planned", plannedDate, updatedAt: T });
const ctx = (): OccupancyCtx => ({ lastFrostDate: "2026-05-15", today: new Date(2026, 5, 1), plantMap, locationLat: null, gardenCreatedAt: T });
const corn = grow("corn", "corn", all9);
const sisters = (layout?: Partial<Bed>) => withIntercrops(
  withPlantings({ id: "b1", name: "Three sisters", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [], ...layout }, [corn]),
  [grow("bean", "bean", all9), grow("pump", "pumpkin", all9)],
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 5, 1, 10));
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  toasts.length = 0;
});
afterEach(() => vi.useRealTimers());

// --- The chip and the accessible names (BedGrid) ------------------------------------------------

function renderGrid(bed: Bed, zoom: number, extra: Partial<Parameters<typeof EditableBedGrid>[0]> = {}) {
  return render(wrap(
    <EditableBedGrid bed={bed} plantMap={plantMap} getPlantName={getPlantName} mode="inspect" conflicts={new Map()} selectedKey={null} zoom={zoom}
      onActivate={() => {}} intercrops={intercropMarks(bed, null, ctx())} {...extra} />,
  ));
}
const cell = (x: number, y: number) => document.querySelector<HTMLButtonElement>(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`)!;
const chip = (x: number, y: number) => cell(x, y).querySelector<HTMLElement>("[data-intercrop-chip]");

describe("the intercrop chip (jsdom measures no width: cells are 48 px × zoom)", () => {
  it("from 56 px: the first growing intercrop's icon and +n", () => {
    renderGrid(sisters(), 1.25);
    expect(chip(0, 0)).toHaveAttribute("data-intercrop-chip", "more");
    expect(chip(0, 0)!.textContent!.trim()).toBe("+1");
    expect(chip(0, 0)!.querySelector("svg, img, span")).not.toBeNull();
    expect(chip(0, 0)).toHaveAttribute("aria-hidden", "true");
  });

  it("44–56 px: the icon only, no count", () => {
    renderGrid(sisters(), 1);
    expect(chip(1, 1)).toHaveAttribute("data-intercrop-chip", "icon");
    expect(chip(1, 1)!.textContent!.trim()).toBe("");
  });

  it("under 44 px: a 6 px dot", () => {
    renderGrid(sisters(), 0.75);
    expect(chip(2, 2)).toHaveAttribute("data-intercrop-chip", "dot");
    expect(chip(2, 2)!.className).toContain("size-1.5");
  });

  it("a planned intercrop fades the chip; a growing one goes first", () => {
    const bed = withIntercrops(withPlantings(sisters(), [corn]), [plan("sq", "squash", ["0-0"], "2026-07-01"), grow("bean", "bean", ["1-0"])]);
    renderGrid(bed, 1.25);
    expect(chip(0, 0)!.querySelector(".opacity-55")).not.toBeNull();
    expect(chip(1, 0)!.querySelector(".opacity-55")).toBeNull();
    expect(chip(2, 0)).toBeNull();
  });

  it("names the intercrops in the cell's accessible name, with the list in the locale", () => {
    renderGrid(sisters(), 1);
    expect(cell(0, 0)).toHaveAccessibleName("Corn, with Bush Bean and Pumpkin as intercrops, Row 1, cell 1");
    // One intercrop, on an empty cell: appended to the empty cell's name.
    const lone = withIntercrops(withPlantings({ ...sisters(), plantings: [] }, []), [grow("bean", "bean", ["2-2"])]);
    document.body.innerHTML = "";
    renderGrid(lone, 1);
    expect(cell(2, 2)).toHaveAccessibleName(/^Empty cell.*, with Bush Bean as intercrop$/);
  });

  it("square beds use their own words and the same chip", () => {
    renderGrid(sisters({ layout: "squares", cellSizeCm: 30.48 }), 1.25);
    expect(cell(0, 0).getAttribute("aria-label")).toMatch(/^Corn, with Bush Bean and Pumpkin as intercrops, .*Row 1, square 1$/);
    expect(chip(0, 0)).toHaveAttribute("data-intercrop-chip", "more");
  });

  it("the selected intercrop's cells get the inset sky ring; others do not", () => {
    renderGrid(sisters(), 1, { intercropKeys: new Set(["0-0", "1-0"]) });
    expect(cell(0, 0).querySelector("[data-intercrop-selected]")!.className).toContain("ring-inset");
    expect(cell(1, 0).querySelector("[data-intercrop-selected]")).not.toBeNull();
    expect(cell(2, 0).querySelector("[data-intercrop-selected]")).toBeNull();
  });

  it("a bed without intercrops renders exactly as before (same markup with and without the prop)", () => {
    const bed = withPlantings({ id: "b2", name: "Plain", x: 0, y: 0, width: 3, height: 2, environmentType: "outdoor_bed", cells: [], plantings: [] }, [grow("c", "carrot", ["0-0", "1-0"])]);
    const { container, unmount } = render(wrap(
      <EditableBedGrid bed={bed} plantMap={plantMap} getPlantName={getPlantName} mode="inspect" conflicts={new Map()} selectedKey="0-0" zoom={1} onActivate={() => {}} />,
    ));
    const before = container.innerHTML;
    unmount();
    const after = renderGrid(bed, 1, { selectedKey: "0-0" }).container.innerHTML;
    expect(after).toBe(before);
    expect(document.querySelector("[data-intercrop-chip]")).toBeNull();
  });
});

// --- The planner: inspector, add flow, intercrop inspector, undo --------------------------------

let gid = "";
let bid = "";
const stored = () => useStore.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;
const aside = () => document.querySelector<HTMLElement>("aside")!;

function seed(intercrops: Planting[] = [], layout?: Partial<Bed>) {
  useStore.setState({ gardens: [], seasonArchives: [], syncEpoch: 0, lastFrostDate: "2026-05-15", locationLat: null, customPlants: [], locale: "en", gridCellSizeCm: 30, unitSystem: "metric" });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "Three sisters", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed", ...(layout as object) });
  bid = useStore.getState().gardens[0].beds[0].id;
  s.setBedPlantings(gid, bid, [corn], intercrops);
}

function renderPlanner(search = `?bed=${bid}`) {
  return render(wrap(
    <MemoryRouter initialEntries={[`/planner${search}`]}>
      <Routes><Route path="/planner" element={<GardenPlanner />} /></Routes>
    </MemoryRouter>,
  ));
}

/** From the open inspector: "Add intercrop", then a crop from "All". Returns the open dialog. */
async function pickIntercrop(user: ReturnType<typeof userEvent.setup>, plantName: RegExp) {
  await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));
  expect(within(aside()).getByRole("heading", { name: "Intercrop on Corn" })).toBeInTheDocument();
  await user.click(within(aside()).getByRole("radio", { name: "All" }));
  await user.click(within(aside()).getByRole("button", { name: plantName }));
  return screen.getByRole("dialog", { name: "Intercrop on Corn" });
}

/** Inspect a cell, then pickIntercrop. */
async function startAdd(user: ReturnType<typeof userEvent.setup>, plantName: RegExp, x = 1, y = 1) {
  await user.click(cell(x, y));
  return pickIntercrop(user, plantName);
}

describe("planner: Intercrops here and the add flow", () => {
  it("a main crop's inspector offers Add intercrop; a bed without intercrops shows no list", async () => {
    seed();
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    const section = within(aside()).getByRole("region", { name: "Intercrops here" });
    expect(within(section).queryByRole("list")).toBeNull();
    expect(within(section).getByRole("button", { name: "Add intercrop" })).toBeEnabled();
    expect(document.querySelector("[data-bed-grid] [data-intercrop-chip]")).toBeNull();
  });

  it("whole planting: palette in intercrop mode, the date dialog, then the chip, the row, an announcing toast and undo", async () => {
    seed();
    renderPlanner();
    const user = userEvent.setup();
    const dialog = await startAdd(user, /^Bush Bean/);
    expect(within(dialog).getByRole("radio", { name: "In the ground" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "Only this cell" })).not.toBeChecked();
    expect(within(dialog).getByText("Otherwise on all 9 cells of Corn")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));

    const [bean] = bedIntercrops(stored());
    expect(bean).toMatchObject({ plantId: "bean", status: "growing", plantedDate: "2026-06-01" });
    expect(bean.cells.toSorted()).toEqual(all9.toSorted());
    // The main layer and its projection are untouched.
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn", cells: all9 })]);
    expect(toasts.at(-1)!.message).toBe("Bush Bean added as intercrop on 9 cells");
    // Back in the main crop's inspector, with the new row (and focus on it).
    const section = within(aside()).getByRole("region", { name: "Intercrops here" });
    const row = within(section).getByRole("button", { name: /^Bush Bean/ });
    expect(row).toHaveFocus();
    expect(chip(0, 0)).not.toBeNull();
    expect(cell(2, 2)).toHaveAccessibleName(/^Corn, with Bush Bean as intercrop, /);

    act(() => toasts.at(-1)!.action!.onClick());
    expect(stored()).not.toHaveProperty("intercrops");
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn" })]);
  });

  it("only this cell; a plan for later; Cancel leaves intercrop mode", async () => {
    seed();
    renderPlanner();
    const user = userEvent.setup();
    let dialog = await startAdd(user, /^Pumpkin/);
    await user.click(within(dialog).getByRole("checkbox", { name: "Only this cell" }));
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));
    expect(bedIntercrops(stored())).toEqual([expect.objectContaining({ plantId: "pumpkin", cells: ["1-1"], status: "growing" })]);
    expect(toasts.at(-1)!.message).toBe("Pumpkin added as intercrop on 1 cell");

    await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));
    await user.click(within(aside()).getByRole("button", { name: "Cancel" }));
    expect(within(aside()).getByRole("region", { name: "Intercrops here" })).toBeInTheDocument();

    dialog = await pickIntercrop(user, /^Bush Bean/);
    await user.click(within(dialog).getByRole("radio", { name: "Plan" }));
    const date = within(dialog).getByLabelText("Planned for");
    fireEvent.change(date, { target: { value: "2026-06-20" } });
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));
    expect(bedIntercrops(stored()).find((p) => p.plantId === "bean")).toMatchObject({ status: "planned", plannedDate: "2026-06-20" });
  });

  it("three growing intercrops on the cell: Add is disabled with the reason; a plan is still allowed elsewhere", async () => {
    seed([grow("a", "bean", ["1-1"]), grow("b", "pumpkin", ["1-1"]), grow("c", "squash", ["1-1"])]);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    const add = within(aside()).getByRole("button", { name: "Add intercrop" });
    expect(add).toBeDisabled();
    expect(add).toHaveAccessibleDescription("Already 3 growing intercrops here");
  });

  it("the whole planting is refused while one of its cells is full; only this cell or a plan goes through", async () => {
    seed([grow("a", "bean", ["0-0"]), grow("b", "pumpkin", ["0-0"]), grow("c", "squash", ["0-0"])]);
    renderPlanner();
    const user = userEvent.setup();
    const dialog = await startAdd(user, /^Pea/);
    const confirm = within(dialog).getByRole("button", { name: "Add intercrop" });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByRole("note")).toHaveTextContent("Part of the main crop already has 3 growing intercrops");
    await user.click(within(dialog).getByRole("radio", { name: "Plan" }));
    expect(confirm).toBeEnabled();
    await user.click(within(dialog).getByRole("radio", { name: "In the ground" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Only this cell" }));
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(bedIntercrops(stored()).find((p) => p.plantId === "pea")).toMatchObject({ cells: ["1-1"], status: "growing" });
  });

  it("square beds say square", async () => {
    seed([], { layout: "squares", cellSizeCm: 30.48 } as Partial<Bed>);
    renderPlanner();
    const user = userEvent.setup();
    const dialog = await startAdd(user, /^Bush Bean/);
    expect(within(dialog).getByRole("checkbox", { name: "Only this square" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));
    expect(toasts.at(-1)!.message).toBe("Bush Bean added as intercrop on 9 squares");
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    await user.click(within(aside()).getByRole("button", { name: "Remove from this square" }));
    expect(toasts.at(-1)!.message).toBe("Bush Bean removed from this square");
  });

  it("dragging from the palette in intercrop mode: a drop on the host picks the intercrop, any other drop ends the mode first", async () => {
    seed();
    const host = ["0-0", "1-0", "0-1", "1-1"];
    useStore.getState().setBedPlantings(gid, bid, [grow("corn", "corn", host)]);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));

    // On a cell of the corn (not the inspected one): the date dialog for that crop.
    drag("bean", { bedId: bid, x: 0, y: 0 });
    const dialog = screen.getByRole("dialog", { name: "Intercrop on Corn" });
    expect(within(dialog).getByText("Otherwise on all 4 cells of Corn")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));
    expect(bedIntercrops(stored())).toEqual([expect.objectContaining({ plantId: "bean", status: "growing" })]);
    expect(bedIntercrops(stored())[0].cells.toSorted()).toEqual(host.toSorted());

    // On an empty cell: intercrop mode ends, the crop is placed as a main crop as usual.
    await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));
    drag("pumpkin", { bedId: bid, x: 2, y: 2 });
    expect(screen.queryByRole("dialog", { name: "Intercrop on Corn" })).toBeNull();
    expect(within(aside()).queryByRole("heading", { name: "Intercrop on Corn" })).toBeNull();
    expect(stored().plantings).toEqual(expect.arrayContaining([expect.objectContaining({ plantId: "pumpkin", cells: ["2-2"] })]));
    expect(bedIntercrops(stored())).toHaveLength(1);

    // Dropped on nothing: the mode ends too, nothing is written.
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));
    const before = stored();
    drag("pea", null);
    expect(within(aside()).queryByRole("heading", { name: "Intercrop on Corn" })).toBeNull();
    expect(stored()).toBe(before);
  });
});

describe("planner: the intercrop inspector", () => {
  it("a row opens the intercrop with its label, the sky ring on its cells, Back to main crop (focused), Esc goes back too", async () => {
    seed([grow("bean", "bean", ["1-1", "2-1"]), grow("pump", "pumpkin", all9)]);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    const inspector = within(aside()).getByRole("region", { name: "Intercrop: Bush Bean" });
    expect(within(inspector).getByText("Intercrop")).toBeInTheDocument();
    const back = within(inspector).getByRole("button", { name: "Back to main crop" });
    expect(back).toHaveFocus();
    expect(cell(1, 1).querySelector("[data-intercrop-selected]")).not.toBeNull();
    expect(cell(2, 1).querySelector("[data-intercrop-selected]")).not.toBeNull();
    expect(cell(0, 0).querySelector("[data-intercrop-selected]")).toBeNull();
    // No main selection ring while the intercrop is selected... and back again.
    await user.click(back);
    expect(within(aside()).getByRole("button", { name: /^Bush Bean/ })).toHaveFocus();
    expect(document.querySelector("[data-intercrop-selected]")).toBeNull();

    await user.click(within(aside()).getByRole("button", { name: /^Pumpkin/ }));
    expect(within(aside()).getByRole("region", { name: "Intercrop: Pumpkin" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(within(aside()).getByRole("region", { name: "Intercrops here" })).toBeInTheDocument();
    // A tap on the grid selects the main crop as today.
    await user.click(within(aside()).getByRole("button", { name: /^Pumpkin/ }));
    await user.click(cell(1, 1));
    expect(within(aside()).queryByRole("region", { name: "Intercrop: Pumpkin" })).toBeNull();
    expect(within(aside()).getByRole("region", { name: "Intercrops here" })).toBeInTheDocument();
  });

  it("keyboard only: Tab reaches the rows and Add, Enter opens an intercrop", async () => {
    seed([grow("bean", "bean", all9)]);
    renderPlanner();
    const user = userEvent.setup();
    cell(1, 1).focus();
    await user.keyboard("{Enter}");
    const row = within(aside()).getByRole("button", { name: /^Bush Bean/ });
    const add = within(aside()).getByRole("button", { name: "Add intercrop" });
    for (let i = 0; i < 40 && document.activeElement !== row; i++) await user.tab();
    expect(row).toHaveFocus();
    await user.tab();
    expect(add).toHaveFocus();
    await user.tab({ shift: true });
    await user.keyboard("{Enter}");
    expect(within(aside()).getByRole("region", { name: "Intercrop: Bush Bean" })).toBeInTheDocument();
  });

  it("remove from this cell and delete, each with undo; the main crop is never touched", async () => {
    seed([grow("bean", "bean", ["1-1", "2-1"])]);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    await user.click(within(aside()).getByRole("button", { name: "Remove from this cell" }));
    expect(bedIntercrops(stored())).toEqual([expect.objectContaining({ id: "bean", cells: ["2-1"] })]);
    expect(toasts.at(-1)!.message).toBe("Bush Bean removed from this cell");
    // Gone from this cell: back to the main crop.
    expect(within(aside()).getByRole("region", { name: "Intercrops here" })).toBeInTheDocument();
    act(() => toasts.at(-1)!.action!.onClick());
    expect(bedIntercrops(stored())[0].cells).toEqual(["1-1", "2-1"]);

    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    await user.click(within(aside()).getByRole("button", { name: "Delete intercrop" }));
    expect(stored()).not.toHaveProperty("intercrops");
    expect(toasts.at(-1)!.message).toBe("Intercrop Bush Bean deleted");
    // The planner's own undo (header button) restores it too.
    await user.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(bedIntercrops(stored())).toEqual([expect.objectContaining({ id: "bean", cells: ["1-1", "2-1"] })]);
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn", cells: all9 })]);
  });

  it("clear goes through the date dialog and keeps the intercrop in history; edits write the intercrop", async () => {
    seed([grow("bean", "bean", all9)]);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    await user.type(within(aside()).getByRole("textbox", { name: "Variety" }), "Cobra");
    expect(bedIntercrops(stored())[0].variety).toBe("Cobra");
    await user.click(within(aside()).getByRole("button", { name: "Clear…" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Clear" }));
    expect(bedIntercrops(stored())[0]).toMatchObject({ status: "cleared", clearedDate: "2026-06-01" });
    expect(stored().plantings[0].status).toBe("growing");
    // Cleared: no longer on the cell today, so the inspector is back on the main crop.
    expect(within(aside()).getByRole("region", { name: "Intercrops here" })).toBeInTheDocument();
  });

  it("a past month: the intercrop of that time shows, read only, no Add", async () => {
    seed([grow("bean", "bean", all9, { status: "cleared", clearedDate: "2026-05-30", plantedDate: "2026-05-01", plannedDate: "2026-05-01" })]);
    useStore.getState().setBedPlantings(gid, bid, [grow("corn", "corn", all9, { plantedDate: "2026-04-20", plannedDate: "2026-04-20" })]);
    renderPlanner(`?bed=${bid}&at=2026-05`);
    const user = userEvent.setup();
    expect(chip(0, 0)!.querySelector(".opacity-55")).not.toBeNull();
    await user.click(cell(1, 1));
    expect(within(aside()).queryByRole("button", { name: "Add intercrop" })).toBeNull();
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    const inspector = within(aside()).getByRole("region", { name: "Intercrop: Bush Bean" });
    expect(within(inspector).queryByRole("button", { name: "Delete intercrop" })).toBeNull();
    expect(within(inspector).queryByRole("textbox")).toBeNull();
  });
});

describe("square beds: the intercrop's plant count", () => {
  it("the count writes the intercrop; This square only splits the intercrop, never the main crop", async () => {
    seed([grow("bean", "bean", all9)], { layout: "squares", cellSizeCm: 30.48 } as Partial<Bed>);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    const inspector = () => within(aside()).getByRole("region", { name: "Intercrop: Bush Bean" });
    fireEvent.change(within(inspector()).getByRole("textbox", { name: "Plants per square" }), { target: { value: "4" } });
    expect(bedIntercrops(stored())[0].count).toEqual({ plants: 36, cells: 9, plantId: "bean" });
    expect(stored().plantings[0].count).toBeUndefined();

    await user.click(within(inspector()).getByRole("button", { name: "This square only" }));
    const [rest, own] = bedIntercrops(stored());
    expect(rest).toMatchObject({ id: "bean" });
    expect(rest.cells).toHaveLength(8);
    expect(own).toMatchObject({ plantId: "bean", cells: ["1-1"] });
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn", cells: all9 })]);
    // The square's own intercrop stays open: the field now applies to it alone.
    expect(within(inspector()).queryByRole("button", { name: "This square only" })).toBeNull();
    fireEvent.change(within(inspector()).getByRole("textbox", { name: "Plants per square" }), { target: { value: "2" } });
    expect(bedIntercrops(stored())[1].count).toEqual({ plants: 2, cells: 1, plantId: "bean" });
    // The rest keeps its density (4 per square, stored as plants over cells, as splitCell leaves a main crop).
    expect(bedIntercrops(stored())[0].count).toEqual({ plants: 36, cells: 9, plantId: "bean" });
  });

  it("splitIntercropKey: the square's planting id; a last key is its own; main plantings and foreign keys are refused", () => {
    seed([grow("bean", "bean", ["0-0", "1-0"]), grow("one", "pumpkin", ["2-2"])]);
    const s = useStore.getState();
    expect(s.splitIntercropKey(gid, bid, "one", "2-2")).toBe("one");
    expect(s.splitIntercropKey(gid, bid, "corn", "0-0")).toBeNull();
    expect(s.splitIntercropKey(gid, bid, "bean", "2-2")).toBeNull();
    const id = s.splitIntercropKey(gid, bid, "bean", "1-0");
    expect(id).not.toBe("bean");
    expect(bedIntercrops(stored()).map((p) => [p.id === id ? "split" : p.id, p.cells])).toEqual([["bean", ["0-0"]], ["split", ["1-0"]], ["one", ["2-2"]]]);
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn", cells: all9 })]);
  });
});

describe("useIntercropActions: undo restores the intercrop layer only", () => {
  it("a main-crop edit made after the intercrop action survives its undo; both undo channels get the same revert", () => {
    seed();
    const pushUndo = vi.fn();
    const { result } = renderHook(() => useIntercropActions({ gardenId: gid, pushUndo, guardUndo: (fn) => fn }), { wrapper: ({ children }) => wrap(children) });
    let id: string | null = null;
    act(() => { id = result.current.add(bid, "bean", all9, "2026-06-01", false); });
    expect(id).not.toBeNull();
    expect(pushUndo).toHaveBeenCalledWith(expect.objectContaining({ label: "intercrop" }));
    // Later, the corn's variety is edited (a main-layer change).
    act(() => useStore.getState().updatePlanting(gid, bid, "corn", { variety: "Golden Bantam" }));
    act(() => toasts.at(-1)!.action!.onClick());
    expect(stored()).not.toHaveProperty("intercrops");
    expect(stored().plantings[0]).toMatchObject({ id: "corn", variety: "Golden Bantam" });
  });

  it("a refused add (fourth growing intercrop on a key) writes nothing and offers no undo", () => {
    seed([grow("a", "bean", ["0-0"]), grow("b", "pumpkin", ["0-0"]), grow("c", "squash", ["0-0"])]);
    const pushUndo = vi.fn();
    const { result } = renderHook(() => useIntercropActions({ gardenId: gid, pushUndo, guardUndo: (fn) => fn }), { wrapper: ({ children }) => wrap(children) });
    const before = stored();
    act(() => { expect(result.current.add(bid, "pea", ["0-0", "1-0"], "2026-06-01", false)).toBeNull(); });
    expect(stored()).toBe(before);
    expect(pushUndo).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
    // A plan on the same key is not capped.
    act(() => { expect(result.current.add(bid, "pea", ["0-0"], "2026-06-20", true)).not.toBeNull(); });
  });
});

describe("BedCropList: intercrops under their own subheading", () => {
  it("one row per intercrop, anchored at its first cell, selecting it; cleared ones stay out", async () => {
    const bed = withIntercrops(sisters(), [grow("bean", "bean", ["2-1", "1-2"]), grow("old", "pea", ["0-0"], { status: "cleared", clearedDate: "2026-05-30" })]);
    const onSelectIntercrop = vi.fn();
    render(wrap(<BedCropList bed={bed} plantMap={plantMap} getPlantName={getPlantName} onSelectCell={() => {}}
      intercrops={intercropMarks(bed, [new Date(2026, 4, 1), new Date(2026, 4, 31)], ctx())} onSelectIntercrop={onSelectIntercrop} selectedIntercropId="bean" />));
    const list = screen.getByRole("list", { name: "Intercrops" });
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAccessibleName(/^Bush Bean/);
    expect(rows[0]).toHaveAttribute("aria-pressed", "true");
    await userEvent.setup().click(rows[0]);
    expect(onSelectIntercrop).toHaveBeenCalledWith("bean", 2, 1);
  });

  it("without intercrops the list is as before (no subheading)", () => {
    const bed = withPlantings({ ...sisters(), intercrops: undefined }, [corn]);
    render(wrap(<BedCropList bed={bed} plantMap={plantMap} getPlantName={getPlantName} onSelectCell={() => {}} intercrops={intercropMarks(bed, null, ctx())} onSelectIntercrop={() => {}} />));
    expect(screen.queryByRole("list", { name: "Intercrops" })).toBeNull();
    expect(screen.getAllByRole("list")).toHaveLength(1);
  });
});

describe("intercrop glossary (docs/GLOSSARY.md)", () => {
  const load = (l: string) => JSON.parse(readFileSync(`public/locales/${l}/translation.json`, "utf8"));
  const TERM: Record<string, RegExp> = { de: /Mischkultur/, en: /intercrop/i, es: /cultivos? intercalados?/i, fr: /cultures? intercalaires?/i, sv: /medgröd/i };
  const NOT: Record<string, RegExp> = { de: /Mitkultur|Zwischenfrucht|Untersaat/, en: /companion/i, es: /cultivos? asociados?/i, fr: /cultures? associées?/i, sv: /samodling|mellangröd/i };

  for (const lang of Object.keys(TERM)) {
    it(`${lang}: the intercrop strings use the glossary term and none of the refused variants`, () => {
      const ic = load(lang).planner.intercrop as Record<string, string>;
      const named = ["label", "add", "listTitle", "cropListTitle", "inspectorLabel", "delete"];
      for (const k of named) expect(ic[k], `${lang} ${k}`).toMatch(TERM[lang]);
      for (const [k, v] of Object.entries(ic)) expect(v, `${lang} ${k}`).not.toMatch(NOT[lang]);
    });
  }

  it("de: companion hints and guilds no longer say Mischkultur (it names the intercrop only)", () => {
    const de = load("de");
    expect(de.onboarding.featurePlan).toBe("Beete im Raster planen, mit Hinweisen zu Pflanzpartnern");
    expect(de.guilds.hint).toMatch(/^Bewährte Pflanzgemeinschaften/);
    // Only strings about intercrops (planner.intercrop.*, validation.intercropSameCrop, …) may use the word.
    const misuse: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (typeof node === "string") { if (/Mischkultur/.test(node) && !/intercrop/i.test(path)) misuse.push(path); return; }
      if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
    };
    walk(de, "");
    expect(misuse).toEqual([]);
  });

  it("es and fr carry the _many form of every intercrop plural", () => {
    for (const lang of ["es", "fr"]) {
      const ic = load(lang).planner.intercrop as Record<string, string>;
      const bases = Object.keys(ic).filter((k) => k.endsWith("_one")).map((k) => k.slice(0, -4));
      for (const b of bases) expect(ic, `${lang} ${b}`).toHaveProperty(`${b}_many`);
    }
  });
});

describe("classic and square beds: inspector edits are undo steps (#125)", () => {
  const undoButton = () => screen.queryByRole("button", { name: "Undo (Ctrl+Z)" });

  it("square bed: the typed count is one step, This square only another; undo takes them back one by one", async () => {
    seed([], { layout: "squares", cellSizeCm: 30.48 } as Partial<Bed>);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    const field = () => within(aside()).getByRole("textbox", { name: "Plants per square" });
    for (const v of ["1", "12"]) fireEvent.change(field(), { target: { value: v } });
    expect(stored().plantings[0].count?.plants).toBe(108);
    await user.click(within(aside()).getByRole("button", { name: "This square only" }));
    expect(stored().plantings).toHaveLength(2);
    // Notes on the square's own planting: per keystroke, one step.
    const notes = within(aside()).getByRole("textbox", { name: /^Notes/ });
    for (const v of ["a", "ab"]) fireEvent.change(notes, { target: { value: v } });
    expect(stored().plantings.find((p) => p.cells.length === 1)!.notes).toBe("ab");
    await user.click(undoButton()!);
    expect(stored().plantings.find((p) => p.cells.length === 1)!.notes).toBeUndefined();
    await user.click(undoButton()!);
    expect(stored().plantings).toHaveLength(1);
    expect(stored().plantings[0].count?.plants).toBe(108);
    await user.click(undoButton()!);
    expect(stored().plantings[0].count).toBeUndefined();
    expect(undoButton()).toBeNull();
  });

  it("square bed intercrop: count, This square only and notes are steps in its layer; undoing the split reselects it", async () => {
    seed([grow("bean", "bean", all9)], { layout: "squares", cellSizeCm: 30.48 } as Partial<Bed>);
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    const inspector = () => within(aside()).getByRole("region", { name: "Intercrop: Bush Bean" });
    const mainBefore = stored().plantings;
    for (const v of ["2", "4"]) fireEvent.change(within(inspector()).getByRole("textbox", { name: "Plants per square" }), { target: { value: v } });
    await user.click(within(inspector()).getByRole("button", { name: "This square only" }));
    for (const v of ["x", "xy"]) fireEvent.change(within(inspector()).getByRole("textbox", { name: /^Notes/ }), { target: { value: v } });
    expect(bedIntercrops(stored())).toHaveLength(2);
    expect(bedIntercrops(stored())[1]).toMatchObject({ cells: ["1-1"], notes: "xy" });
    await user.click(undoButton()!);
    expect(bedIntercrops(stored())[1].notes).toBeUndefined();
    await user.click(undoButton()!);
    expect(bedIntercrops(stored())).toEqual([expect.objectContaining({ id: "bean", cells: all9, count: { plants: 36, cells: 9, plantId: "bean" } })]);
    // The whole intercrop is selected again on this square.
    expect(inspector()).toBeInTheDocument();
    expect(within(inspector()).getByRole("button", { name: "This square only" })).toBeInTheDocument();
    await user.click(undoButton()!);
    expect(bedIntercrops(stored())[0].count).toBeUndefined();
    expect(undoButton()).toBeNull();
    // The main layer is as it was (restoring the intercrop layer re-derives the bed, so equal, not the same array).
    expect(stored().plantings).toEqual(mainBefore);
  });

  it("classic bed: variety typed on a cell is one step; the same value again adds none", async () => {
    seed();
    renderPlanner();
    const user = userEvent.setup();
    await user.click(cell(1, 1));
    const variety = () => within(aside()).getByRole("textbox", { name: /^Variety/ });
    for (const v of ["G", "Go", "Gol"]) fireEvent.change(variety(), { target: { value: v } });
    expect(stored().plantings.find((p) => p.cells.includes("1-1"))!.variety).toBe("Gol");
    await user.click(undoButton()!);
    expect(stored().plantings).toEqual([expect.objectContaining({ id: "corn", cells: all9 })]);
    expect(stored().plantings[0].variety).toBeUndefined();
    expect(undoButton()).toBeNull();
    // An edit that changes nothing pushes nothing.
    fireEvent.change(variety(), { target: { value: "" } });
    expect(undoButton()).toBeNull();
  });
});
