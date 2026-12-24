import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { Bed, Garden } from "@/types/garden";

/**
 * Lifecycle UI (seasonal planning PR 4, design §4.4): the "Mark planted" flow
 * in the cell timeline (dialog, clearing occupants, focus), the end-of-season
 * dialog with its undo and the Seasons list, and the dashboard card
 * "Planned for this week".
 */

type ToastCall = { message: string; type: string; action?: { label: string; onClick: () => void } };
const toasts: ToastCall[] = [];
const confirms: string[] = [];
let confirmAnswer = true;
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string, opts?: { action?: ToastCall["action"] }) => toasts.push({ message, type, action: opts?.action }),
    confirm: (message: string) => { confirms.push(message); return Promise.resolve(confirmAnswer); },
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { GardenPlanner } = await import("@/components/planner/GardenPlanner");
const { PlannedThisWeek } = await import("@/components/dashboard/PlannedThisWeek");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

let gid = "";
let bid = "";
const garden = (): Garden => useStore.getState().gardens.find((g) => g.id === gid)!;
const bed = (): Bed => garden().beds.find((b) => b.id === bid)!;

function Location() {
  return <output data-testid="location">{useLocation().pathname + useLocation().search}</output>;
}

function renderAt(path: string, element: React.ReactNode) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<>{element}<Location /></>} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const cellButton = (x: number, y: number) => document.querySelector<HTMLButtonElement>(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`)!;
const timeline = () => screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 4, 13, 10)); // Wednesday 13 May 2026
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  toasts.length = 0;
  confirms.length = 0;
  confirmAnswer = true;
  useStore.setState({ gardens: [], seasonArchives: [], syncEpoch: 0, lastFrostDate: "2026-05-15", locationLat: null, customPlants: [], locale: "en" });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "Bed A", x: 0, y: 0, width: 4, height: 1, environmentType: "outdoor_bed" });
  bid = garden().beds[0].id;
});
afterEach(() => vi.useRealTimers());

describe("Mark planted in the cell timeline", () => {
  it("opens a labelled dialog (date defaults to today, not after it), promotes, and moves focus to the timeline heading", () => {
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-15" })!;
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    // Now view: the plan due within 14 days shows as a ghost; tapping it opens the timeline.
    fireEvent.click(cellButton(1, 0));
    fireEvent.click(within(timeline()).getByRole("button", { name: "Mark planted…" }));

    const dialog = screen.getByRole("dialog", { name: "Mark planted" });
    expect(dialog).toHaveAccessibleDescription("Lettuce · Bed A");
    const date = within(dialog).getByLabelText("Planted on") as HTMLInputElement;
    expect(date.value).toBe("2026-05-13");
    expect(date.max).toBe("2026-05-13");
    // A block of two: "only this cell" is offered.
    expect(within(dialog).getByRole("checkbox", { name: "Only this cell" })).not.toBeChecked();
    fireEvent.change(date, { target: { value: "2026-05-14" } });
    expect(within(dialog).getByText("The date cannot lie in the future")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Mark planted" })).toBeDisabled();
    fireEvent.change(date, { target: { value: "2026-05-12" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark planted" }));

    expect(bed().plantings.find((p) => p.id === id)).toMatchObject({ status: "growing", plantedDate: "2026-05-12" });
    expect(bed().cells.map((c) => c.plantId)).toEqual(["lettuce", "lettuce"]);
    expect(screen.queryByRole("dialog", { name: "Mark planted" })).toBeNull();
    expect(document.activeElement).toBe(within(timeline()).getByRole("heading", { name: "Timeline" }));
    const toast = toasts.find((t) => t.message === "Lettuce marked as planted")!;
    act(() => toast.action!.onClick());
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
  });

  it("names the crop still in the cells and clears it on the planting day; only this cell splits the plan", () => {
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    const id = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0", "1-0"], plannedDate: "2026-05-20" })!;
    renderAt(`/planner?bed=${bid}&at=2026-05`, <GardenPlanner />);
    fireEvent.click(cellButton(1, 0));
    fireEvent.click(within(timeline()).getByRole("button", { name: "Mark planted…" }));
    const dialog = screen.getByRole("dialog", { name: "Mark planted" });
    expect(within(dialog).getByRole("note")).toHaveTextContent("Still in these cells: Radish (1 cell).");
    // Only this cell (1-0) is free: the notice disappears, the button is the plain one.
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Only this cell" }));
    expect(within(dialog).queryByRole("note")).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Only this cell" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear and mark planted" }));
    // No second confirmation: the dialog already said so.
    expect(confirms).toEqual([]);
    expect(bed().plantings.find((p) => p.plantId === "radish")).toMatchObject({ status: "cleared", clearedDate: "2026-05-13" });
    expect(bed().plantings.find((p) => p.id === id)).toMatchObject({ status: "growing", cells: ["0-0", "1-0"] });
  });

  it("Clear… moves a growing crop into history with a date; a future planting day offers Turn into plan", () => {
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    s.setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" });
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    fireEvent.click(cellButton(0, 0));
    fireEvent.click(within(timeline()).getByRole("button", { name: "Clear…" }));
    const dialog = screen.getByRole("dialog", { name: "Clear" });
    expect((within(dialog).getByLabelText("Cleared on") as HTMLInputElement).min).toBe("2026-04-01");
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    expect(bed().plantings.find((p) => p.plantId === "radish")).toMatchObject({ status: "cleared", clearedDate: "2026-05-13" });
    expect(toasts.some((t) => t.message === "Radish cleared, kept in history" && t.action)).toBe(true);

    fireEvent.click(cellButton(2, 0));
    expect(within(timeline()).getByText(/Entered as planted on 1 Jun/)).toBeInTheDocument();
    fireEvent.click(within(timeline()).getByRole("button", { name: "Turn into plan" }));
    expect(bed().plantings.find((p) => p.plantId === "tomato")).toMatchObject({ status: "planned", plannedDate: "2026-06-01" });
    expect(bed().cells).toEqual([]);
  });

  it("Clear bed keeps the crops as history; Remove deletes", async () => {
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    s.setCell(gid, bid, { cellX: 3, cellY: 0, plantId: "kale", plantedDate: "2026-04-01" });
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    fireEvent.click(cellButton(3, 0));
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    expect(bed().plantings.some((p) => p.plantId === "kale")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: en.planner.clearBed }));
    await act(async () => {});
    expect(bed().cells).toEqual([]);
    expect(bed().plantings.find((p) => p.plantId === "radish")).toMatchObject({ status: "cleared", clearedDate: "2026-05-13" });
  });
});

describe("Clear bed with only future-dated crops", () => {
  it("clears nothing, offers no undo and says why", async () => {
    useStore.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" });
    const before = bed().plantings;
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    toasts.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: en.planner.clearBed }));
    await act(async () => {});
    expect(bed().plantings).toBe(before);
    expect(toasts).toEqual([{ message: en.planner.nothingCleared, type: "info", action: undefined }]);
  });
});

describe("End of season", () => {
  it("Turn into plan inside the dialog shows the change on the row with an inline Undo, no toast", () => {
    const s = useStore.getState();
    s.addBed(gid, { name: "Bed B", x: 0, y: 2, width: 2, height: 1, environmentType: "outdoor_bed" });
    const bidB = useStore.getState().gardens[0].beds[1].id;
    s.setCell(gid, bidB, { cellX: 0, cellY: 0, plantId: "garlic", plantedDate: "2026-11-01" });
    renderAt("/planner", <GardenPlanner />);
    fireEvent.click(screen.getByRole("button", { name: en.planner.gardenMenu }));
    fireEvent.click(screen.getByRole("menuitem", { name: "End season…" }));
    const dialog = screen.getByRole("dialog", { name: "End season 2026" });
    toasts.length = 0;
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn into plan: Garlic" }));
    const garlic = () => useStore.getState().gardens[0].beds[1].plantings.find((p) => p.plantId === "garlic")!;
    expect(garlic()).toMatchObject({ status: "planned", plannedDate: "2026-11-01" });
    expect(toasts).toEqual([]);
    expect(within(dialog).getByRole("status")).toHaveTextContent("Garlic is now a plan from");
    const undo = within(dialog).getByRole("button", { name: "Undo: Garlic" });
    expect(undo).toHaveFocus();
    fireEvent.click(undo);
    expect(garlic()).toMatchObject({ status: "growing", plantedDate: "2026-11-01" });
    expect(within(dialog).getByRole("button", { name: "Turn into plan: Garlic" })).toHaveFocus();
    expect(toasts).toEqual([]);
  });

  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 9, 15, 10));
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "strawberry", plantedDate: "2025-04-01" });
    s.setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "leek", plantedDate: "2026-07-15" });
    s.setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "radish", plantedDate: "2026-08-01" });
    s.setCell(gid, bid, { cellX: 3, cellY: 0, plantId: "radish", plantedDate: "2026-08-01" });
  });

  it("replaces Archive season: the dialog summarises, keeps perennials, ends the season with a garden undo; the season is viewable", () => {
    // A stale stored season: title and toast name today's season, the garden moves on to the next one.
    useStore.setState({ gardens: useStore.getState().gardens.map((g) => ({ ...g, season: "2024" })) });
    const season = "2026";
    renderAt("/planner", <GardenPlanner />);
    fireEvent.click(screen.getByRole("button", { name: en.planner.gardenMenu }));
    expect(screen.queryByRole("menuitem", { name: /Archive season/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "End season…" }));

    const dialog = screen.getByRole("dialog", { name: `End season ${season}` });
    const summary = dialog.querySelector("[data-end-season-summary]")!;
    expect(summary).toHaveAttribute("aria-live", "polite");
    expect(summary).toHaveTextContent("1 crop is cleared · 2 stay");
    const strawberry = within(dialog).getByRole("checkbox", { name: "Clear Strawberry" });
    expect(strawberry).toBeDisabled();
    expect(strawberry).toHaveAccessibleDescription(/perennial, stays in the bed/);
    const leek = within(dialog).getByRole("checkbox", { name: "Clear Leek" });
    expect(leek).not.toBeChecked();
    expect(leek).toHaveAccessibleDescription(/harvest open until/);
    expect(within(dialog).getByRole("checkbox", { name: "Clear Radish" })).toBeChecked();
    fireEvent.click(leek);
    expect(summary).toHaveTextContent("2 crops are cleared · 1 stays");
    fireEvent.click(within(dialog).getByRole("button", { name: "End season" }));

    expect(screen.queryByRole("dialog", { name: `End season ${season}` })).toBeNull();
    expect(garden().season).toBe("2027");
    const statuses = Object.fromEntries(bed().plantings.map((p) => [p.plantId, p.status]));
    expect(statuses).toEqual({ strawberry: "growing", leek: "cleared", radish: "cleared" });
    const toast = toasts.find((t) => t.message.startsWith(`Season ${season} ended: 2 crops`))!;
    expect(toast.action).toBeDefined();

    // The season is listed and viewable read-only, with a link into the planner's month.
    const seasons = screen.getByRole("heading", { name: "Seasons" }).closest("section")!;
    fireEvent.click(within(seasons).getByRole("button", { name: `Open season ${season}` }));
    const view = screen.getByRole("dialog", { name: `Season ${season}` });
    expect(within(view).getByRole("list", { name: "Crops in Bed A" })).toHaveTextContent(/Radish.*2 cells.*Leek.*1 cell/);
    fireEvent.click(within(view).getByRole("button", { name: /^Open in planner: Bed A, / }));
    expect(screen.getByTestId("location").textContent).toBe(`/planner?bed=${bid}&at=2026-10`);

    act(() => toast.action!.onClick());
    expect(garden().season).toBe("2024");
    expect(bed().plantings.every((p) => p.status === "growing")).toBe(true);
  });
});

describe("Delete bed", () => {
  it("names the seasons of history the bed takes along", async () => {
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2025-04-01" });
    s.setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "kale", plantedDate: "2026-04-01" });
    for (const p of useStore.getState().gardens[0].beds[0].plantings) s.clearPlanting(gid, bid, p.id);
    s.addPlanting(gid, bid, { plantId: "pea", cells: ["2-0"], plannedDate: "2026-05-20" });
    s.skipPlanting(gid, bid, bed().plantings.find((p) => p.plantId === "pea")!.id);
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    confirmAnswer = false;
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete bed" }));
    await act(async () => {});
    // Two seasons (2025, 2026); the skipped plan is no history.
    expect(confirms).toEqual(["Delete “Bed A” with all its plants? Its history from 2 seasons is deleted too."]);
  });

  it("without history it asks as before", async () => {
    renderAt(`/planner?bed=${bid}`, <GardenPlanner />);
    confirmAnswer = false;
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete bed" }));
    await act(async () => {});
    expect(confirms).toEqual(["Delete “Bed A” with all its plants?"]);
  });
});

describe("Dashboard: Planned for this week", () => {
  it("lists plans due by Sunday (overdue included), opens the planner at bed and month, marks planted with undo", async () => {
    const s = useStore.getState();
    const due = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-16" })!;
    s.addPlanting(gid, bid, { plantId: "pea", cells: ["3-0"], plannedDate: "2026-04-28" });
    s.addPlanting(gid, bid, { plantId: "bean", cells: ["0-0"], plannedDate: "2026-05-25" });
    renderAt("/", <PlannedThisWeek />);

    const card = screen.getByRole("region", { name: "Planned for this week" });
    const rows = within(card).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Pea");
    expect(within(rows[0]).getByText("Overdue")).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent(/Lettuce.*Bed A.*2 cells.*16 May/);
    expect(within(rows[1]).getByRole("button", { name: "Postpone 1 week: Lettuce" })).toBeInTheDocument();
    expect(within(rows[1]).getByRole("button", { name: "Skip: Lettuce" })).toBeInTheDocument();

    // The overdue April plan opens at this month (past months are read-only).
    fireEvent.click(within(rows[0]).getByRole("button", { name: "Open in planner: Pea · Bed A" }));
    expect(screen.getByTestId("location").textContent).toBe(`/planner?bed=${bid}&at=2026-05`);

    await act(async () => { fireEvent.click(within(rows[1]).getByRole("button", { name: "Mark planted: Lettuce" })); });
    expect(confirms).toEqual([]);
    expect(bed().plantings.find((p) => p.id === due)).toMatchObject({ status: "growing", plantedDate: "2026-05-13" });
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);
    expect(document.activeElement).toBe(within(card).getByRole("heading", { name: "Planned for this week" }));
    const toast = toasts.find((t) => t.message === "Lettuce marked as planted")!;
    act(() => toast.action!.onClick());
    expect(bed().plantings.find((p) => p.id === due)!.status).toBe("planned");
  });

  it("asks before clearing a crop that still grows on the cells; declining changes nothing", async () => {
    const s = useStore.getState();
    s.setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    const id = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-14" })!;
    renderAt("/", <PlannedThisWeek />);
    confirmAnswer = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Mark planted: Lettuce" })); });
    expect(confirms).toEqual(["Clear Radish (1 cell) and plant Lettuce?"]);
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
    confirmAnswer = true;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Mark planted: Lettuce" })); });
    expect(bed().plantings.find((p) => p.plantId === "radish")!.status).toBe("cleared");
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("growing");
  });

  it("postpones and skips with undo", () => {
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-14" })!;
    renderAt("/", <PlannedThisWeek />);
    fireEvent.click(screen.getByRole("button", { name: "Postpone 1 week: Lettuce" }));
    expect(bed().plantings.find((p) => p.id === id)!.plannedDate).toBe("2026-05-21");
    expect(screen.getByRole("heading", { name: "Nothing planned for this week" })).toBeInTheDocument();
    act(() => toasts.at(-1)!.action!.onClick());
    fireEvent.click(screen.getByRole("button", { name: "Skip: Lettuce" }));
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("cleared");
  });

  it("shows an empty state with a way into the planner", () => {
    renderAt("/", <PlannedThisWeek />);
    expect(screen.getByRole("heading", { name: "Nothing planned for this week" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.dashboard.openPlanner }));
    expect(screen.getByTestId("location").textContent).toBe("/planner");
  });
});
