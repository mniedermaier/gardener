import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import plantsData from "@/data/plants.json";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useStore } from "@/store";
import { withPlantings } from "@/lib/plantings";
import { bedIntercrops, withIntercrops } from "@/lib/layers";
import { rectKeys } from "@/lib/freeBeds";
import { plantsInPlanting } from "@/lib/plantCounts";

/**
 * Intercrops in free beds, the UI (docs/design/intercropping.md §8.2, §8.3,
 * §13 "Components"): dashed outlines with the icon at the top right after the
 * main layer, their hit areas (12 px outline, 44 px icon), selection from the
 * canvas, the crop list and "Intercrops here", the add flow over the main
 * planting's rectangle, the editor in the intercrop layer (moves over main
 * crops, the three-per-key refusal, the live region naming the layer, Delete,
 * split, undo of that layer only), the main planting's accessible name, and
 * beds without intercrops drawing exactly as before.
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
const { FreeBedCanvas } = await import("@/components/planner/FreeBedCanvas");
const { FreeBedPicture } = await import("@/components/planner/FreeBedPicture");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const getPlantName = (id: string) => en.plants.catalog[id]?.name ?? id;
const T = "2026-04-01T10:00:00.000Z";
const rect = (x: number, y: number, w: number, h: number) => rectKeys({ x, y, w, h });
const growing = (id: string, plantId: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId, cells, status: "growing", plantedDate: "2026-04-01", plannedDate: "2026-04-01", updatedAt: T, ...over,
});
const corn = () => growing("corn", "corn", rect(0, 0, 8, 6));
/** 3 × 1.2 m at 10 cm: corn in the corner, carrots further right; intercrops as given. */
const bed = (intercrops: Planting[] = [], main: Planting[] = [corn(), growing("ca", "carrot", rect(20, 0, 2, 6))]): Bed =>
  withIntercrops(withPlantings({ id: "b1", name: "Free bed", x: 0, y: 0, width: 30, height: 12, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "free", cellSizeCm: 10 }, main), intercrops);
function seed(b: Bed = bed()) {
  useStore.setState({
    gardens: [{ id: "g1", name: "G", season: "2026", beds: [b], createdAt: T, updatedAt: T }],
    activeGardenId: "g1", gridCellSizeCm: 30, unitSystem: "metric", customPlants: [], seasonArchives: [], lastFrostDate: "2026-05-15", locationLat: null, locale: "en",
  });
}
const stored = () => useStore.getState().gardens[0].beds[0];
const icKeys = (id: string) => bedIntercrops(stored()).find((p) => p.id === id)?.cells;
const planting = (id: string) => document.querySelector<SVGGElement>(`[data-planting="${id}"]`)!;
const live = () => plain(document.querySelector("[data-free-live]")?.textContent);
const aside = () => document.querySelector<HTMLElement>("aside")!;
const renderPlanner = () => render(wrap(
  <MemoryRouter initialEntries={["/planner?bed=b1"]}>
    <Routes><Route path="/planner" element={<GardenPlanner />} /></Routes>
  </MemoryRouter>,
));
const select = (id: string) => {
  fireEvent.click(planting(id));
  act(() => planting(id).focus());
};
const icInspector = (name: string) => within(aside()).getByRole("region", { name: `Intercrop: ${name}` });
const beanPlants = (b: Bed, id = "bean") => plantsInPlanting(bedIntercrops(b).find((p) => p.id === id)!, plantMap.get("bean"), b, 30);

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
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("drawing (§8.2)", () => {
  const canvas = (b: Bed, extra: Partial<Parameters<typeof FreeBedCanvas>[0]> = {}) => render(wrap(
    <FreeBedCanvas bed={b} plantMap={plantMap} getPlantName={getPlantName} gridCellSizeCm={30} mode="inspect" selectedKey={null} onActivate={() => {}} {...extra} />,
  ));

  it("a dashed 2 px outline in the crop colour, no fill, the icon at the top right inside; drawn after the main layer", () => {
    canvas(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    const g = planting("bean");
    expect(g).toHaveAttribute("data-intercrop");
    const outline = g.querySelector("[data-ic-outline]")!;
    expect(outline).toHaveAttribute("fill", "none");
    expect(outline).toHaveAttribute("stroke-dasharray", "6 4");
    expect(outline).toHaveAttribute("stroke-width", "2");
    // The crop colour mixed with the text colour (jsdom normalises the hex).
    expect(outline.getAttribute("style")).toMatch(/color-mix\(.*rgb\(22, 163, 74\)/);
    // After every main planting in the drawing order.
    const all = [...document.querySelectorAll("[data-planting]")].map((el) => el.getAttribute("data-planting"));
    expect(all).toEqual(["corn", "ca", "bean"]);
    // The icon's box ends inside the rectangle's right edge (80 cm) and starts at its top.
    const icon = g.querySelector("[data-ic-icon] use")!;
    const right = Number(icon.getAttribute("x")) + Number(icon.getAttribute("width"));
    expect(right).toBeLessThanOrEqual(80);
    expect(right).toBeGreaterThan(70);
    expect(Number(icon.getAttribute("y"))).toBeGreaterThanOrEqual(0);
    expect(Number(icon.getAttribute("y"))).toBeLessThan(5);
  });

  it("two intercrops on the same ground put their icons side by side, canvas and picture (#125)", () => {
    const b = bed([growing("squash", "pumpkin", rect(0, 0, 8, 6)), growing("bean", "bean", rect(0, 0, 8, 6))]);
    const box = (el: Element | null) => {
      const [x, y, w, h] = ["x", "y", "width", "height"].map((a) => Number(el!.getAttribute(a)));
      return { x, y, r: x + w, b: y + h };
    };
    type Box = ReturnType<typeof box>;
    const overlap = (a: Box, c: Box) => a.x < c.r && c.x < a.r && a.y < c.b && c.y < a.b;
    const apart = (a: Box, c: Box) => {
      // The first added keeps the corner; the second sits left of it, on the same line, without overlap.
      expect(c.y).toBe(a.y);
      expect(c.r).toBeLessThanOrEqual(a.x);
    };
    const icon = (id: string) => box(planting(id).querySelector("[data-ic-icon] use"));
    const hit = (id: string) => box(planting(id).querySelector("[data-ic-icon-hit]"));
    // Both in conflict with something: each warning mark sits on its own icon.
    const { unmount } = canvas(b, { conflictPartners: new Map([["squash", ["corn"]], ["bean", ["corn"]]]) });
    apart(icon("squash"), icon("bean"));
    // The hit areas end halfway between the icons: neither covers the other icon; outwards they reach 22 px (11 cm at 2 px per cm).
    expect(overlap(hit("bean"), icon("squash"))).toBe(false);
    expect(overlap(hit("squash"), icon("bean"))).toBe(false);
    expect(hit("squash").r - (icon("squash").x + icon("squash").r) / 2).toBeCloseTo(11, 5);
    expect((icon("bean").x + icon("bean").r) / 2 - hit("bean").x).toBeCloseTo(11, 5);
    const markOf = (id: string) => planting(id).querySelector("[data-conflict]")!.getAttribute("transform")!;
    const at = (id: string) => markOf(id).match(/translate\(([-\d.]+) ([-\d.]+)\)/)!.slice(1).map(Number);
    for (const id of ["squash", "bean"]) {
      const [mx] = at(id);
      // Starts within the pad left of its own icon, so it reaches no neighbour.
      expect(mx).toBeGreaterThan(icon(id).x - 1.5);
      expect(mx).toBeLessThan(icon(id).r);
    }
    unmount();
    const { container } = render(<FreeBedPicture bed={b} cellCm={10} scale={1} plantMap={plantMap} />);
    const use = (id: string) => box(container.querySelector(`[data-planting="${id}"] use`));
    apart(use("squash"), use("bean"));
  });

  it("hit areas: the outline 12 px wide (stroke only), the icon 44 px; inside, nothing of the intercrop takes a press", () => {
    canvas(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    const g = planting("bean");
    const hit = g.querySelector("[data-ic-hit]")!;
    expect(hit).toHaveAttribute("stroke-width", "12");
    expect(hit).toHaveAttribute("pointer-events", "stroke");
    expect(hit).toHaveAttribute("fill", "none");
    // 44 px at 2 px per cm.
    expect(Number(g.querySelector("[data-ic-icon-hit]")!.getAttribute("width"))).toBeCloseTo(22, 5);
    // No fill anywhere unless selected: the main planting below keeps the press.
    expect(g.querySelector("rect[data-area]")).toBeNull();
  });

  it("a bed without intercrops draws exactly as before; an intercrop on free ground leaves the main plantings' markup alone", () => {
    const { container, unmount } = canvas(bed());
    const before = [...container.querySelectorAll("[data-planting]")].map((el) => el.outerHTML);
    expect(container.querySelector("[data-intercrop]")).toBeNull();
    unmount();
    const { container: after } = canvas(bed([growing("bean", "bean", rect(12, 6, 4, 4))]));
    const mains = [...after.querySelectorAll("[data-planting]:not([data-intercrop])")].map((el) => el.outerHTML);
    expect(mains).toEqual(before);
    expect(after.querySelectorAll("[data-intercrop]")).toHaveLength(1);
  });

  it("the picture (overview card, print, Heute) draws the outline and icon too; without intercrops nothing changes", () => {
    // Symbol ids carry the picture's own useId prefix.
    const html = (el: Element) => el.outerHTML.replace(/#fp[^-"]*-/g, "#");
    const { container, unmount } = render(<FreeBedPicture bed={bed()} cellCm={10} scale={1} plantMap={plantMap} />);
    const before = [...container.querySelectorAll("[data-planting]")].map(html);
    expect(container.querySelector("[data-intercrop]")).toBeNull();
    unmount();
    const { container: after } = render(<FreeBedPicture bed={bed([growing("bean", "bean", rect(12, 6, 4, 4))])} cellCm={10} scale={1} plantMap={plantMap} />);
    expect([...after.querySelectorAll("[data-planting]:not([data-intercrop])")].map(html)).toEqual(before);
    const ic = after.querySelector("[data-intercrop]")!;
    expect(ic.querySelector("rect")).toHaveAttribute("stroke-dasharray", "5 3");
    expect(ic.querySelector("rect")).toHaveAttribute("fill", "none");
    expect(ic.querySelector("use")).not.toBeNull();
    // Plans are not drawn (the picture shows what grows), unless the caller passes them.
    const plan = growing("plan", "pumpkin", rect(0, 8, 2, 2), { status: "planned", plantedDate: undefined, plannedDate: "2026-07-01" });
    const { container: planned } = render(<FreeBedPicture bed={bed([plan])} cellCm={10} scale={1} plantMap={plantMap} />);
    expect(planned.querySelector("[data-intercrop]")).toBeNull();
  });

  it("names: the intercrop by its layer, the main planting with its intercrops (§8.3)", () => {
    seed();
    canvas(bed([growing("bean", "bean", rect(0, 0, 8, 6)), growing("pump", "pumpkin", rect(4, 0, 4, 4))]));
    const b = bed([growing("bean", "bean", rect(0, 0, 8, 6))]);
    expect(plain(planting("bean").getAttribute("aria-label"))).toBe(`Bush Bean, intercrop, 80 × 60 cm, ${beanPlants(b)} plants`);
    expect(plain(planting("corn").getAttribute("aria-label"))).toMatch(/^Corn, 80 × 60 cm, \d+ plants?, with Bush Bean and Pumpkin as intercrops$/);
    expect(plain(planting("ca").getAttribute("aria-label"))).not.toMatch(/intercrop/);
  });
});

describe("planner: selecting an intercrop (§8.2)", () => {
  it("a tap on its outline or icon selects it: the intercrop inspector with its size and fields, the sky ring, no main selection", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    fireEvent.click(planting("bean").querySelector("[data-ic-icon-hit]")!);
    const inspector = icInspector("Bush Bean");
    expect(within(inspector).getByText("Intercrop", { exact: true })).toBeInTheDocument();
    expect(plain(inspector.textContent)).toContain("Free bed · 80 × 60 cm");
    expect(within(inspector).getByRole("textbox", { name: /^Width/ })).toHaveValue("80");
    expect(within(inspector).queryByRole("button", { name: "Remove from this cell" })).toBeNull();
    expect(planting("bean")).toHaveAttribute("aria-pressed", "true");
    expect(planting("bean").querySelector("[data-ic-selected]")).not.toBeNull();
    expect(planting("corn")).toHaveAttribute("aria-pressed", "false");
    // The crop list: the bean row is the selected one, not the corn under it.
    const list = screen.getByRole("region", { name: "In this bed" });
    expect(within(list).getByRole("button", { name: /^Bush Bean/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(list).getByRole("button", { name: /^Corn/ })).toHaveAttribute("aria-pressed", "false");
    // Back to main crop: the corn.
    fireEvent.click(within(inspector).getByRole("button", { name: "Back to main crop" }));
    expect(planting("corn")).toHaveAttribute("aria-pressed", "true");
    expect(planting("bean")).toHaveAttribute("aria-pressed", "false");
  });

  it("the main crop's inspector lists every intercrop on the planting; a row selects it; Escape goes back to the main crop", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6)), growing("pump", "pumpkin", rect(6, 4, 6, 6)), growing("far", "pea", rect(25, 0, 2, 2))]));
    renderPlanner();
    select("corn");
    const here = within(aside()).getByRole("region", { name: "Intercrops here" });
    expect(within(here).getAllByRole("listitem").map((li) => plain(li.textContent).split("since")[0].trim())).toEqual(["Bush Bean", "Pumpkin"]);
    fireEvent.click(within(here).getByRole("button", { name: /^Pumpkin/ }));
    expect(icInspector("Pumpkin")).toBeInTheDocument();
    expect(planting("pump")).toHaveAttribute("aria-pressed", "true");
    act(() => planting("pump").focus());
    fireEvent.keyDown(planting("pump"), { key: "Escape" });
    expect(planting("corn")).toHaveAttribute("aria-pressed", "true");
  });

  it("the crop list selects an intercrop; while a main planting is edited, the outlines on it take no press (icons do)", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6)), growing("far", "pea", rect(25, 0, 2, 2))]));
    renderPlanner();
    select("corn");
    expect(planting("bean").querySelector("[data-ic-hit]")).toHaveAttribute("pointer-events", "none");
    expect(planting("bean").querySelector("[data-ic-icon-hit]")).toHaveAttribute("pointer-events", "all");
    // Elsewhere they still do.
    expect(planting("far").querySelector("[data-ic-hit]")).toHaveAttribute("pointer-events", "stroke");
    fireEvent.click(within(screen.getByRole("region", { name: "In this bed" })).getByRole("button", { name: /^Bush Bean/ }));
    expect(icInspector("Bush Bean")).toBeInTheDocument();
  });
});

describe("planner: a main planting under a congruent intercrop (§8.2)", () => {
  const press = (el: Element, type: string, x: number, y: number) => act(() => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 9, pointerType: "touch", clientX: x, clientY: y }));
  });

  it("its handles lie above every intercrop (a last layer); the intercrop's icon takes only its own box; a handle drag resizes", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    select("corn");
    expect(planting("corn").querySelectorAll("[data-handle]")).toHaveLength(0);
    const late = document.querySelector('[data-late-handles="corn"]')!;
    expect([...late.querySelectorAll("[data-handle]")].map((h) => h.getAttribute("data-handle"))).toEqual(["left", "right", "top", "bottom"]);
    // After the intercrop in the drawing order, so it is on top.
    expect(planting("bean").compareDocumentPosition(late) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const iconHit = planting("bean").querySelector("[data-ic-icon-hit]")!;
    const iconBox = planting("bean").querySelector("[data-ic-icon] use")!;
    expect(Number(iconHit.getAttribute("width"))).toBeCloseTo(Number(iconBox.getAttribute("width")), 5);
    // The right handle: 20 px (10 cm) outwards is one cell wider.
    const right = late.querySelector('[data-handle="right"] rect')!;
    press(right, "pointerdown", 160, 60);
    const handle = () => document.querySelector('[data-late-handles="corn"] [data-handle="right"]')!;
    press(handle(), "pointermove", 180, 60);
    press(handle(), "pointerup", 180, 60);
    expect(stored().plantings.find((p) => p.id === "corn")!.cells).toEqual(rect(0, 0, 9, 6));
    expect(icKeys("bean")).toEqual(rect(0, 0, 8, 6));
    // The intercrop selected (a new press first: the click a browser sends after a drag is swallowed): its handles in the
    // late layer too, none for the corn.
    press(planting("bean"), "pointerdown", 150, 2);
    press(planting("bean"), "pointerup", 150, 2);
    select("bean");
    expect(planting("bean").querySelectorAll("[data-handle]")).toHaveLength(0);
    expect(document.querySelectorAll('[data-late-handles="bean"] [data-handle]')).toHaveLength(4);
    expect(document.querySelector('[data-late-handles="corn"]')).toBeNull();
  });

  it("an intercrop's plants are an undo step of their own, in its layer (#125)", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    select("bean");
    fireEvent.keyDown(planting("bean"), { key: "ArrowRight" });
    expect(icKeys("bean")).toEqual(rect(1, 0, 8, 6));
    const editor = icInspector(en.plants.catalog.bean.name);
    fireEvent.click(within(editor).getByRole("button", { name: en.planner.countMore }));
    const more = bedIntercrops(stored())[0].count;
    expect(more).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(bedIntercrops(stored())[0].count).toBeUndefined();
    expect(icKeys("bean")).toEqual(rect(1, 0, 8, 6));
    expect(stored().plantings.find((p) => p.id === "corn")!.cells).toEqual(rect(0, 0, 8, 6));
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(icKeys("bean")).toEqual(rect(0, 0, 8, 6));
  });

  it("a selected intercrop's handles lie above another intercrop on the same ground (#125)", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6)), growing("squash", "pumpkin", rect(0, 0, 8, 6))]));
    renderPlanner();
    select("bean");
    const late = document.querySelector('[data-late-handles="bean"]')!;
    // After the squash, whose 12 px outline lies on the bean's edges: the handle at the centre of the right edge wins.
    expect(planting("squash").compareDocumentPosition(late) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const handle = () => document.querySelector('[data-late-handles="bean"] [data-handle="right"]')!;
    press(late.querySelector('[data-handle="right"] rect')!, "pointerdown", 160, 60);
    press(handle(), "pointermove", 180, 60);
    press(handle(), "pointerup", 180, 60);
    expect(icKeys("bean")).toEqual(rect(0, 0, 9, 6));
    expect(icKeys("squash")).toEqual(rect(0, 0, 8, 6));
  });

  it("arrow keys reach a co-centred intercrop: right from the corn to the bean, left back", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    act(() => planting("corn").focus());
    fireEvent.keyDown(planting("corn"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(planting("bean"));
    fireEvent.keyDown(planting("bean"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(planting("corn"));
    // Further right from the bean: the carrots.
    act(() => planting("bean").focus());
    fireEvent.keyDown(planting("bean"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(planting("ca"));
  });
});

describe("planner: adding an intercrop over the main planting (§8.2)", () => {
  it("Add intercrop, the crop, the date dialog (no cell option): the intercrop covers the main planting's rectangle; undo", async () => {
    seed();
    renderPlanner();
    const user = userEvent.setup();
    select("corn");
    await user.click(within(aside()).getByRole("button", { name: "Add intercrop" }));
    expect(within(aside()).getByRole("heading", { name: "Intercrop on Corn" })).toBeInTheDocument();
    await user.click(within(aside()).getByRole("radio", { name: "All" }));
    await user.click(within(aside()).getByRole("button", { name: /^Bush Bean/ }));
    const dialog = screen.getByRole("dialog", { name: "Intercrop on Corn" });
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Add intercrop" }));
    const [bean] = bedIntercrops(stored());
    expect(bean).toMatchObject({ plantId: "bean", status: "growing", cells: rect(0, 0, 8, 6) });
    expect(plain(toasts.at(-1)!.message)).toBe("Bush Bean added as intercrop (80 × 60 cm)");
    expect(planting(bean.id)).toHaveAttribute("data-intercrop");
    expect(stored().plantings.map((p) => p.id)).toEqual(["corn", "ca"]);
    act(() => toasts.at(-1)!.undo!());
    expect(stored()).not.toHaveProperty("intercrops");
  });
});

describe("planner: the editor in the intercrop layer (§8.2)", () => {
  it("arrows move the selected intercrop over the main crop; the live region names the layer; undo takes back that layer only", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    select("bean");
    const mainBefore = stored().plantings;
    fireEvent.keyDown(planting("bean"), { key: "ArrowRight" });
    expect(icKeys("bean")).toEqual(rect(1, 0, 8, 6));
    expect(live()).toBe(`Bush Bean, intercrop, 80 × 60 cm, ${beanPlants(stored())} plants, 10 cm from the left, 0 cm from the top`);
    // Still selected, the main crop untouched.
    expect(planting("bean")).toHaveAttribute("aria-pressed", "true");
    expect(stored().plantings).toBe(mainBefore);
    // Shift + arrows resize past the carrots' edge: intercrops share ground.
    for (let i = 0; i < 15; i++) fireEvent.keyDown(planting("bean"), { key: "ArrowRight", shiftKey: true });
    expect(icKeys("bean")).toEqual(rect(1, 0, 23, 6));
    fireEvent.click(screen.getByRole("button", { name: "Undo (Ctrl+Z)" }));
    expect(icKeys("bean")).toEqual(rect(1, 0, 22, 6));
    expect(stored().plantings).toEqual(mainBefore);
    expect(planting("bean")).toHaveAttribute("aria-pressed", "true");
  });

  it("a move onto keys with three growing intercrops is refused with the reason", () => {
    const full = (id: string, plantId: string) => growing(id, plantId, rect(10, 0, 2, 2));
    seed(bed([growing("bean", "bean", rect(7, 0, 2, 2)), full("i1", "pumpkin"), full("i2", "squash"), full("i3", "pea")]));
    renderPlanner();
    select("bean");
    const before = stored();
    fireEvent.keyDown(planting("bean"), { key: "ArrowRight" });
    expect(icKeys("bean")).toEqual(rect(8, 0, 2, 2));
    fireEvent.keyDown(planting("bean"), { key: "ArrowRight" });
    expect(live()).toBe(en.planner.free.refused.intercropFull);
    expect(icKeys("bean")).toEqual(rect(8, 0, 2, 2));
    expect(before.plantings).toBe(stored().plantings);
  });

  it("a main planting moves under an intercrop (main crops ignore intercrops)", () => {
    seed(bed([growing("bean", "bean", rect(9, 0, 4, 4))]));
    renderPlanner();
    select("corn");
    fireEvent.keyDown(planting("corn"), { key: "ArrowRight" });
    fireEvent.keyDown(planting("corn"), { key: "ArrowRight" });
    expect(stored().plantings.find((p) => p.id === "corn")!.cells).toEqual(rect(2, 0, 8, 6));
    expect(icKeys("bean")).toEqual(rect(9, 0, 4, 4));
  });

  it("Delete removes the selected intercrop with an undo toast; the main crop stays", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    select("bean");
    fireEvent.keyDown(planting("bean"), { key: "Delete" });
    expect(stored()).not.toHaveProperty("intercrops");
    expect(toasts.at(-1)!.message).toBe("Intercrop Bush Bean deleted");
    expect(stored().plantings.map((p) => p.id)).toEqual(["corn", "ca"]);
    act(() => toasts.at(-1)!.undo!());
    expect(icKeys("bean")).toEqual(rect(0, 0, 8, 6));
  });

  it("the inspector's fields move it; another shape splits within the layer; the first part stays selected", () => {
    const shape = [...rect(12, 0, 4, 2), ...rect(12, 2, 1, 2)];
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6)), growing("pump", "pumpkin", shape)]));
    renderPlanner();
    select("bean");
    const left = within(icInspector("Bush Bean")).getByRole("textbox", { name: /^From left/ });
    fireEvent.change(left, { target: { value: "150" } });
    fireEvent.submit(left.closest("form")!);
    // Over the carrots (20–21): no obstacle for an intercrop.
    expect(icKeys("bean")).toEqual(rect(15, 0, 8, 6));
    select("pump");
    fireEvent.click(within(icInspector("Pumpkin")).getByRole("button", { name: en.planner.free.split }));
    expect(bedIntercrops(stored()).filter((p) => p.plantId === "pumpkin").map((p) => p.cells)).toEqual([rect(12, 0, 4, 2), rect(12, 2, 1, 2)]);
    expect(stored().plantings.map((p) => p.id)).toEqual(["corn", "ca"]);
    expect(planting("pump")).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelectorAll('[data-late-handles="pump"] [data-handle]')).toHaveLength(4);
  });

  it("one roving tab stop over main plantings, then intercrops", () => {
    seed(bed([growing("bean", "bean", rect(0, 0, 8, 6))]));
    renderPlanner();
    const order = [...document.querySelectorAll("[data-free-bed] [role=button][data-planting]")].map((el) => el.getAttribute("data-planting"));
    expect(order).toEqual(["corn", "ca", "bean"]);
    expect(planting("corn")).toHaveAttribute("tabindex", "0");
    expect(planting("bean")).toHaveAttribute("tabindex", "-1");
    fireEvent.click(planting("bean"));
    expect(planting("bean")).toHaveAttribute("tabindex", "0");
    expect(planting("corn")).toHaveAttribute("tabindex", "-1");
    // Enter on a focused intercrop selects it.
    fireEvent.click(within(icInspector("Bush Bean")).getByRole("button", { name: "Back to main crop" }));
    act(() => planting("bean").focus());
    fireEvent.keyDown(planting("bean"), { key: "Enter" });
    expect(planting("bean")).toHaveAttribute("aria-pressed", "true");
  });
});
