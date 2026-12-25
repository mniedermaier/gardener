import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import { useStore } from "@/store";
import type { SiteLineObject, SiteObject, SiteRectObject } from "@/types/site";
import { SITE_LIMITS } from "@/lib/site";
import { resizeCursor, rotateOffset } from "@/components/site/SiteHandles";
import {
  canvasSvg, en, object, objectNode, pointer, pot, renderAt, renderCounter, rootGroup, seedGarden, site, STAMP, stubBrowser,
} from "./siteTestUtils";

/** Direct manipulation on the map (docs/design/property-map.md §18 PR 3, component tests). */

const toasts: Array<{ message: string; type: string }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string) => toasts.push({ message, type }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { SiteMapPage } = await import("@/components/site/SiteMapPage");

beforeEach(() => {
  stubBrowser();
  toasts.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tick = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
const where = () => screen.getByTestId("location").textContent;
/** rAF in jsdom is a 16 ms timer: let queued frames (focus return, hover) run. */
const frames = () => tick(40);

const greenhouse = (id: string, x: number, y: number, extra: Partial<SiteRectObject> = {}): SiteObject =>
  ({ id, kind: "greenhouse", x, y, rotationDeg: 0, z: 250, widthCm: 300, heightCm: 200, updatedAt: STAMP, ...extra }) as SiteObject;
const line = (id: string, x: number, y: number, points: [number, number][], extra: Partial<SiteLineObject> = {}): SiteObject =>
  ({ id, kind: "path", x, y, rotationDeg: 0, z: 100, points, widthCm: 60, updatedAt: STAMP, ...extra }) as SiteObject;

/** The committed view from the root group's matrix (the svg is overscanned by 25 % of the 800 × 600 fallback box). */
function view() {
  const m = /matrix\(([^ ]+) 0 0 [^ ]+ ([^ ]+) ([^ )]+)\)/.exec(rootGroup().getAttribute("transform") ?? "")!;
  const s = Number(m[1]);
  return { s, tx: Number(m[2]) - 200, ty: Number(m[3]) - 150 };
}
/** World cm → client px (jsdom boxes sit at 0, 0). */
function client([x, y]: [number, number]): { x: number; y: number } {
  const v = view();
  return { x: x * v.s + v.tx, y: y * v.s + v.ty };
}
/** A test-only route controller: back / forward like the browser (and lib/native.ts on Android). */
function routeGrab() {
  const nav: { go: NavigateFunction } = { go: () => {} };
  function Grab() {
    nav.go = useNavigate();
    return null;
  }
  return { nav, Grab };
}
const handle = (name: string) => document.querySelector<SVGCircleElement>(`[data-site-handle="${name}"] circle[r="22"]`)!;
const vertexHandle = (i: number) => document.querySelector<SVGCircleElement>(`[data-site-handle="vertex"][data-index="${i}"] circle[r="22"]`)!;

/** A mouse drag of a handle (pointer events on the handle and the window, as a captured pointer delivers them). */
async function dragHandle(el: Element, from: { x: number; y: number }, to: { x: number; y: number }, opts: { up?: boolean } = {}) {
  act(() => { pointer("pointerdown", el, from); });
  for (let i = 1; i <= 4; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / 4, y: from.y + ((to.y - from.y) * i) / 4 };
    act(() => { pointer("pointermove", el, p); });
  }
  if (opts.up !== false) act(() => { pointer("pointerup", el, to); });
  await tick();
}

/** A click on the canvas background at a world point (Draw mode adds a vertex there). */
function tapAt(world: [number, number]) {
  const p = client(world);
  const svg = canvasSvg();
  act(() => { pointer("pointerdown", svg, p); });
  act(() => { pointer("pointerup", svg, p); });
}

async function startDraw(kind: "path" | "fence" | "irrigation") {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: en.site.add.button }));
  await user.click(screen.getByRole("menuitem", { name: en.site.kind[kind] }));
  return user;
}

describe("Draw mode", () => {
  it("three clicks and Done create one line with three points: one write, one undo entry, selected", async () => {
    seedGarden();
    const add = vi.spyOn(useStore.getState(), "addSiteObject");
    renderAt(<SiteMapPage />);
    const before = site().objects.length;
    const user = await startDraw("path");
    expect(where()).toBe("/map?mode=draw&kind=path");
    const bar = screen.getByRole("toolbar", { name: en.site.draw.toolbar });
    tapAt([1000, 1000]);
    tapAt([1300, 1000]);
    tapAt([1300, 1400]);
    expect(within(bar).getByText(/3 points/)).toBeInTheDocument();
    // Snapped to the 50 cm grid; nothing is stored before Done.
    expect(site().objects).toHaveLength(before);
    await user.click(within(bar).getByRole("button", { name: en.site.draw.done }));
    await tick();
    expect(add).toHaveBeenCalledTimes(1);
    const created = site().objects.filter((o) => o.kind === "path") as SiteLineObject[];
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ x: 1000, y: 1000, rotationDeg: 0, points: [[0, 0], [300, 0], [300, 400]], widthCm: 60 });
    expect(where()).toBe(`/map?sel=${created[0].id}`);
    expect(document.activeElement).toBe(objectNode(created[0].id));

    // One undo entry: Ctrl+Z removes the line, then there is nothing left to undo.
    act(() => { fireEvent.keyDown(document.body, { code: "KeyZ", key: "z", ctrlKey: true }); });
    expect(site().objects.some((o) => o.kind === "path")).toBe(false);
    expect(screen.getByRole("button", { name: en.planner.undo })).toBeDisabled();
  });

  it("Esc cancels: nothing is created, the mode is left with one back, the focus returns to Add", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    const before = structuredClone(site().objects);
    await startDraw("fence");
    tapAt([1000, 1000]);
    tapAt([1300, 1000]);
    act(() => { fireEvent.keyDown(canvasSvg(), { key: "Escape", code: "Escape" }); });
    await frames();
    expect(where()).toBe("/map");
    expect(site().objects).toEqual(before);
    expect(screen.queryByRole("toolbar", { name: en.site.draw.toolbar })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: en.site.add.button }));
  });

  it("Android back leaves Draw mode without creating an object; drawing again starts empty", async () => {
    seedGarden();
    let navigate: NavigateFunction = () => {};
    function Grab() {
      navigate = useNavigate();
      return null;
    }
    renderAt(<><SiteMapPage /><Grab /></>);
    const before = structuredClone(site().objects);
    await startDraw("path");
    tapAt([1000, 1000]);
    tapAt([1300, 1000]);
    expect(where()).toContain("mode=draw");
    // lib/native.ts calls history.back(): a POP to the entry before the mode.
    await act(async () => { await navigate(-1); });
    await tick();
    expect(where()).toBe("/map");
    expect(site().objects).toEqual(before);
    await startDraw("path");
    expect(within(screen.getByRole("toolbar", { name: en.site.draw.toolbar })).getByText(/0 points/)).toBeInTheDocument();
  });

  it("Back then Forward into Draw mode starts empty (the points belong to the visit that was left)", async () => {
    seedGarden();
    const { nav, Grab } = routeGrab();
    renderAt(<><SiteMapPage /><Grab /></>);
    await startDraw("path");
    tapAt([1000, 1000]);
    tapAt([1300, 1000]);
    await act(async () => { await nav.go(-1); });
    await tick();
    expect(where()).toBe("/map");
    await act(async () => { await nav.go(1); });
    await tick();
    expect(where()).toBe("/map?mode=draw&kind=path");
    expect(within(screen.getByRole("toolbar", { name: en.site.draw.toolbar })).getByText(/0 points/)).toBeInTheDocument();
    // Done needs two new points: the old ones are not drawn again.
    expect(screen.getByRole("button", { name: en.site.draw.done })).toBeDisabled();
  });

  it("Esc in a field (the search) does not cancel drawing; Esc elsewhere does", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    await startDraw("path");
    tapAt([1000, 1000]);
    const search = document.createElement("input");
    document.body.append(search);
    search.focus();
    act(() => { fireEvent.keyDown(search, { key: "Escape", code: "Escape" }); });
    await tick();
    expect(where()).toBe("/map?mode=draw&kind=path");
    expect(within(screen.getByRole("toolbar", { name: en.site.draw.toolbar })).getByText(/1 point/)).toBeInTheDocument();
    search.remove();
    act(() => { fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" }); });
    await tick();
    expect(where()).toBe("/map");
  });

  it("the Draw bar's tools are labelled on wider screens and icon-only (named) on phones", async () => {
    seedGarden();
    const r = renderAt(<SiteMapPage />);
    await startDraw("fence");
    const bar = screen.getByRole("toolbar", { name: en.site.draw.toolbar });
    for (const name of [en.site.draw.addPoint, en.site.draw.removePoint, en.site.draw.close]) {
      expect(within(bar).getByRole("button", { name })).toHaveTextContent(name);
    }
    r.unmount();
    stubBrowser({ wide: false });
    seedGarden();
    renderAt(<SiteMapPage />, "/map?mode=draw&kind=fence");
    const phoneBar = screen.getByRole("toolbar", { name: en.site.draw.toolbar });
    expect(within(phoneBar).getByRole("button", { name: en.site.draw.addPoint })).toHaveTextContent("");
  });

  it("Done announces the new line by its kind (per-kind strings, grammatical in every language)", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    const user = await startDraw("fence");
    tapAt([1000, 1000]);
    tapAt([1500, 1000]);
    await user.click(screen.getByRole("button", { name: en.site.draw.done }));
    await tick();
    expect(screen.getByText(en.site.draw.created.fence)).toBeInTheDocument();
  });

  it("the created messages are whole per-kind sentences, with the right gender (no interpolated kind names)", () => {
    const created = Object.fromEntries(["de", "en", "es", "fr", "sv"].map((l) => [l, JSON.parse(readFileSync(`public/locales/${l}/translation.json`, "utf8")).site.draw.created]));
    expect(created.es).toEqual({ path: "Camino añadido", irrigation: "Línea de riego añadida", fence: "Valla añadida" });
    expect(created.fr).toEqual({ path: "Allée ajoutée", irrigation: "Ligne d'irrigation ajoutée", fence: "Clôture ajoutée" });
    expect(created.sv.fence).toBe("Staket tillagt");
    for (const l of Object.values(created)) {
      expect(Object.keys(l)).toEqual(["path", "irrigation", "fence"]);
      expect(Object.values(l).join()).not.toMatch(/\{\{|\(e\)/);
    }
  });

  it("a fence closes when a click lands within 20 px of its first point", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    await startDraw("fence");
    tapAt([1000, 1000]);
    tapAt([1500, 1000]);
    tapAt([1500, 1500]);
    const first = client([1000, 1000]);
    const svg = canvasSvg();
    act(() => { pointer("pointerdown", svg, { x: first.x + 5, y: first.y + 4 }); });
    act(() => { pointer("pointerup", svg, { x: first.x + 5, y: first.y + 4 }); });
    await tick();
    const fence = site().objects.find((o) => o.kind === "fence") as SiteLineObject;
    expect(fence).toMatchObject({ closed: true, points: [[0, 0], [500, 0], [500, 500]] });
  });

  it("by keyboard: Add point at the centre twice, then Enter, draws a line through the view centre", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    const user = await startDraw("irrigation");
    const bar = screen.getByRole("toolbar", { name: en.site.draw.toolbar });
    const addPoint = within(bar).getByRole("button", { name: en.site.draw.addPoint });
    await user.click(addPoint);
    // Pan by keyboard (arrows on the canvas), then the second point.
    act(() => canvasSvg().focus());
    await user.keyboard("{ArrowRight}{ArrowRight}");
    await user.click(addPoint);
    act(() => canvasSvg().focus());
    await user.keyboard("{Enter}");
    await tick();
    const hose = site().objects.find((o) => o.kind === "irrigation") as SiteLineObject;
    expect(hose.points).toHaveLength(2);
    expect(hose.points[1][0]).toBeGreaterThan(0);
    expect(hose.widthCm).toBe(2);
  });

  it("two quick clicks in Draw mode are two points, not a zoom", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    await startDraw("path");
    const t0 = rootGroup().getAttribute("transform");
    const svg = canvasSvg();
    for (const x of [300, 310]) {
      act(() => { pointer("pointerdown", svg, { x, y: 300, pointerType: "touch" }); });
      act(() => { pointer("pointerup", svg, { x, y: 300, pointerType: "touch" }); });
    }
    fireEvent.dblClick(svg, { clientX: 310, clientY: 300 });
    expect(rootGroup().getAttribute("transform")).toBe(t0);
  });

  it("Add › line kinds are disabled at the point cap", async () => {
    const lines = Array.from({ length: 20 }, (_, k) => line(`l${k}`, 0, 3000 + k * 100, Array.from({ length: SITE_LIMITS.points / 20 }, (_, i) => [i * 10, 0] as [number, number])));
    seedGarden({ objects: lines });
    renderAt(<SiteMapPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.site.add.button }));
    expect(screen.getByRole("menuitem", { name: en.site.kind.path })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: en.site.kind.pot })).not.toBeDisabled();
  });
});

describe("handles", () => {
  it("the rotation handle turns a greenhouse to 30° about its centre: no pan, one write, one undo entry", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    const move = vi.spyOn(useStore.getState(), "moveSiteObjects");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const t0 = rootGroup().getAttribute("transform");
    const capture = vi.mocked(Element.prototype.setPointerCapture);
    capture.mockClear();
    const centre: [number, number] = [1150, 1100];
    const a = (31 * Math.PI) / 180;
    const el = handle("rotate");
    const from = client([1150, 900]);
    await dragHandle(el, from, client([centre[0] + Math.sin(a) * 400, centre[1] - Math.cos(a) * 400]));
    expect(object("gh").rotationDeg).toBe(30);
    expect(move).toHaveBeenCalledTimes(1);
    // Turned in place: the centre stays.
    const o = object("gh");
    const r = (30 * Math.PI) / 180;
    const cx = o.x + 150 * Math.cos(r) - 100 * Math.sin(r);
    const cy = o.y + 150 * Math.sin(r) + 100 * Math.cos(r);
    expect(Math.hypot(cx - centre[0], cy - centre[1])).toBeLessThan(0.2);
    expect(rootGroup().getAttribute("transform")).toBe(t0);
    // The handle captured its own pointer; the viewport (on the svg) did not.
    expect(capture.mock.contexts.some((c) => c === canvasSvg())).toBe(false);
    expect(screen.getByLabelText(new RegExp(`^${en.site.inspector.rotation}`))).toHaveValue("30");

    act(() => { fireEvent.keyDown(document.body, { code: "KeyZ", key: "z", ctrlKey: true }); });
    expect(object("gh")).toMatchObject({ rotationDeg: 0, x: 1000, y: 1000 });
  });

  it("Alt turns freely, at 0.1°", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const a = (37 * Math.PI) / 180;
    const el = handle("rotate");
    act(() => { pointer("pointerdown", el, client([1150, 900])); });
    act(() => { el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "mouse", altKey: true, ...(() => { const p = client([1150 + Math.sin(a) * 400, 1100 - Math.cos(a) * 400]); return { clientX: p.x, clientY: p.y }; })() })); });
    act(() => { pointer("pointerup", el, client([1150 + Math.sin(a) * 400, 1100 - Math.cos(a) * 400])); });
    expect(object("gh").rotationDeg).toBeCloseTo(37, 0);
  });

  it("a corner handle resizes; the opposite corner stays; Esc mid-drag cancels without a write", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    await dragHandle(handle("resize-se"), client([1300, 1200]), client([1520, 1390]));
    expect(object("gh")).toMatchObject({ x: 1000, y: 1000, widthCm: 500, heightCm: 400 });
    expect(update).toHaveBeenCalledTimes(1);

    await dragHandle(handle("resize-nw"), client([1000, 1000]), client([800, 700]), { up: false });
    act(() => { fireEvent.keyDown(window, { key: "Escape", code: "Escape" }); });
    act(() => { pointer("pointerup", handle("resize-nw"), client([800, 700])); });
    expect(object("gh")).toMatchObject({ x: 1000, y: 1000, widthCm: 500, heightCm: 400 });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("Shift on a corner keeps the proportions", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const el = handle("resize-se");
    const from = client([1300, 1200]);
    const to = client([1900, 1250]);
    act(() => { pointer("pointerdown", el, from); });
    act(() => { el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "mouse", shiftKey: true, clientX: to.x, clientY: to.y })); });
    act(() => { pointer("pointerup", el, to); });
    const o = object("gh") as SiteRectObject;
    expect(o.widthCm / o.heightCm).toBeCloseTo(1.5, 2);
    expect(o.widthCm).toBeGreaterThan(300);
  });

  it("a second finger cancels a handle drag (no write) and the gesture pinches the map", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const el = handle("resize-se");
    const p = client([1300, 1200]);
    act(() => { pointer("pointerdown", el, { ...p, pointerType: "touch" }); });
    act(() => { pointer("pointermove", el, { x: p.x + 30, y: p.y + 30, pointerType: "touch" }); });
    const svg = canvasSvg();
    act(() => { pointer("pointerdown", svg, { id: 2, x: 100, y: 100, pointerType: "touch" }); });
    act(() => { pointer("pointermove", svg, { id: 2, x: 60, y: 60, pointerType: "touch" }); });
    act(() => { pointer("pointermove", el, { x: p.x + 60, y: p.y + 60, pointerType: "touch" }); });
    act(() => { pointer("pointerup", el, { x: p.x + 60, y: p.y + 60, pointerType: "touch" }); });
    act(() => { pointer("pointerup", svg, { id: 2, x: 60, y: 60, pointerType: "touch" }); });
    await tick();
    expect(update).not.toHaveBeenCalled();
    expect(object("gh")).toMatchObject({ widthCm: 300, heightCm: 200 });
  });

  it("a finger already on the map: a second one landing on a handle pinches, it does not resize", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const t0 = rootGroup().getAttribute("transform");
    const svg = canvasSvg();
    act(() => { pointer("pointerdown", svg, { id: 2, x: 50, y: 50, pointerType: "touch" }); });
    const el = handle("resize-se");
    const p = client([1300, 1200]);
    act(() => { pointer("pointerdown", el, { id: 1, ...p, pointerType: "touch" }); });
    for (let i = 1; i <= 4; i++) act(() => { pointer("pointermove", el, { id: 1, x: p.x + i * 40, y: p.y - i * 40, pointerType: "touch" }); });
    act(() => { pointer("pointerup", el, { id: 1, x: p.x + 160, y: p.y - 160, pointerType: "touch" }); });
    act(() => { pointer("pointerup", svg, { id: 2, x: 50, y: 50, pointerType: "touch" }); });
    await tick();
    expect(update).not.toHaveBeenCalled();
    expect(object("gh")).toMatchObject({ widthCm: 300, heightCm: 200 });
    // It was a pinch of the map.
    expect(rootGroup().getAttribute("transform")).not.toBe(t0);
  });

  it("a deselection mid-gesture (Back) ends the handle gesture without a write", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    const { nav, Grab } = routeGrab();
    renderAt(<><SiteMapPage /><Grab /></>);
    fireEvent.click(objectNode("gh"));
    await tick();
    const el = handle("resize-se");
    await dragHandle(el, client([1300, 1200]), client([1600, 1500]), { up: false });
    await act(async () => { await nav.go(-1); });
    await tick();
    expect(where()).toBe("/map");
    expect(document.querySelector("[data-site-handles]")).toBeNull();
    act(() => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 900 })); });
    await tick();
    expect(update).not.toHaveBeenCalled();
    expect(object("gh")).toMatchObject({ widthCm: 300, heightCm: 200 });
  });

  it("a touch long press on a vertex opens its menu, without a write", async () => {
    seedGarden({ objects: [line("l", 1000, 1000, [[0, 0], [1000, 0], [1000, 1000]])] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    const el = vertexHandle(1);
    const p = client([2000, 1000]);
    act(() => { pointer("pointerdown", el, { ...p, pointerType: "touch" }); });
    await tick(300);
    expect(document.querySelector("[data-site-vertex-menu]")).toBeNull();
    await tick(300);
    const menu = document.querySelector<HTMLElement>("[data-site-vertex-menu]")!;
    expect(menu).toHaveAccessibleName("Point 2");
    act(() => { pointer("pointerup", el, { ...p, pointerType: "touch" }); });
    expect(update).not.toHaveBeenCalled();
    expect(document.querySelector("[data-site-vertex-menu]")).not.toBeNull();
  });

  it("closing the vertex menu with Esc puts the focus back on the line", async () => {
    seedGarden({ objects: [line("l", 1000, 1000, [[0, 0], [1000, 0], [1000, 1000]])] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    fireEvent.contextMenu(vertexHandle(1), { clientX: 300, clientY: 300 });
    const menu = document.querySelector<HTMLElement>("[data-site-vertex-menu]")!;
    expect(menu.contains(document.activeElement)).toBe(true);
    const focus = vi.spyOn(objectNode("l"), "focus");
    act(() => { fireEvent.keyDown(document.activeElement!, { key: "Escape", code: "Escape" }); });
    expect(document.querySelector("[data-site-vertex-menu]")).toBeNull();
    expect(document.activeElement).toBe(objectNode("l"));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("opening the vertex menu does not re-render the handles (stable callbacks keep the memo)", async () => {
    const counter = renderCounter();
    seedGarden({ objects: [line("l", 1000, 1000, [[0, 0], [1000, 0], [1000, 1000]])] });
    renderAt(<SiteMapPage />, "/map", counter.probe);
    fireEvent.click(objectNode("l"));
    await tick();
    counter.reset();
    fireEvent.contextMenu(vertexHandle(1), { clientX: 300, clientY: 300 });
    await tick();
    expect(document.querySelector("[data-site-vertex-menu]")).not.toBeNull();
    expect(counter.handles).toEqual([]);
  });

  it("a selected line shows its frame; a tap on its knob over another object selects that object, a drag still turns the line", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 500, { widthCm: 1000, heightCm: 1460 }), line("l", 1000, 2000, [[0, 0], [1000, 0]])] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    expect(document.querySelector("[data-site-line-frame]")).not.toBeNull();
    // The knob: 36 px above the frame's top (the line's top edge, y = 2000 − 30).
    const knob = client([1500, 1970]);
    knob.y -= 36;
    const el = handle("rotate");
    act(() => { pointer("pointerdown", el, knob); });
    act(() => { pointer("pointerup", el, knob); });
    await tick();
    expect(where()).toBe("/map?sel=gh");

    fireEvent.click(objectNode("l"));
    await dragHandle(handle("rotate"), knob, client([2500, 2000]));
    expect(where()).toBe("/map?sel=l");
    expect(object("l").rotationDeg).toBe(90);
  });

  it("a tap on a corner target over a neighbour selects the neighbour; on the object's own edge it keeps it; a drag still resizes", async () => {
    // A shed below the greenhouse's corner (lower z): a tap on the greenhouse's own edge must not pick it.
    const shed = { ...greenhouse("shed", 1200, 1100), kind: "building", z: 200 } as SiteObject;
    seedGarden({ objects: [shed, greenhouse("gh", 1000, 1000), pot("p", 1350, 1250)] });
    const update = vi.spyOn(useStore.getState(), "updateSiteObject");
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    // Inside the greenhouse, near its SE corner (the target's inner part): the selection stays.
    const inner = client([1298, 1198]);
    act(() => { pointer("pointerdown", handle("resize-se"), inner); });
    act(() => { pointer("pointerup", handle("resize-se"), inner); });
    await tick();
    expect(where()).toBe("/map?sel=gh");
    // Just past the corner, on the pot (still inside the outward target).
    const onPot = client([1350, 1250]);
    act(() => { pointer("pointerdown", handle("resize-se"), onPot); });
    act(() => { pointer("pointerup", handle("resize-se"), onPot); });
    await tick();
    expect(where()).toBe("/map?sel=p");
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(objectNode("gh"));
    await dragHandle(handle("resize-se"), client([1300, 1200]), client([1520, 1390]));
    expect(where()).toBe("/map?sel=gh");
    expect(object("gh")).toMatchObject({ widthCm: 500, heightCm: 400 });
  });

  it("a tap on the radius target over a neighbour selects the neighbour", async () => {
    seedGarden({ objects: [{ id: "t", kind: "tree", x: 1000, y: 1000, rotationDeg: 0, z: 400, diameterCm: 300, updatedAt: STAMP } as SiteObject, pot("p", 1180, 1000)] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("t"));
    const at = client([1180, 1000]);
    act(() => { pointer("pointerdown", handle("radius"), at); });
    act(() => { pointer("pointerup", handle("radius"), at); });
    await tick();
    expect(where()).toBe("/map?sel=p");
  });

  it("a tap on the knob over nothing keeps the selection", async () => {
    seedGarden({ objects: [line("l", 1000, 2000, [[0, 0], [1000, 0]])] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    const knob = client([1500, 1970]);
    knob.y -= 36;
    act(() => { pointer("pointerdown", handle("rotate"), knob); });
    act(() => { pointer("pointerup", handle("rotate"), knob); });
    await tick();
    expect(where()).toBe("/map?sel=l");
  });

  it("corner targets sit outside the corners, so a small object's body stays free; the knob clears them", () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000, { widthCm: 40, heightCm: 40 })] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    for (const [corner, sx, sy] of [["nw", -1, -1], ["ne", 1, -1], ["se", 1, 1], ["sw", -1, 1]] as const) {
      const hit = handle(`resize-${corner}`);
      expect([Number(hit.getAttribute("cx")), Number(hit.getAttribute("cy"))]).toEqual([sx * 14, sy * 14]);
    }
    // The knob hangs higher above a narrow rect than the usual 36 px.
    const w = 40 * view().s;
    const knobGroup = document.querySelector('[data-site-handle="rotate"] > g')!;
    expect(knobGroup.getAttribute("transform")).toBe(`translate(0 ${-rotateOffset(w)})`);
    expect(rotateOffset(w)).toBeGreaterThan(36);
  });

  it("corner cursors follow the rotation", () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000, { rotationDeg: 90 })] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    // se points down-right unrotated (nwse); turned by 90° it points down-left.
    expect(handle("resize-se").style.cursor).toBe("nesw-resize");
    expect(handle("resize-ne").style.cursor).toBe("nwse-resize");
    expect(resizeCursor(45)).toBe("nwse-resize");
    expect(resizeCursor(0)).toBe("ew-resize");
    expect(resizeCursor(-90)).toBe("ns-resize");
    expect(resizeCursor(135 + 360)).toBe("nesw-resize");
  });

  it("a touch on a handle never pans the map, and a tap on it does not deselect", async () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000)] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("gh"));
    const t0 = rootGroup().getAttribute("transform");
    const el = handle("rotate");
    const from = client([1150, 900]);
    act(() => { pointer("pointerdown", el, { ...from, pointerType: "touch" }); });
    for (let i = 1; i <= 4; i++) act(() => { pointer("pointermove", el, { x: from.x + i * 40, y: from.y, pointerType: "touch" }); });
    act(() => { pointer("pointerup", el, { x: from.x + 160, y: from.y, pointerType: "touch" }); });
    await tick();
    expect(rootGroup().getAttribute("transform")).toBe(t0);
    expect(object("gh").rotationDeg).not.toBe(0);
    expect(where()).toBe("/map?sel=gh");
  });

  it("a handle drag re-renders the selected object's node only, and no bed contents", async () => {
    const counter = renderCounter();
    seedGarden({ objects: [greenhouse("gh", 1000, 1000), pot("p1", 600, 100), pot("p2", 800, 100)] });
    renderAt(<SiteMapPage />, "/map", counter.probe);
    fireEvent.click(objectNode("gh"));
    await tick();
    counter.reset();
    await dragHandle(handle("resize-se"), client([1300, 1200]), client([1600, 1500]), { up: false });
    expect([...new Set(counter.nodes)]).toEqual(["gh"]);
    expect(counter.counts.bedContents).toBe(0);
    act(() => { pointer("pointerup", handle("resize-se"), client([1600, 1500])); });
  });

  it("the radius handle sets a tree's crown", async () => {
    seedGarden({ objects: [{ id: "t", kind: "tree", x: 1000, y: 1000, rotationDeg: 0, z: 400, diameterCm: 300, updatedAt: STAMP } as SiteObject] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("t"));
    await dragHandle(handle("radius"), client([1150, 1000]), client([1260, 1000]));
    expect(object("t")).toMatchObject({ diameterCm: 500 });
  });

  it("beds rotate but have no resize handles; locked objects have none", () => {
    seedGarden({ objects: [greenhouse("gh", 1000, 1000, { locked: true })] });
    renderAt(<SiteMapPage />);
    const bed = site().objects.find((o) => o.kind === "bed")!;
    fireEvent.click(objectNode(bed.id));
    expect(handle("rotate")).toBeTruthy();
    expect(document.querySelector('[data-site-handle^="resize"]')).toBeNull();
    fireEvent.click(objectNode("gh"));
    expect(document.querySelector("[data-site-handles]")).toBeNull();
  });

  it("vertices: drag one (snapped), tap a midpoint '+' to insert one, each one write and one undo entry", async () => {
    seedGarden({ objects: [line("l", 1000, 1000, [[0, 0], [1000, 0], [1000, 1000]])] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    await dragHandle(vertexHandle(1), client([2000, 1000]), client([2108, 1190]));
    expect((object("l") as SiteLineObject).points).toEqual([[0, 0], [1100, 200], [1000, 1000]]);

    const mid = document.querySelector<SVGCircleElement>('[data-site-handle="insert"] circle[r="22"]')!;
    act(() => { pointer("pointerdown", mid, client([1550, 1100])); });
    act(() => { pointer("pointerup", mid, client([1550, 1100])); });
    expect((object("l") as SiteLineObject).points).toEqual([[0, 0], [550, 100], [1100, 200], [1000, 1000]]);
    act(() => { fireEvent.keyDown(document.body, { code: "KeyZ", key: "z", ctrlKey: true }); });
    expect((object("l") as SiteLineObject).points).toHaveLength(3);
  });

  it("at 5,000 points Insert point is disabled (canvas and details) while Delete point works", async () => {
    // The selected line has 10 points (a short point list to render); ten others fill the site to exactly 5,000.
    const others = Array.from({ length: 10 }, (_, k) => line(`o${k}`, 0, 3000 + k * 100, Array.from({ length: (SITE_LIMITS.points - 10) / 10 }, (_, i) => [i * 10, 0] as [number, number])));
    const lines = [line("l0", 1000, 1000, [[0, 0], [1000, 0], [1000, 1000], ...Array.from({ length: 7 }, (_, i) => [1000, 1100 + i * 100] as [number, number])]), ...others];
    seedGarden({ objects: lines });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l0"));
    // No midpoint "+" on the plan.
    expect(document.querySelector('[data-site-handle="insert"]')).toBeNull();
    // The details: every Insert point button disabled, with the cap named.
    const panel = document.querySelector<HTMLElement>("[data-site-inspector]")!;
    const inserts = () => within(panel).getAllByRole("button", { name: /^Insert point after point/ }) as HTMLButtonElement[];
    expect(inserts().every((b) => b.disabled)).toBe(true);
    expect(within(panel).getByText(en.site.limit.points)).toBeInTheDocument();

    // The vertex menu (right-click): Insert point disabled with the cap, Delete point works.
    fireEvent.contextMenu(vertexHandle(1), { clientX: 300, clientY: 300 });
    const menu = document.querySelector<HTMLElement>("[data-site-vertex-menu]")!;
    expect(menu).toHaveAccessibleName("Point 2");
    expect(within(menu).getByRole("button", { name: en.site.handles.insertPoint })).toBeDisabled();
    expect(within(menu).getByText(en.site.limit.points)).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("button", { name: en.site.handles.deletePoint }));
    expect((object("l0") as SiteLineObject).points).toHaveLength(9);
    expect((object("l0") as SiteLineObject).points[1]).toEqual([1000, 1000]);
    // One point of room again.
    expect(inserts().some((b) => !b.disabled)).toBe(true);

    // Delete point in the details, saved.
    await userEvent.click(within(panel).getByRole("button", { name: "Delete point 1" }));
    await userEvent.click(within(panel).getByRole("button", { name: en.common.save }));
    expect((object("l0") as SiteLineObject).points).toHaveLength(8);
  });

  it("the details' point list moves a vertex by numbers (the keyboard equivalent of dragging it)", async () => {
    seedGarden({ objects: [line("l", 1000, 1000, [[0, 0], [1000, 0]])] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("l"));
    const user = userEvent.setup();
    const point2 = screen.getByRole("group", { name: "Point 2" });
    const x = within(point2).getByLabelText(new RegExp(`^${en.site.inspector.x}`));
    await user.clear(x);
    await user.type(x, "25");
    await user.click(screen.getByRole("button", { name: en.common.save }));
    const l = object("l") as SiteLineObject;
    expect(l.x).toBe(1000);
    expect(l.points[1]).toEqual([1500, 0]);
  });
});

describe("snapping", () => {
  it("a mouse drag snaps to another object's edge and shows a guide", async () => {
    seedGarden({ objects: [pot("a", 1000, 1000), pot("b", 1500, 1300)] });
    renderAt(<SiteMapPage />);
    // b's left edge (1480) should snap to a's left edge (980) when dragged within 8 px of it.
    const node = objectNode("b");
    const start = client([1500, 1300]);
    const v = view();
    const dx = (-497) * v.s;
    fireEvent.mouseDown(node, { clientX: start.x, clientY: start.y, button: 0 });
    for (let i = 1; i <= 5; i++) fireEvent.mouseMove(document, { clientX: start.x + (dx * i) / 5, clientY: start.y });
    await tick();
    expect(document.querySelector("[data-site-guides] line")).not.toBeNull();
    fireEvent.mouseUp(document, { clientX: start.x + dx, clientY: start.y });
    await tick(60);
    expect(object("b").x).toBe(1000);
    expect(document.querySelector("[data-site-guides]")).toBeNull();
  });

  it("the grid step menu offers the presets of the unit system; a change is one undo entry", async () => {
    seedGarden();
    renderAt(<SiteMapPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Grid step/ }));
    const items = screen.getAllByRole("menuitemradio").map((el) => [el.textContent?.replace(/\u00a0/g, " "), el.getAttribute("aria-checked")]);
    expect(items).toEqual([["10 cm", "false"], ["50 cm", "true"], ["1 m", "false"]]);
    await user.click(screen.getAllByRole("menuitemradio")[2]);
    expect(site().snapStepCm).toBe(100);
    act(() => { fireEvent.keyDown(document.body, { code: "KeyZ", key: "z", ctrlKey: true }); });
    expect(site().snapStepCm).toBe(50);
  });

  it("a new map in imperial starts on 1 ft, checked; the presets read 6 in, 1 ft, 3 ft", async () => {
    seedGarden({ imperial: true });
    renderAt(<SiteMapPage />);
    expect(site().snapStepCm).toBe(30.48);
    expect(screen.getByRole("button", { name: /^Grid step/ }).getAttribute("aria-label")).toMatch(/1\u00a0?\s?ft/);
    await userEvent.click(screen.getByRole("button", { name: /^Grid step/ }));
    expect(screen.getAllByRole("menuitemradio").map((r) => r.textContent?.replace(/\u00a0/g, " "))).toEqual(["6 in", "1 ft", "3 ft"]);
    expect(screen.getAllByRole("menuitemradio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
  });

  it("imperial presets are 6 in, 1 ft and 3 ft; a step from metric (50 cm) is listed too, checked, and not rewritten", async () => {
    // A map made in metric (50 cm), then the unit system switched to imperial.
    seedGarden();
    useStore.setState({ unitSystem: "imperial" });
    renderAt(<SiteMapPage />);
    expect(site().snapStepCm).toBe(50);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Grid step/ }));
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true", "false"]);
    expect(radios).toHaveLength(4);
    await user.click(radios[3]);
    expect(site().snapStepCm).toBe(91.44);
    // Now on a preset: the extra entry is gone.
    await user.click(screen.getByRole("button", { name: /^Grid step/ }));
    expect(screen.getAllByRole("menuitemradio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
  });

  it("with snap off, or Alt held, a drag does not snap to edges and shows no guide", async () => {
    for (const how of ["off", "alt"] as const) {
      seedGarden({ objects: [pot("a", 1000, 1000), pot("b", 1500, 1300)] });
      if (how === "off") useStore.getState().updateSiteSettings(useStore.getState().gardens[0].id, { snap: false });
      const r = renderAt(<SiteMapPage />);
      const node = objectNode("b");
      const start = client([1500, 1300]);
      const dx = -497 * view().s;
      fireEvent.mouseDown(node, { clientX: start.x, clientY: start.y, button: 0, altKey: how === "alt" });
      for (let i = 1; i <= 5; i++) fireEvent.mouseMove(document, { clientX: start.x + (dx * i) / 5, clientY: start.y, altKey: how === "alt" });
      await tick();
      expect(document.querySelector("[data-site-guides]")).toBeNull();
      fireEvent.mouseUp(document, { clientX: start.x + dx, clientY: start.y });
      await tick(60);
      expect(Math.abs(object("b").x - 1003)).toBeLessThanOrEqual(1);
      r.unmount();
    }
  });
});
