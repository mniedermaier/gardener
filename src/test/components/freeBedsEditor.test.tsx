import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import plantsData from "@/data/plants.json";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useStore } from "@/store";
import { withPlantings } from "@/lib/plantings";
import { rectKeys } from "@/lib/freeBeds";
import { defaultFreePlants, plantsInPlanting } from "@/lib/plantCounts";

/**
 * The free-bed editor in the UI, stage 3b (docs/design/plant-counts-and-free-beds.md
 * §7.3, §7.4, §12): handles on the selected planting only, with 44 px hit
 * areas; the keyboard (roving tab stop, arrows move, Shift + arrows resize, R,
 * Delete, Escape) and the polite live region; the inspector's position, size
 * and plant fields; "Split into rectangles"; the neighbours per planting.
 */

type ToastCall = { message: string; type: string; undo?: () => void };
const toasts: ToastCall[] = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string, opts?: { action?: { onClick: () => void } }) => toasts.push({ message, type, undo: opts?.action?.onClick }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { GardenPlanner } = await import("@/components/planner/GardenPlanner");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const T = "2026-04-01T10:00:00.000Z";
const rect = (x: number, y: number, w: number, h: number) => rectKeys({ x, y, w, h });
const growing = (id: string, plantId: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId, cells, status: "growing", plantedDate: "2026-04-01", plannedDate: "2026-04-01", updatedAt: T, ...over,
});
/** 3 × 1.2 m at 10 cm: garlic (20 × 30 cm) in the corner, carrots further right. */
const bed = (plantings: Planting[] = [growing("ga", "garlic", rect(0, 0, 2, 3)), growing("ca", "carrot", rect(10, 0, 1, 3))]): Bed =>
  withPlantings({ id: "b1", name: "Free bed", x: 0, y: 0, width: 30, height: 12, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "free", cellSizeCm: 10 }, plantings);
function seed(b: Bed = bed()) {
  useStore.setState({
    gardens: [{ id: "g1", name: "G", season: "2026", beds: [b], createdAt: T, updatedAt: T }],
    activeGardenId: "g1", gridCellSizeCm: 30, unitSystem: "metric", customPlants: [], seasonArchives: [], lastFrostDate: "2026-05-15", locationLat: null, locale: "en",
  });
}
const stored = () => useStore.getState().gardens[0].beds[0];
const keysOf = (id: string) => stored().plantings.find((p) => p.id === id)?.cells;
const planting = (id: string) => document.querySelector<SVGGElement>(`[data-planting="${id}"]`)!;
const live = () => plain(document.querySelector("[data-free-live]")?.textContent);
const renderPlanner = () => render(wrap(
  <MemoryRouter initialEntries={["/planner?bed=b1"]}>
    <Routes><Route path="/planner" element={<GardenPlanner />} /></Routes>
  </MemoryRouter>,
));
/** The desktop inspector (the side pane; the sheet renders the same). */
const inspector = () => screen.getAllByRole("region", { name: /^Planting: / })[0];
const select = (id: string) => {
  fireEvent.click(planting(id));
  act(() => planting(id).focus());
};

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); });
});
beforeEach(() => {
  toasts.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 4, 20, 10));
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  // The canvas measures its width: 600 px for the 300 cm bed, 2 px per cm.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => 600);
  // jsdom knows no active pointers for synthetic events: capture is a no-op here.
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("selection and handles (§7.3)", () => {
  it("the selected planting alone shows four resize handles with a 44 px hit area", () => {
    seed();
    renderPlanner();
    expect(document.querySelectorAll("[data-handle]")).toHaveLength(0);
    select("ga");
    expect(planting("ga")).toHaveAttribute("aria-pressed", "true");
    const handles = planting("ga").querySelectorAll("[data-handle]");
    expect([...handles].map((h) => h.getAttribute("data-handle"))).toEqual(["left", "right", "top", "bottom"]);
    // 44 px at 2 px per cm: 22 cm in the SVG's units, though the garlic is only 20 cm wide.
    for (const h of handles) expect(Number(h.querySelector("rect")!.getAttribute("width"))).toBeCloseTo(22, 5);
    expect(planting("ca").querySelectorAll("[data-handle]")).toHaveLength(0);
  });

  it("one tab stop: the selected planting, else the first; the canvas names the keys", () => {
    seed();
    renderPlanner();
    expect(planting("ga")).toHaveAttribute("tabindex", "0");
    expect(planting("ca")).toHaveAttribute("tabindex", "-1");
    fireEvent.click(planting("ca"));
    expect(planting("ca")).toHaveAttribute("tabindex", "0");
    expect(planting("ga")).toHaveAttribute("tabindex", "-1");
    const canvas = screen.getByRole("group", { name: /^Free bed, free bed/ });
    expect(canvas).toHaveAccessibleDescription(en.planner.free.keysHint);
  });
});

describe("keyboard and live region (§7.4)", () => {
  it("arrows move the selected planting by one cell, Shift + arrows resize it from the right or bottom; each change is read out", () => {
    seed();
    renderPlanner();
    select("ga");
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight" });
    expect(keysOf("ga")).toEqual(rect(1, 0, 2, 3));
    expect(live()).toBe("Garlic, 20 × 30 cm, 1 plant, 10 cm from the left, 0 cm from the top");
    fireEvent.keyDown(planting("ga"), { key: "ArrowDown" });
    expect(keysOf("ga")).toEqual(rect(1, 1, 2, 3));
    // Shift: the right edge out by three cells, the bottom edge in by one.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(planting("ga"), { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(planting("ga"), { key: "ArrowUp", shiftKey: true });
    expect(keysOf("ga")).toEqual(rect(1, 1, 5, 2));
    const plants = plantsInPlanting(stored().plantings[0], plantMap.get("garlic"), stored(), 30);
    expect(live()).toBe(`Garlic, 50 × 20 cm, ${plants} plant${plants === 1 ? "" : "s"}, 10 cm from the left, 10 cm from the top`);
    // The selection followed the planting: the inspector still shows it.
    expect(planting("ga")).toHaveAttribute("aria-pressed", "true");
  });

  it("a refused move says why and changes nothing: the bed's edge, a neighbour", () => {
    seed(bed([growing("ga", "garlic", rect(0, 0, 2, 3)), growing("ca", "carrot", rect(2, 0, 1, 3))]));
    renderPlanner();
    select("ga");
    const before = stored();
    fireEvent.keyDown(planting("ga"), { key: "ArrowLeft" });
    expect(live()).toBe(en.planner.free.refused.bounds);
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight" });
    expect(live()).toBe(en.planner.free.refused.taken);
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight", shiftKey: true });
    expect(live()).toBe(en.planner.free.refused.taken);
    expect(stored()).toBe(before);
  });

  it("without a selection the arrows move the focus between plantings; Enter selects; Escape ends the selection", () => {
    seed();
    renderPlanner();
    act(() => planting("ga").focus());
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight" });
    expect(keysOf("ga")).toEqual(rect(0, 0, 2, 3));
    expect(document.activeElement).toBe(planting("ca"));
    fireEvent.keyDown(planting("ca"), { key: "Enter" });
    expect(planting("ca")).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(planting("ca"), { key: "Escape" });
    expect(planting("ca")).toHaveAttribute("aria-pressed", "false");
  });

  it("R rotates around the centre, Delete removes with an undo toast", () => {
    seed(bed([growing("ga", "garlic", rect(4, 4, 6, 2)), growing("ca", "carrot", rect(20, 0, 1, 3))]));
    renderPlanner();
    select("ga");
    fireEvent.keyDown(planting("ga"), { key: "r" });
    expect(keysOf("ga")).toEqual(rect(6, 2, 2, 6));
    fireEvent.keyDown(planting("ga"), { key: "Delete" });
    expect(keysOf("ga")).toBeUndefined();
    expect(toasts.at(-1)!.message).toBe("Garlic removed");
    act(() => toasts.at(-1)!.undo!());
    expect(keysOf("ga")).toEqual(rect(6, 2, 2, 6));
  });

  it("the planner's undo takes back one edit", () => {
    seed();
    renderPlanner();
    select("ga");
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight" });
    fireEvent.keyDown(planting("ga"), { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(keysOf("ga")).toEqual(rect(1, 0, 2, 3));
  });
});

describe("the inspector's fields (§7.3)", () => {
  const field = (label: RegExp) => within(inspector()).getByRole("textbox", { name: label });
  const submit = (el: HTMLElement, value: string) => {
    fireEvent.change(el, { target: { value } });
    fireEvent.submit(el.closest("form")!);
  };

  it("From left, From top, Width and Length in cm, snapped to the grid and written on Enter", () => {
    seed();
    renderPlanner();
    select("ga");
    expect(field(/^From left/)).toHaveValue("0");
    expect(field(/^Width/)).toHaveValue("20");
    expect(field(/^Length/)).toHaveValue("30");
    submit(field(/^Width/), "120");
    // Blocked by the carrots at 100 cm: refused, with the reason, and nothing moved.
    expect(within(inspector()).getByText(en.planner.free.refused.taken)).toBeInTheDocument();
    expect(keysOf("ga")).toEqual(rect(0, 0, 2, 3));
    submit(field(/^Width/), "84");
    // 84 cm snaps to 80 cm (8 cells).
    expect(keysOf("ga")).toEqual(rect(0, 0, 8, 3));
    expect(field(/^Width/)).toHaveValue("80");
    submit(field(/^From top/), "50");
    expect(keysOf("ga")).toEqual(rect(0, 5, 8, 3));
    submit(field(/^Length/), "0");
    expect(within(inspector()).getByText(en.planner.free.refused.invalid)).toBeInTheDocument();
  });

  it("Plants with − / + and the stations as the default; plants per station writes stations × k", () => {
    seed(bed([growing("ga", "garlic", rect(0, 0, 12, 2))]));
    renderPlanner();
    select("ga");
    const stations = defaultFreePlants(24, plantMap.get("garlic"), 10);
    const plants = within(inspector()).getByRole("textbox", { name: en.planner.free.plants });
    expect(plants).toHaveValue(String(stations));
    expect(plants).toHaveAccessibleDescription(`Default: ${stations} stations at the crop's spacing`);
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.countMore }));
    expect(stored().plantings[0].count).toEqual({ plants: stations + 1, cells: 24, plantId: "garlic" });
    const perStation = within(inspector()).getByRole("textbox", { name: en.planner.free.perStation });
    fireEvent.change(perStation, { target: { value: "3" } });
    expect(stored().plantings[0].count).toEqual({ plants: stations * 3, cells: 24, plantId: "garlic" });
    expect(perStation).toHaveValue("3");
    // Back to one per station: the default again, so no count is stored.
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.perStationLess }));
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.perStationLess }));
    expect(stored().plantings[0].count).toBeUndefined();
  });

  it("arrangement and plants are undo steps of their own: undo after them never takes back an earlier edit too (#125)", () => {
    seed(bed([growing("ga", "garlic", rect(0, 0, 12, 2))]));
    renderPlanner();
    select("ga");
    const undo = () => fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.rotate }));
    const turnedKeys = keysOf("ga")!;
    expect(turnedKeys).not.toEqual(rect(0, 0, 12, 2));
    fireEvent.click(within(inspector()).getByRole("radio", { name: en.planner.free.rowDown }));
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.countMore }));
    const count = stored().plantings[0].count;
    expect(count).toBeDefined();
    // One step each, newest first: the count, then the arrangement, then the rotation.
    undo();
    expect(stored().plantings[0]).toMatchObject({ rowDirection: "y" });
    expect(stored().plantings[0].count).toBeUndefined();
    expect(keysOf("ga")).toEqual(turnedKeys);
    undo();
    expect("rowDirection" in stored().plantings[0]).toBe(false);
    expect(keysOf("ga")).toEqual(turnedKeys);
    undo();
    expect(keysOf("ga")).toEqual(rect(0, 0, 12, 2));
  });

  it("a typed count, the − / + buttons and notes are one undo step per field; a click that changes nothing is none", () => {
    seed(bed([growing("ga", "garlic", rect(0, 0, 12, 2))]));
    renderPlanner();
    select("ga");
    const undoButton = () => screen.queryByRole("button", { name: "Undo (Ctrl+Z)" });
    // The arrangement already selected: nothing to undo.
    fireEvent.click(within(inspector()).getByRole("radio", { name: en.planner.free.area }));
    expect(undoButton()).toBeNull();
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.rotate }));
    const turned = keysOf("ga")!;
    const plants = within(inspector()).getByRole("textbox", { name: en.planner.free.plants });
    for (const v of ["1", "12", "120"]) fireEvent.change(plants, { target: { value: v } });
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.countMore }));
    expect(stored().plantings[0].count?.plants).toBe(121);
    const notes = within(inspector()).getByRole("textbox", { name: /^Notes/ });
    for (const v of ["a", "ab", "abc"]) fireEvent.change(notes, { target: { value: v } });
    expect(stored().plantings[0].notes).toBe("abc");
    // Notes, then the whole count, then the rotation.
    fireEvent.click(undoButton()!);
    expect(stored().plantings[0].notes).toBeUndefined();
    expect(stored().plantings[0].count?.plants).toBe(121);
    fireEvent.click(undoButton()!);
    expect(stored().plantings[0].count).toBeUndefined();
    expect(keysOf("ga")).toEqual(turned);
    fireEvent.click(undoButton()!);
    expect(keysOf("ga")).toEqual(rect(0, 0, 12, 2));
    expect(undoButton()).toBeNull();
  });

  it("Arrangement: a row counts its length and says so; R turns it; another shape has no arrangement", () => {
    seed(bed([growing("ga", "garlic", rect(0, 0, 12, 2)), growing("l", "carrot", [...rect(20, 0, 4, 2), ...rect(20, 2, 1, 2)])]));
    renderPlanner();
    select("ga");
    const pick = (name: string) => within(inspector()).getByRole("radio", { name });
    const plants = () => within(inspector()).getByRole("textbox", { name: en.planner.free.plants });
    expect(pick(en.planner.free.area)).toBeChecked();
    expect(plants()).toHaveValue("5");
    fireEvent.click(pick(en.planner.free.rowAcross));
    expect(stored().plantings[0].rowDirection).toBe("x");
    expect(plants()).toHaveValue("8");
    expect(plain(document.getElementById(plants().getAttribute("aria-describedby")!)?.textContent)).toBe("Default: 8 stations in the row, 15 cm apart");
    act(() => planting("ga").focus());
    fireEvent.keyDown(planting("ga"), { key: "r" });
    expect(stored().plantings[0]).toMatchObject({ rowDirection: "y" });
    expect(pick(en.planner.free.rowDown)).toBeChecked();
    expect(plants()).toHaveValue("8");
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.rotate }));
    expect(pick(en.planner.free.rowAcross)).toBeChecked();
    fireEvent.click(pick(en.planner.free.area));
    expect("rowDirection" in stored().plantings[0]).toBe(false);
    select("l");
    expect(within(inspector()).queryByRole("radio", { name: en.planner.free.area })).toBeNull();
  });

  it("Arrangement: a row of another shape (after a sync) can only be cleared, with a hint", () => {
    seed(bed([growing("l", "carrot", [...rect(20, 0, 4, 2), ...rect(20, 2, 1, 2)], { rowDirection: "y" })]));
    renderPlanner();
    select("l");
    const radios = () => within(inspector()).getAllByRole("radio").map((r) => r.getAttribute("aria-checked") === "true" ? `*${r.textContent}` : r.textContent);
    expect(radios()).toEqual([en.planner.free.area, `*${en.planner.free.rowDown}`]);
    const hint = within(inspector()).getByText(en.planner.free.rowNotRectHint);
    expect(within(inspector()).getByRole("radiogroup", { name: en.planner.free.arrangement })).toHaveAttribute("aria-describedby", hint.id);
    fireEvent.click(within(inspector()).getByRole("radio", { name: en.planner.free.area }));
    expect("rowDirection" in stored().plantings[0]).toBe(false);
    expect(within(inspector()).queryByRole("radio", { name: en.planner.free.area })).toBeNull();
  });

  it("Rotate turns the planting; a non-rectangle offers Split into rectangles instead", () => {
    seed(bed([growing("ga", "garlic", rect(4, 4, 6, 2)), growing("l", "carrot", [...rect(20, 0, 4, 2), ...rect(20, 2, 1, 2)])]));
    renderPlanner();
    select("ga");
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.rotate }));
    expect(keysOf("ga")).toEqual(rect(6, 2, 2, 6));
    select("l");
    expect(within(inspector()).queryByRole("button", { name: en.planner.free.rotate })).toBeNull();
    expect(within(inspector()).getByText(en.planner.free.notRectHint)).toBeInTheDocument();
    // A union of rectangles: no handles until split.
    expect(planting("l").querySelectorAll("[data-handle]")).toHaveLength(0);
    fireEvent.click(within(inspector()).getByRole("button", { name: en.planner.free.split }));
    expect(stored().plantings.filter((p) => p.plantId === "carrot").map((p) => p.cells)).toEqual([rect(20, 0, 4, 2), rect(20, 2, 1, 2)]);
    expect(planting("l").querySelectorAll("[data-handle]")).toHaveLength(4);
  });
});

describe("neighbours per planting (§5, stage 3)", () => {
  it("antagonists within 30 cm: the conflict list, a mark on both plantings, the inspector's note; companions counted", () => {
    // Garlic and beans 20 cm apart (antagonists), garlic and tomato touching (companions).
    seed(bed([growing("ga", "garlic", rect(0, 0, 2, 3)), growing("be", "bean", rect(4, 0, 1, 3)), growing("to", "tomato", rect(0, 3, 5, 7))]));
    renderPlanner();
    expect(screen.getByRole("heading", { name: "1 unfavourable pairing in this bed" })).toBeInTheDocument();
    expect(planting("ga").querySelector("[data-conflict]")).not.toBeNull();
    expect(planting("be").querySelector("[data-conflict]")).not.toBeNull();
    expect(planting("to").querySelector("[data-conflict]")).toBeNull();
    expect(plain(planting("ga").getAttribute("aria-label"))).toContain("Bush Bean");
    const figures = document.querySelector("dl")!;
    expect(plain(figures.textContent)).toContain("1 good pair");
    select("ga");
    expect(within(inspector()).getByRole("note")).toHaveTextContent(/Bush Bean/);
    // Moved two cells away (40 cm): the conflict is gone.
    select("be");
    for (let i = 0; i < 2; i++) fireEvent.keyDown(planting("be"), { key: "ArrowRight" });
    expect(keysOf("be")).toEqual(rect(6, 0, 1, 3));
    expect(planting("ga").querySelector("[data-conflict]")).toBeNull();
  });
});

describe("pointer drags and focus (§7.3, §7.4)", () => {
  // 2 px per cm at 10 cm cells: 20 px per cell.
  const press = (el: Element, type: string, x: number, y: number, pointerType = "touch") => act(() => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 7, pointerType, clientX: x, clientY: y }));
  });

  it("a finger drags the selected planting's body by whole cells, one undo step; a handle resizes without moving the body", () => {
    seed();
    renderPlanner();
    select("ga");
    // The press lands on the drawn area; the group holds the capture (the preview redraws the area).
    press(planting("ga").querySelector("rect[data-area]")!, "pointerdown", 20, 20);
    press(planting("ga"), "pointermove", 40, 20);
    press(planting("ga"), "pointermove", 61, 22);
    press(planting("ga"), "pointerup", 61, 22);
    expect(keysOf("ga")).toEqual(rect(2, 0, 2, 3));
    // A narrow planting (40 px < 2 × 44 px): the side hit areas sit outside the body, so it stays draggable;
    // the grip stays drawn on the edge (x = 40 cm).
    const [right, grip] = planting("ga").querySelectorAll('[data-handle="right"] rect');
    expect(Number(right.getAttribute("x"))).toBeGreaterThanOrEqual(40);
    expect(Number(grip.getAttribute("x")) + Number(grip.getAttribute("width")) / 2).toBeCloseTo(40);
    press(right, "pointerdown", 100, 30);
    const handle = () => planting("ga").querySelector('[data-handle="right"]')!;
    press(handle(), "pointermove", 140, 30);
    press(handle(), "pointerup", 140, 30);
    expect(keysOf("ga")).toEqual(rect(2, 0, 4, 3));
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(keysOf("ga")).toEqual(rect(2, 0, 2, 3));
    // Undo keeps the inspector on the planting.
    expect(inspector()).toBeInTheDocument();
  });

  it("Escape during a drag cancels the drag: the planting is drawn where it is stored and stays selected", () => {
    seed();
    renderPlanner();
    select("ga");
    const areaX = () => Number(planting("ga").querySelector("rect[data-area]")!.getAttribute("x"));
    press(planting("ga").querySelector("rect[data-area]")!, "pointerdown", 20, 20, "mouse");
    press(planting("ga"), "pointermove", 61, 20, "mouse");
    expect(areaX()).toBe(20);
    fireEvent.keyDown(planting("ga"), { key: "Escape" });
    expect(areaX()).toBe(0);
    expect(planting("ga")).toHaveAttribute("aria-pressed", "true");
    // The release after the cancel writes nothing.
    press(planting("ga"), "pointerup", 61, 20, "mouse");
    expect(keysOf("ga")).toEqual(rect(0, 0, 2, 3));
    expect(planting("ga")).toHaveAttribute("aria-pressed", "true");
    // Without a drag, Escape ends the selection as before.
    fireEvent.keyDown(planting("ga"), { key: "Escape" });
    expect(planting("ga")).toHaveAttribute("aria-pressed", "false");
  });

  it("touch moves are cancelled only during a drag (no scrolling under it); the touched area keeps its node; a pointercancel writes nothing", () => {
    seed();
    renderPlanner();
    // A cancelable touchmove as the browser sends it to the node the touch began on; true when the page would scroll.
    const scrolls = (el: Element) => {
      const e = new Event("touchmove", { bubbles: true, cancelable: true });
      act(() => { el.dispatchEvent(e); });
      return !e.defaultPrevented;
    };
    const ground = document.querySelector("[data-ground]")!;
    // Nothing selected: the plantings and the ground scroll.
    expect(scrolls(planting("ga").querySelector("rect[data-area]")!)).toBe(true);
    expect(scrolls(ground)).toBe(true);
    select("ga");
    const area = planting("ga").querySelector("rect[data-area]")!;
    // Selected but not pressed: still scrolls, as does an unselected planting.
    expect(scrolls(area)).toBe(true);
    expect(scrolls(planting("ca").querySelector("rect[data-area]")!)).toBe(true);
    press(area, "pointerdown", 20, 20);
    expect(scrolls(area)).toBe(false);
    press(planting("ga"), "pointermove", 61, 20);
    // The preview drew it two cells on, in the same node: the browser's next touch moves still reach the canvas.
    expect(planting("ga").querySelector("rect[data-area]")).toBe(area);
    expect(area.getAttribute("x")).toBe("20");
    expect(scrolls(area)).toBe(false);
    // The browser gives up the pointer: the preview goes, nothing is written, and the finger scrolls again.
    press(planting("ga"), "pointercancel", 61, 20);
    expect(area.getAttribute("x")).toBe("0");
    expect(keysOf("ga")).toEqual(rect(0, 0, 2, 3));
    expect(scrolls(area)).toBe(true);
    // After a release too.
    press(area, "pointerdown", 20, 20);
    press(planting("ga"), "pointerup", 20, 20);
    expect(scrolls(area)).toBe(true);
  });

  it("a finger drag left open when the last finger lifts (no pointerup, no pointercancel) ends as cancelled; a mouse drag does not", () => {
    seed();
    renderPlanner();
    select("ga");
    const area = planting("ga").querySelector("rect[data-area]")!;
    const touch = (type: string, fingers: number) => act(() => {
      const e = new Event(type, { bubbles: true, cancelable: type === "touchmove" });
      Object.defineProperty(e, "touches", { value: { length: fingers } });
      area.dispatchEvent(e);
    });
    const scrolls = () => {
      const e = new Event("touchmove", { bubbles: true, cancelable: true });
      act(() => { area.dispatchEvent(e); });
      return !e.defaultPrevented;
    };
    for (const end of ["touchend", "touchcancel"]) {
      press(area, "pointerdown", 20, 20);
      press(planting("ga"), "pointermove", 61, 20);
      expect(area.getAttribute("x")).toBe("20");
      // A second finger still down: the drag goes on.
      touch(end, 1);
      expect(scrolls()).toBe(false);
      touch(end, 0);
      expect(area.getAttribute("x")).toBe("0");
      expect(scrolls()).toBe(true);
      // A late pointerup finds no drag: nothing is written.
      press(planting("ga"), "pointerup", 61, 20);
      expect(keysOf("ga")).toEqual(rect(0, 0, 2, 3));
    }
    // A mouse drag is not a finger's: a touch ending elsewhere leaves it alone.
    press(area, "pointerdown", 20, 20, "mouse");
    press(planting("ga"), "pointermove", 61, 20, "mouse");
    touch("touchend", 0);
    press(planting("ga"), "pointerup", 61, 20, "mouse");
    expect(keysOf("ga")).toEqual(rect(2, 0, 2, 3));
  });

  it("an unselected planting is not dragged: the finger is left to scrolling", () => {
    seed();
    renderPlanner();
    const body = planting("ca").querySelector("rect[data-area]")!;
    press(body, "pointerdown", 210, 10);
    press(body, "pointermove", 260, 10);
    press(body, "pointerup", 260, 10);
    expect(keysOf("ca")).toEqual(rect(10, 0, 1, 3));
  });

  it("Delete and the inspector's close button hand the focus back to the canvas's tab stop", () => {
    seed();
    renderPlanner();
    select("ga");
    fireEvent.keyDown(planting("ga"), { key: "Delete" });
    expect(document.activeElement).toBe(planting("ca"));
    select("ca");
    act(() => within(inspector()).getByRole("button", { name: "Close planting details" }).focus());
    fireEvent.click(within(inspector()).getByRole("button", { name: "Close planting details" }));
    expect(document.activeElement).toBe(planting("ca"));
    // The last planting removed: the canvas itself takes the focus.
    select("ca");
    fireEvent.keyDown(planting("ca"), { key: "Delete" });
    expect(document.activeElement).toBe(document.querySelector("[data-free-bed] svg"));
  });
});

describe("a month view that shows part of a planting", () => {
  it("moves the stored planting, not the part drawn; resize and rotate work on the stored rectangle", async () => {
    const { FreeBedCanvas } = await import("@/components/planner/FreeBedCanvas");
    const stored = bed([growing("ga", "garlic", rect(0, 0, 2, 3))]);
    // The month shows only the left column (another crop holds the right one that month).
    const shown: Bed = { ...stored, cells: stored.cells.filter((c) => c.cellX === 0) };
    const onEdit = vi.fn(() => ({ ok: true as const }));
    render(wrap(
      <FreeBedCanvas bed={shown} plantMap={plantMap} getPlantName={(id) => id} gridCellSizeCm={30} mode="inspect" selectedKey="0-0" onActivate={() => {}} onEdit={onEdit} />,
    ));
    const g = document.querySelector<SVGGElement>('[data-planting="ga"]')!;
    fireEvent.keyDown(g, { key: "ArrowRight" });
    expect(onEdit).toHaveBeenLastCalledWith(expect.anything(), rect(1, 0, 2, 3));
    fireEvent.keyDown(g, { key: "ArrowDown", shiftKey: true });
    expect(onEdit).toHaveBeenLastCalledWith(expect.anything(), rect(0, 0, 2, 4));
    fireEvent.keyDown(g, { key: "r" });
    expect(onEdit).toHaveBeenLastCalledWith(expect.anything(), rect(0, 1, 3, 2), true);
    // No handles on a part: dragging one would resize what is drawn, not what is stored.
    expect(g.querySelector("[data-handle]")).toBeNull();
    // A body drag also starts from the stored keys.
    for (const [type, x] of [["pointerdown", 10], ["pointermove", 30], ["pointerup", 30]] as const) {
      act(() => { g.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 3, pointerType: "mouse", clientX: x, clientY: 10 })); });
    }
    expect(onEdit).toHaveBeenLastCalledWith(expect.anything(), rect(1, 0, 2, 3));
  });
});

describe("BedStats: plants instead of species where beds count them (#125 Q5)", () => {
  const figure = (label: string) => {
    const dt = [...document.querySelectorAll("dt")].find((d) => d.textContent === label);
    return dt ? plain(dt.nextElementSibling?.textContent) : undefined;
  };
  const counted = [
    growing("ga", "garlic", rect(0, 0, 2, 3), { count: { plants: 7, cells: 6, plantId: "garlic" } }),
    growing("ca", "carrot", rect(10, 0, 1, 3), { count: { plants: 1200, cells: 3, plantId: "carrot" } }),
  ];

  it("free and square beds show the plant total; classic beds keep the species", async () => {
    const { BedStats } = await import("@/components/planner/BedStats");
    const show = (b: Bed) => render(wrap(<BedStats bed={b} plantMap={plantMap} gridCellSizeCm={30} companionPairs={0} conflictPairs={0} />));

    const free = show(bed(counted));
    expect(figure("Plants")).toBe("1,207");
    expect(figure("Species")).toBeUndefined();
    free.unmount();

    const square = withPlantings({ ...bed(), layout: "squares", cellSizeCm: 30, width: 4, height: 4, cells: [], plantings: [] }, [
      growing("ga", "garlic", ["0-0", "1-0"], { count: { plants: 18, cells: 2, plantId: "garlic" } }),
    ]);
    const sq = show(square);
    expect(figure("Plants")).toBe("18");
    sq.unmount();

    const classic = withPlantings({ ...bed(), layout: undefined, cellSizeCm: undefined, width: 4, height: 4, cells: [], plantings: [] }, [
      growing("ga", "garlic", ["0-0", "1-0"]), growing("ca", "carrot", ["2-0"]),
    ]);
    show(classic);
    expect(figure("Species")).toBe("2");
    expect(figure("Plants")).toBeUndefined();
  });
});
