import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, cleanup as cleanupGuilds, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { differenceInCalendarDays } from "date-fns";
import { useStore } from "@/store";
import { applySnapshot } from "@/hooks/useBackendSync";
import { bedAt, occupancy, suggestPlannedDate, type OccupancyCtx } from "@/lib/occupancy";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed } from "@/types/garden";
import type { ReactNode } from "react";

/**
 * The planner's time navigation and plans (seasonal planning PR 3): time bar
 * labels and the ?at= param, the plan-mode banner, planned-cell labels, the
 * inspector timeline, and undo after a sync adopt (guardUndo).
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

const { GardenPlanner } = await import("@/components/planner/GardenPlanner");
const { PlanningTimeBar } = await import("@/components/planner/PlanningTimeBar");
const { usePlanActions } = await import("@/components/planner/usePlanActions");
const { GuildPicker } = await import("@/components/planner/GuildPicker");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

let gid = "";
let bid = "";
const bed = (): Bed => useStore.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;

function Location() {
  const location = useLocation();
  return <output data-testid="search">{location.search}</output>;
}

function renderPlanner(search: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={[`/planner${search}`]}>
        <Routes>
          <Route path="/planner" element={<><GardenPlanner /><Location /></>} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const cellButton = (x: number, y: number) => document.querySelector<HTMLButtonElement>(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`)!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 3, 1, 10));
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  // The Modal renders through <dialog>, which jsdom knows but does not implement.
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  toasts.length = 0;
  useStore.setState({ gardens: [], seasonArchives: [], syncEpoch: 0, lastFrostDate: "2026-05-15", locationLat: null, customPlants: [], locale: "en" });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "Bed A", x: 0, y: 0, width: 4, height: 1, environmentType: "outdoor_bed" });
  bid = useStore.getState().gardens[0].beds[0].id;
  // Radish grows in 0-0 since 1 Apr; lettuce is planned there from 20 Apr, before the radish ends.
  s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
  s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0"], plannedDate: "2026-04-20" });
});
afterEach(() => vi.useRealTimers());

describe("PlanningTimeBar", () => {
  it("is a labelled group with labelled controls, and the stepper only in a month", () => {
    const props = { today: new Date(2026, 3, 1), locationLat: null, seasons: [2027, 2026], onSeason: vi.fn(), onNow: vi.fn(), onStep: vi.fn() };
    const { rerender } = render(<I18nextProvider i18n={i18n}><PlanningTimeBar month={null} {...props} /></I18nextProvider>);
    const group = screen.getByRole("group", { name: "Time view" });
    expect(within(group).getByRole("radiogroup", { name: "Show" })).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: "Now" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("combobox", { name: "Season" })).toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: "Previous month" })).toBeNull();
    expect(group.querySelector("[aria-live=polite]")).toHaveTextContent("Showing what grows now");

    fireEvent.click(within(group).getByRole("radio", { name: "Next season" }));
    expect(props.onSeason).toHaveBeenCalledWith(2027);

    rerender(<I18nextProvider i18n={i18n}><PlanningTimeBar month={new Date(2027, 4, 1)} {...props} /></I18nextProvider>);
    expect(within(group).getByRole("radio", { name: "Next season" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(group).getByRole("button", { name: "Previous month" }));
    fireEvent.click(within(group).getByRole("button", { name: "Next month" }));
    expect(props.onStep.mock.calls).toEqual([[-1], [1]]);
    expect(group.querySelector("[aria-live=polite]")).toHaveTextContent("Showing May 2027, planned view");
  });
});

describe("GardenPlanner time navigation", () => {
  it("keeps the month in ?at= next to ?bed=, shows the banner only in a month, and Now is unchanged", () => {
    renderPlanner(`?bed=${bid}`);
    expect(document.querySelector("[data-plan-banner]")).toBeNull();
    // Now: today's crop only; the plan is 19 days away, beyond the 14-day ghost horizon.
    expect(cellButton(0, 0)).toHaveAttribute("aria-label", expect.stringMatching(/^Radish/));
    expect(cellButton(0, 0)).not.toHaveAttribute("data-status");

    fireEvent.click(screen.getByRole("radio", { name: "Next season" }));
    expect(screen.getByTestId("search").textContent).toMatch(new RegExp(`bed=${bid}`));
    expect(screen.getByTestId("search").textContent).toMatch(/at=2027-05/);
    const banner = document.querySelector<HTMLElement>("[data-plan-banner]")!;
    expect(banner).toBeVisible();
    expect(plain(banner.textContent)).toContain("Planning May 2027: changes here do not affect what is growing now");

    fireEvent.click(within(banner).getByRole("button", { name: "Back to now" }));
    expect(screen.getByTestId("search").textContent).not.toMatch(/at=/);
    expect(document.querySelector("[data-plan-banner]")).toBeNull();
  });

  it("a planned cell says what, from when and what it overlaps, with a formatted date and a plural count", () => {
    const ctx = { lastFrostDate: "2026-05-15", today: new Date(2026, 3, 1), plantMap: new Map((plantsData as Plant[]).map((p) => [p.id, p])), locationLat: null, gardenCreatedAt: new Date().toISOString() };
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    const days = differenceInCalendarDays(occupancy(radish, bed(), ctx).end!, new Date(2026, 3, 20));
    expect(days).toBeGreaterThan(1);

    // In May the lettuce holds the cell for most of the month.
    renderPlanner(`?bed=${bid}&at=2026-05`);
    const cell = cellButton(0, 0);
    expect(cell).toHaveAttribute("data-status", "planned");
    expect(plain(cell.getAttribute("aria-label"))).toBe(`Lettuce, planned from 20 Apr, overlaps Radish by ${days} days, also Radish this month, Row 1, cell 1`);
  });

  it("the Now view shows a plan due within 14 days as a ghost on an empty cell", () => {
    useStore.getState().addPlanting(gid, bid, { plantId: "spinach", cells: ["2-0"], plannedDate: "2026-04-10" });
    renderPlanner(`?bed=${bid}`);
    const cell = cellButton(2, 0);
    expect(cell).toHaveAttribute("data-status", "ghost");
    expect(cell).not.toHaveAttribute("data-planted");
    expect(plain(cell.getAttribute("aria-label"))).toBe("Empty cell, Row 1, cell 3, Spinach, planned from 10 Apr");
  });

  it("the inspector timeline postpones, skips and deletes a plan", () => {
    renderPlanner(`?bed=${bid}&at=2026-05`);
    fireEvent.click(cellButton(0, 0));
    const timeline = screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!;
    const rows = within(timeline).getAllByRole("listitem").filter((li) => li.hasAttribute("data-planting-status"));
    expect(rows.map((r) => r.getAttribute("data-planting-status"))).toEqual(["growing", "planned"]);
    expect(plain(rows[1].textContent)).toContain("Overlaps Radish by");

    const plan = () => bed().plantings.find((p) => p.plantId === "lettuce")!;
    fireEvent.click(within(timeline).getByRole("button", { name: "Postpone 1 week" }));
    expect(plan().plannedDate).toBe("2026-04-27");
    expect(plain(toasts.at(-1)!.message)).toBe("Lettuce postponed to 27 Apr");

    // Undo from the toast restores the plantings snapshot.
    act(() => toasts.at(-1)!.action!.onClick());
    expect(plan().plannedDate).toBe("2026-04-20");

    fireEvent.click(within(screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!).getByRole("button", { name: "Skip" }));
    expect(plan()).toMatchObject({ status: "cleared", clearedDate: "2026-04-01" });
    act(() => toasts.at(-1)!.action!.onClick());
    expect(plan().status).toBe("planned");

    fireEvent.click(within(screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!).getByRole("button", { name: "Delete plan" }));
    expect(bed().plantings.some((p) => p.plantId === "lettuce")).toBe(false);
    expect(plain(toasts.at(-1)!.message)).toBe("Plan for Lettuce deleted");
  });

  it("Plan next crop creates a plan after the last planting, with successionOf", () => {
    renderPlanner(`?bed=${bid}&at=2026-05`);
    fireEvent.click(cellButton(0, 0));
    const timeline = screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!;
    fireEvent.click(within(timeline).getByRole("button", { name: "Plan next crop" }));
    const list = within(timeline).getByRole("list", { name: "Plants for the next crop" });
    fireEvent.click(within(list).getByRole("button", { name: /^Spinach/ }));
    const lettuce = bed().plantings.find((p) => p.plantId === "lettuce")!;
    const spinach = bed().plantings.find((p) => p.plantId === "spinach")!;
    expect(spinach).toMatchObject({ status: "planned", cells: ["0-0"], successionOf: lettuce.id });
    expect(spinach.plannedDate! >= lettuce.plannedDate!).toBe(true);
  });
});

describe("undo after a sync adopt (guardUndo)", () => {
  const remoteRename = () => {
    // The server's snapshot: the same garden, renamed bed (a change from another device).
    const gardens = structuredClone(useStore.getState().gardens);
    gardens[0].beds[0].name = "Renamed remotely";
    act(() => applySnapshot({ gardens }, "adopt"));
  };

  it("a useUndo entry (placing a crop) recorded before the adopt does nothing and says so", () => {
    renderPlanner(`?bed=${bid}`);
    fireEvent.change(screen.getAllByPlaceholderText("Search plants…")[0], { target: { value: "spinach" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Spinach/ })[0]);
    fireEvent.click(cellButton(1, 0));
    expect(bed().cells.some((c) => c.plantId === "spinach")).toBe(true);

    remoteRename();
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(bed().name).toBe("Renamed remotely");
    expect(bed().cells.some((c) => c.plantId === "spinach")).toBe(true);
    expect(toasts.at(-1)!.message).toBe("Undo is no longer available: the garden was updated from sync");
  });

  it("the same useUndo entry works without a sync in between", () => {
    renderPlanner(`?bed=${bid}`);
    fireEvent.change(screen.getAllByPlaceholderText("Search plants…")[0], { target: { value: "spinach" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Spinach/ })[0]);
    fireEvent.click(cellButton(1, 0));
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(bed().cells.some((c) => c.plantId === "spinach")).toBe(false);
  });

  async function clearBed() {
    fireEvent.click(screen.getByRole("button", { name: `Actions for ${bed().name}` }));
    fireEvent.click(screen.getByRole("menuitem", { name: en.planner.clearBed }));
    await act(async () => {});
    return toasts.find((t) => t.message === en.planner.bedCleared)!;
  }

  it("the Clear bed toast undo recorded before the adopt does nothing; without a sync it restores", async () => {
    renderPlanner(`?bed=${bid}`);
    let toast = await clearBed();
    expect(bed().cells).toHaveLength(0);
    // The plan survives clearing today's crops.
    expect(bed().plantings.some((p) => p.status === "planned")).toBe(true);
    remoteRename();
    act(() => toast.action!.onClick());
    expect(bed().cells).toHaveLength(0);
    expect(toasts.at(-1)!.message).toBe("Undo is no longer available: the garden was updated from sync");

    // A fresh clear-and-undo without a sync works.
    act(() => useStore.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" }));
    toasts.length = 0;
    toast = await clearBed();
    act(() => toast.action!.onClick());
    expect(bed().cells.map((c) => c.plantId)).toEqual(["radish"]);
  });

  it("the auto-fill toast undo recorded before the adopt does nothing", async () => {
    renderPlanner(`?bed=${bid}`);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: en.planner.autoFill }));
    const dialog = await screen.findByRole("dialog");
    const apply = within(dialog).getByRole("button", { name: en.planner.autoFillApply });
    fireEvent.click(apply);
    const toast = toasts.find((t) => t.action && t.message !== en.planner.bedCleared)!;
    const filled = bed().cells.length;
    expect(filled).toBeGreaterThan(1);
    remoteRename();
    act(() => toast.action!.onClick());
    expect(bed().cells).toHaveLength(filled);
    expect(toasts.at(-1)!.message).toBe("Undo is no longer available: the garden was updated from sync");
  });

  it("the delete-bed undo still re-inserts the bed after a sync that did not bring it back", async () => {
    renderPlanner(`?bed=${bid}`);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete bed" }));
    await act(async () => {});
    const toast = toasts.find((t) => t.action)!;
    expect(useStore.getState().gardens[0].beds).toHaveLength(0);
    act(() => applySnapshot({ gardens: structuredClone(useStore.getState().gardens) }, "adopt"));
    act(() => toast.action!.onClick());
    expect(useStore.getState().gardens[0].beds.map((b) => b.id)).toEqual([bid]);
    expect(bed().plantings.some((p) => p.plantId === "lettuce")).toBe(true);
  });
});

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const occCtx = (): OccupancyCtx => ({ lastFrostDate: "2026-05-15", today: new Date(), plantMap, locationLat: null, gardenCreatedAt: useStore.getState().gardens[0].createdAt });
const timeline = () => screen.getAllByRole("heading", { name: "Timeline" })[0].closest("section")!;
const palette = () => screen.getAllByRole("list", { name: en.palette.listLabel })[0];
const pick = (name: string) => fireEvent.click(within(palette()).getAllByRole("button", { name: new RegExp(`^${name}`) })[0]);

describe("review round 1", () => {
  it("path-mode undo restores only that bed's paths and plantings (another bed added since stays)", () => {
    renderPlanner(`?bed=${bid}`);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: en.planner.pathMode }));
    const before = structuredClone(bed().plantings);
    fireEvent.click(cellButton(0, 0));
    expect(bed().paths).toEqual(["0-0"]);
    expect(bed().plantings.some((p) => p.cells.includes("0-0") && p.status !== "cleared")).toBe(false);

    act(() => { useStore.getState().addBed(gid, { name: "Bed B", x: 0, y: 2, width: 2, height: 2, environmentType: "outdoor_bed" }); });
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(bed().paths ?? []).toEqual([]);
    expect(bed().plantings).toEqual(before);
    expect(useStore.getState().gardens[0].beds.map((b) => b.name)).toEqual(["Bed A", "Bed B"]);
  });

  it("a past month is read only: no plan actions, no Plan next, no path mode", () => {
    useStore.getState().addPlanting(gid, bid, { plantId: "spinach", cells: ["2-0"], plannedDate: "2026-03-10" });
    renderPlanner(`?bed=${bid}&at=2026-03`);
    fireEvent.click(cellButton(2, 0));
    const section = timeline();
    expect(within(section).getAllByRole("listitem").length).toBeGreaterThan(0);
    for (const name of ["Postpone 1 week", "Skip", "Delete plan", "Plan next crop"]) {
      expect(within(section).queryByRole("button", { name })).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bed A" }));
    expect(screen.queryByRole("menuitem", { name: en.planner.pathMode })).toBeNull();
  });

  it("taps extend a plan block only on neighbouring cells, and a new plant or month starts a new block", () => {
    // June: the radish and the lettuce are gone from 1-0..3-0 (only 0-0 was ever used).
    renderPlanner(`?bed=${bid}&at=2026-06`);
    const spinach = () => bed().plantings.filter((p) => p.plantId === "spinach");
    pick("Spinach");
    fireEvent.click(cellButton(1, 0));
    fireEvent.click(cellButton(3, 0));
    expect(spinach().map((p) => p.cells)).toEqual([["1-0"], ["3-0"]]);
    fireEvent.click(cellButton(2, 0));
    expect(spinach().map((p) => p.cells)).toEqual([["1-0"], ["3-0", "2-0"]]);

    // Another palette choice in between: a new block even next door.
    // (Spinach is still the palette choice.)
    act(() => useStore.getState().setBedPlantings(gid, bid, bed().plantings.filter((p) => p.plantId !== "spinach")));
    fireEvent.click(cellButton(1, 0));
    pick("Radish");
    pick("Spinach");
    fireEvent.click(cellButton(2, 0));
    expect(spinach()).toHaveLength(2);

    // Another month in between: a new block too.
    act(() => useStore.getState().setBedPlantings(gid, bid, bed().plantings.filter((p) => p.plantId !== "spinach")));
    fireEvent.click(cellButton(1, 0));
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByTestId("search").textContent).toContain("at=2026-06");
    fireEvent.click(cellButton(2, 0));
    expect(spinach()).toHaveLength(2);
  });

  it("the timeline resets per cell: an open Plan-next picker does not carry over", () => {
    useStore.getState().addPlanting(gid, bid, { plantId: "spinach", cells: ["2-0"], plannedDate: "2026-05-05" });
    renderPlanner(`?bed=${bid}&at=2026-05`);
    fireEvent.click(cellButton(0, 0));
    fireEvent.click(within(timeline()).getByRole("button", { name: "Plan next crop" }));
    expect(within(timeline()).getByRole("list", { name: "Plants for the next crop" })).toBeInTheDocument();
    fireEvent.click(cellButton(2, 0));
    expect(within(timeline()).queryByRole("list", { name: "Plants for the next crop" })).toBeNull();
    expect(within(timeline()).getByRole("button", { name: "Plan next crop" })).toBeInTheDocument();
  });

  it("focus moves to the timeline heading after an action and after a pick", () => {
    renderPlanner(`?bed=${bid}&at=2026-05`);
    fireEvent.click(cellButton(0, 0));
    fireEvent.click(within(timeline()).getByRole("button", { name: "Postpone 1 week" }));
    expect(document.activeElement).toBe(within(timeline()).getByRole("heading", { name: "Timeline" }));

    fireEvent.click(within(timeline()).getByRole("button", { name: "Plan next crop" }));
    fireEvent.click(within(within(timeline()).getByRole("list", { name: "Plants for the next crop" })).getByRole("button", { name: /^Spinach/ }));
    expect(document.activeElement).toBe(within(timeline()).getByRole("heading", { name: "Timeline" }));

    fireEvent.click(within(timeline()).getAllByRole("button", { name: "Delete plan" })[0]);
    expect(document.activeElement).toBe(within(timeline()).getByRole("heading", { name: "Timeline" }));
  });

  it("the month-view mode bar says Planning, not Placing", () => {
    renderPlanner(`?bed=${bid}&at=2026-06`);
    pick("Spinach");
    expect(screen.getAllByText("Planning Spinach").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Placing/)).toBeNull();
  });

  it("a guild in a month view plans on that month's free cells only, one block per crop, with a guarded undo", () => {
    const s = useStore.getState();
    s.addBed(gid, { name: "Square", x: 6, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" });
    const sq = useStore.getState().gardens[0].beds.find((b) => b.name === "Square")!.id;
    s.togglePath(gid, sq, 1, 0);
    // Radish now in 0-0: gone by September, so that cell is free in the month view.
    s.setCell(gid, sq, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    const square = () => useStore.getState().gardens[0].beds.find((b) => b.id === sq)!;
    renderPlanner(`?bed=${sq}&at=2026-09`);
    fireEvent.click(screen.getByRole("button", { name: /^Three Sisters/ }));
    const plans = square().plantings.filter((p) => p.status === "planned");
    expect(plans.map((p) => [p.plantId, [...p.cells].sort()]).sort()).toEqual([
      ["bean", ["0-0", "0-2", "2-0", "2-2"]],
      ["corn", ["1-1"]],
      ["pumpkin", ["0-1", "1-2", "2-1"]],
    ]);
    for (const p of plans) expect(p.plannedDate! >= "2026-04-01").toBe(true);
    // The radish still grows in 0-0: the plan follows it.
    expect(square().cells.map((c) => c.plantId)).toEqual(["radish"]);
    const toast = toasts.at(-1)!;
    expect(toast.message).toBe("8 cells planned");

    const gardens = structuredClone(useStore.getState().gardens);
    gardens[0].beds[0].name = "Renamed remotely";
    act(() => applySnapshot({ gardens }, "adopt"));
    act(() => toast.action!.onClick());
    expect(square().plantings.filter((p) => p.status === "planned")).toHaveLength(3);
    expect(toasts.at(-1)!.message).toBe("Undo is no longer available: the garden was updated from sync");
  });
});

describe("usePlanActions", () => {
  function setup(viewMonth: Date | null) {
    const setFeedback = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
    const ctx = occCtx();
    const openBed = bed();
    const view = viewMonth ? bedAt(openBed, viewMonth, new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0), ctx) : null;
    const { result } = renderHook(() => usePlanActions({
      gardenId: gid, openBed, viewMonth, view, ctx, gridCellSizeCm: 30, placingPlantId: "spinach",
      pushUndo: () => {}, guardUndo: (fn) => fn, setFeedback, resolveParams: (p) => p ?? {},
    }), { wrapper });
    return { actions: result.current, setFeedback };
  }

  it("planAt in the current month never plans before today", () => {
    vi.setSystemTime(new Date(2026, 3, 15, 10));
    const raw = suggestPlannedDate(bed(), "spinach", ["2-0"], new Date(2026, 3, 1), occCtx());
    expect(raw < "2026-04-15").toBe(true);
    const { actions } = setup(new Date(2026, 3, 1));
    let ok = false;
    act(() => { ok = actions.planAt("spinach", 2, 0); });
    expect(ok).toBe(true);
    expect(bed().plantings.find((p) => p.plantId === "spinach")!.plannedDate).toBe("2026-04-15");
  });

  it("planAt in a past month refuses with feedback and changes nothing", () => {
    const before = structuredClone(bed().plantings);
    const { actions, setFeedback } = setup(new Date(2026, 2, 1));
    let ok = true;
    act(() => { ok = actions.planAt("spinach", 2, 0); });
    expect(ok).toBe(false);
    expect(setFeedback).toHaveBeenCalledWith(en.planner.plan.pastReadOnly);
    expect(bed().plantings).toEqual(before);
  });

  it("a Now-view drop on a planted cell offers Plan after the crop, from its expected end, with successionOf", () => {
    const { actions } = setup(null);
    act(() => actions.offerPlanAfter(bed(), "spinach", 0, 0));
    const offer = toasts.at(-1)!;
    expect(offer.action!.label).toBe("Plan after Radish");
    act(() => offer.action!.onClick());
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    const end = occupancy(radish, bed(), occCtx()).end!;
    const iso = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`;
    expect(bed().plantings.find((p) => p.plantId === "spinach")).toMatchObject({ status: "planned", cells: ["0-0"], plannedDate: iso, successionOf: radish.id });
  });
});

describe("review round 2", () => {
  it("closing the inspector drops a pending focus request and returns focus to the inspected cell", () => {
    useStore.getState().addPlanting(gid, bid, { plantId: "spinach", cells: ["2-0"], plannedDate: "2026-05-05" });
    renderPlanner(`?bed=${bid}&at=2026-05`);
    fireEvent.click(cellButton(2, 0));
    // Deleting the only plan of 2-0 empties the cell: the inspector closes with its request pending.
    fireEvent.click(within(timeline()).getByRole("button", { name: "Delete plan" }));
    expect(screen.queryAllByRole("heading", { name: "Timeline" })).toHaveLength(0);
    expect(document.activeElement).toBe(cellButton(2, 0));

    // The next timeline opened does not take focus from the cell that opened it.
    cellButton(0, 0).focus();
    fireEvent.click(cellButton(0, 0));
    expect(document.activeElement).toBe(cellButton(0, 0));

    // Esc closes the inspector; focus inside it returns to the cell.
    within(timeline()).getByRole("heading", { name: "Timeline" }).focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryAllByRole("heading", { name: "Timeline" })).toHaveLength(0);
    expect(document.activeElement).toBe(cellButton(0, 0));
  });

  function guildBed() {
    const s = useStore.getState();
    s.addBed(gid, { name: "Square", x: 6, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" });
    const sq = useStore.getState().gardens[0].beds.find((b) => b.name === "Square")!.id;
    return { sq, square: () => useStore.getState().gardens[0].beds.find((b) => b.id === sq)! };
  }
  const renderGuilds = (sq: string, planMonth?: Date, view?: Bed) => render(
    <I18nextProvider i18n={i18n}>
      <GuildPicker gardenId={gid} bedId={sq} bedWidth={3} bedHeight={3} planMonth={planMonth ?? null} view={view} />
    </I18nextProvider>,
  );

  it("the Now view never overwrites a growing crop", () => {
    const { sq, square } = guildBed();
    useStore.getState().setCell(gid, sq, { cellX: 1, cellY: 1, plantId: "radish", plantedDate: "2026-04-01" });
    renderGuilds(sq);
    fireEvent.click(screen.getByRole("button", { name: /^Three Sisters/ }));
    const cells = square().cells;
    expect(cells.find((c) => c.cellX === 1 && c.cellY === 1)!.plantId).toBe("radish");
    expect(cells.some((c) => c.plantId === "corn")).toBe(false);
    expect(cells).toHaveLength(9);
    expect(toasts.at(-1)!.message).toBe("Placed 8 plants");
  });

  it("no free cells: a short hint without undo, in the Now view and in a month", () => {
    const { sq, square } = guildBed();
    const s = useStore.getState();
    for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) s.togglePath(gid, sq, x, y);
    renderGuilds(sq);
    fireEvent.click(screen.getByRole("button", { name: /^Three Sisters/ }));
    expect(toasts.at(-1)).toEqual({ message: en.guilds.noFreeCells, type: "info", action: undefined });
    cleanupGuilds();
    renderGuilds(sq, new Date(2026, 8, 1), square());
    fireEvent.click(screen.getByRole("button", { name: /^Three Sisters/ }));
    expect(toasts.at(-1)).toEqual({ message: en.guilds.noFreeCells, type: "info", action: undefined });
    expect(square().plantings).toHaveLength(0);
  });
});
