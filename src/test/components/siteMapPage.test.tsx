import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useStore } from "@/store";
import { createFormatter } from "@/lib/format";
import { bedObjectId, SITE_LIMITS } from "@/lib/site";
import {
  canvasSvg, en, object, objectNode, pointer, pot, renderAt, rootGroup, seedGarden, site, stubBrowser,
} from "./siteTestUtils";

/** The map page (docs/design/property-map.md §18 PR 2, component tests). */

const toasts: Array<{ message: string; type: string }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string) => toasts.push({ message, type }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

// Counts the inspector's text-size checks (the store's own calls go through the module's internal reference).
const byteCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/site", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/site")>();
  return { ...m, siteByteSize: (s: Parameters<typeof m.siteByteSize>[0]) => { byteCalls.n++; return m.siteByteSize(s); } };
});

const { SiteMapPage } = await import("@/components/site/SiteMapPage");

beforeEach(() => {
  stubBrowser();
  toasts.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** dnd-kit attaches some listeners a tick late and removes others 50 ms after a drag. */
const tick = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));

const keyOn = (el: Element, code: string, key = code, extra: Partial<KeyboardEventInit> = {}) =>
  act(() => { fireEvent.keyDown(el, { code, key, ...extra }); });

const statusSays = (text: string) => screen.getAllByRole("status").some((el) => el.textContent?.includes(text));

describe("empty state", () => {
  it("Create map makes a map with every bed placed", async () => {
    seedGarden({ map: false });
    renderAt(<SiteMapPage />);
    await userEvent.click(screen.getByRole("button", { name: en.site.empty.create }));
    const g = useStore.getState().gardens[0];
    expect(g.site?.objects.filter((o) => o.kind === "bed")).toHaveLength(2);
    expect(objectNode(bedObjectId(g.beds[0].id))).toBeInTheDocument();
  });
});

describe("accessible names", () => {
  it("a bed carries its formatted size and the plant count plural; objects are a 'map object'", () => {
    const { b1 } = seedGarden();
    renderAt(<SiteMapPage />);
    const fmt = createFormatter("en", { unitSystem: "metric", currency: "EUR" });
    const node = objectNode(bedObjectId(b1));
    const label = node.getAttribute("aria-label")!;
    expect(label).toContain("Tomatoes");
    expect(label).toContain(fmt.formatDimensions(120, 240));
    expect(label).toContain("2 plants");
    expect(node.getAttribute("aria-roledescription")).toBe(en.site.a11y.objectRole);
  });
});

describe("tab stops", () => {
  it("20 objects: only the background and one roving object are tab stops; the zoom controls are 3 tabs after the toolbar", async () => {
    seedGarden({ objects: Array.from({ length: 18 }, (_, i) => pot(`p${i}`, 600 + (i % 6) * 100, 100 + Math.floor(i / 6) * 100)) });
    renderAt(<SiteMapPage />);
    const canvas = document.querySelector("[data-site-canvas]")!;
    expect(canvas.querySelectorAll("[data-site-object]")).toHaveLength(20);
    const stops = canvas.querySelectorAll('svg[tabindex="0"], svg [tabindex="0"]');
    expect(stops).toHaveLength(2);
    expect(stops[0]).toBe(canvasSvg());

    const toolbar = screen.getByRole("toolbar", { name: en.site.toolbar });
    const items = within(toolbar).getAllByRole("button").filter((b) => !(b as HTMLButtonElement).disabled);
    act(() => items.at(-1)!.focus());
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(canvasSvg());
    await user.tab();
    expect(document.activeElement?.getAttribute("data-site-object")).toBeTruthy();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: en.site.zoomIn }));
  });
});

describe("keyboard", () => {
  it("Space picks up, ArrowRight × 3 moves by 3 snap steps, Space drops: one store write, one undo entry", async () => {
    const { b1 } = seedGarden();
    const move = vi.spyOn(useStore.getState(), "moveSiteObjects");
    renderAt(<SiteMapPage />);
    const id = bedObjectId(b1);
    const before = object(id);
    const step = site().snapStepCm;
    const node = objectNode(id);
    act(() => node.focus());
    keyOn(node, "Space", " ");
    await tick();
    for (let i = 0; i < 3; i++) keyOn(node, "ArrowRight");
    keyOn(node, "Space", " ");
    await tick(60);
    expect(object(id).x).toBe(before.x + 3 * step);
    expect(object(id).y).toBe(before.y);
    expect(move).toHaveBeenCalledTimes(1);

    // One undo entry: Ctrl+Z puts it back, and then there is nothing left to undo.
    keyOn(document.body, "KeyZ", "z", { ctrlKey: true });
    expect(object(id).x).toBe(before.x);
    expect(screen.getByRole("button", { name: en.planner.undo })).toBeDisabled();
  });

  it("R rotates by 15° about the centre, Shift+R back", () => {
    const { b1 } = seedGarden();
    renderAt(<SiteMapPage />);
    const id = bedObjectId(b1);
    act(() => objectNode(id).focus());
    keyOn(objectNode(id), "KeyR", "r");
    expect(object(id).rotationDeg).toBe(15);
    keyOn(objectNode(id), "KeyR", "R", { shiftKey: true });
    expect(object(id).rotationDeg).toBe(0);
  });

  it("undo after a sync adopt does nothing and says so", () => {
    const { b1 } = seedGarden();
    renderAt(<SiteMapPage />);
    const id = bedObjectId(b1);
    act(() => objectNode(id).focus());
    keyOn(objectNode(id), "KeyR", "r");
    act(() => useStore.setState({ syncEpoch: 1 }));
    keyOn(document.body, "KeyZ", "z", { ctrlKey: true });
    expect(object(id).rotationDeg).toBe(15);
    expect(toasts).toContainEqual({ message: en.planner.undoStale, type: "warning" });
  });

  it("roving focus pans instead of scrolling: focus({ preventScroll }), no scroll offsets, the object comes into view", () => {
    stubBrowser({ reducedMotion: true });
    seedGarden({ objects: [pot("near", 100, 100), pot("far", 1400, 100)] });
    renderAt(<SiteMapPage />);
    const focus = vi.spyOn(SVGElement.prototype, "focus");
    // Zoom in so "far" is off screen.
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: en.site.zoomIn }));
    act(() => objectNode("near").focus());
    const box = document.querySelector<HTMLElement>("[data-site-canvas]")!;
    const t0 = rootGroup().getAttribute("transform");
    for (let i = 0; i < 4 && document.activeElement !== objectNode("far"); i++) keyOn(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(objectNode("far"));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(box.scrollTop).toBe(0);
    expect(box.scrollLeft).toBe(0);
    // Reduced motion: the pan is applied at once.
    expect(rootGroup().getAttribute("transform")).not.toBe(t0);
  });

  it("an object already in view does not pan", () => {
    stubBrowser({ reducedMotion: true });
    seedGarden({ objects: [pot("near", 100, 100), pot("next", 300, 100)] });
    renderAt(<SiteMapPage />);
    act(() => objectNode("near").focus());
    const t0 = rootGroup().getAttribute("transform");
    keyOn(objectNode("near"), "ArrowRight");
    expect(document.activeElement).not.toBe(objectNode("near"));
    expect(document.activeElement?.getAttribute("data-site-object")).toBeTruthy();
    expect(rootGroup().getAttribute("transform")).toBe(t0);
  });
});

describe("mouse", () => {
  it("a mouse drag on an object moves it while the pan handler is attached; on the background the same gesture pans", async () => {
    const { b1 } = seedGarden();
    const move = vi.spyOn(useStore.getState(), "moveSiteObjects");
    renderAt(<SiteMapPage />);
    const id = bedObjectId(b1);
    const before = object(id);
    const capture = vi.mocked(Element.prototype.setPointerCapture);
    capture.mockClear();
    const node = objectNode(id);
    const t0 = rootGroup().getAttribute("transform");

    const down = pointer("pointerdown", node, { x: 100, y: 100 });
    fireEvent.mouseDown(node, { clientX: 100, clientY: 100, button: 0 });
    for (let x = 105; x <= 120; x += 5) {
      pointer("pointermove", node, { x, y: 100 });
      fireEvent.mouseMove(document, { clientX: x, clientY: 100 });
    }
    pointer("pointerup", node, { x: 120, y: 100 });
    fireEvent.mouseUp(document, { clientX: 120, clientY: 100 });
    await tick();

    expect(down.defaultPrevented).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledTimes(1);
    expect(object(id).x).not.toBe(before.x);
    expect(rootGroup().getAttribute("transform")).toBe(t0);

    // The same gesture on the background pans the view.
    const svg = canvasSvg();
    pointer("pointerdown", svg, { x: 700, y: 500 });
    for (let x = 690; x >= 640; x -= 10) pointer("pointermove", svg, { x, y: 500 });
    pointer("pointerup", svg, { x: 640, y: 500 });
    await tick(60);
    expect(capture).toHaveBeenCalled();
    expect(rootGroup().getAttribute("transform")).not.toBe(t0);
    expect(move).toHaveBeenCalledTimes(1);
  });
});

describe("selection and back", () => {
  it("selecting pushes ?sel= and opens the inspector; Esc goes back, closes it and stays on /map", () => {
    seedGarden({ objects: [pot("p1", 600, 100)] });
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("p1"));
    expect(screen.getByTestId("location")).toHaveTextContent("/map?sel=p1");
    expect(document.querySelector("[data-site-inspector]")).toBeInTheDocument();
    keyOn(objectNode("p1"), "Escape");
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/map$/);
    expect(document.querySelector("[data-site-inspector]")).toBeNull();
  });
});

describe("inspector", () => {
  it("list view: editing X in imperial stores centimetres", async () => {
    seedGarden({ objects: [pot("p1", 600, 100)], imperial: true });
    renderAt(<SiteMapPage />, "/map?view=list");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: `Actions for “${en.site.kind.pot}”` }));
    await user.click(screen.getByRole("menuitem", { name: en.common.edit }));
    const x = screen.getByLabelText(new RegExp(`^${en.site.inspector.x}`));
    await user.clear(x);
    await user.type(x, "10");
    await user.click(screen.getByRole("button", { name: en.common.save }));
    expect(object("p1").x).toBeCloseTo(304.8, 1);
  });

  it("notes: the size check runs debounced (≤ 2 siteByteSize calls for 50 edits), Save is disabled when the cap would be crossed", async () => {
    // A map 1,000 bytes under its byte cap: long notes on many pots.
    const real = await vi.importActual<typeof import("@/lib/site")>("@/lib/site");
    const { gid } = seedGarden({ objects: [pot("p1", 600, 100)] });
    const filler = Array.from({ length: 140 }, (_, i) => pot(`f${i}`, 2000 + i * 50, 2000, { notes: "x".repeat(2000) }));
    const withObjects = (objects: typeof filler) => ({ ...site(), objects: [...site().objects, ...objects] });
    let n = filler.length;
    while (real.siteByteSize(withObjects(filler.slice(0, n))) > SITE_LIMITS.bytes - 1000) n--;
    const full = withObjects(filler.slice(0, n));
    useStore.setState({ gardens: useStore.getState().gardens.map((g) => (g.id === gid ? { ...g, site: full } : g)) });

    vi.useFakeTimers();
    renderAt(<SiteMapPage />);
    fireEvent.click(objectNode("p1"));
    const notes = screen.getByLabelText(new RegExp(en.site.inspector.notes));
    byteCalls.n = 0;
    let text = "";
    for (let i = 0; i < 50; i++) {
      text += "y".repeat(40);
      fireEvent.change(notes, { target: { value: text } });
      act(() => { vi.advanceTimersByTime(20); });
    }
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.blur(notes);
    expect(byteCalls.n).toBeGreaterThan(0);
    expect(byteCalls.n).toBeLessThanOrEqual(2);
    expect(screen.getByRole("button", { name: en.common.save })).toBeDisabled();
    expect(statusSays(en.site.limit.bytes)).toBe(true);
  });
});

describe("limits", () => {
  it("at 500 objects Add is disabled and says why", () => {
    seedGarden({ objects: Array.from({ length: SITE_LIMITS.objects - 2 }, (_, i) => pot(`p${i}`, (i % 25) * 60, Math.floor(i / 25) * 60 + 1000)) });
    renderAt(<SiteMapPage />);
    expect(screen.getByRole("button", { name: en.site.add.button })).toBeDisabled();
    expect(statusSays(en.site.limit.objects)).toBe(true);
  });
});
