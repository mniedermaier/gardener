import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { bedObjectId, siteBounds, siteCtx } from "@/lib/site";
import { useStore } from "@/store";
import { fitView } from "@/components/site/useSiteViewport";
import { canvasSvg, en, object, objectNode, pointer, pot, renderAt, renderCounter, rootGroup, seedGarden, stubBrowser } from "./siteTestUtils";

/**
 * Pan and zoom without React (docs/design/property-map.md §6.3, §6.4): the
 * gesture lives in a CSS transform on the wrapper, the root <g> matrix is
 * rewritten only when the overscan runs out (at most every 250 ms), and the
 * memoised shapes never render during a gesture.
 */

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: () => {}, confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { SiteMapPage } = await import("@/components/site/SiteMapPage");

const FRAME = 16;
const frame = () => act(() => { vi.advanceTimersByTime(FRAME); });

beforeEach(() => {
  stubBrowser();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const { b1 } = seedGarden();
  const counter = renderCounter();
  renderAt(<SiteMapPage />, "/map", counter.probe);
  // Past the first frames, then count from zero.
  act(() => { vi.advanceTimersByTime(300); });
  counter.reset();
  const g = rootGroup();
  const writes = vi.spyOn(g, "setAttribute");
  const wrapper = canvasSvg().parentElement!;
  return { b1, counter, writes: () => writes.mock.calls.filter(([name]) => name === "transform").length, wrapper };
}

const scaleOf = (m: string | null) => Number(/matrix\(([^ ]+)/.exec(m ?? "")?.[1]);

describe("site viewport", () => {
  it("the overscanned <svg> is 1.5× the canvas box", () => {
    setup();
    const wrapper = canvasSvg().parentElement!;
    expect(wrapper.style.width).toBe("150%");
    expect(wrapper.style.height).toBe("150%");
    expect(wrapper.style.left).toBe("-25%");
  });

  it("a slow pan under 12.5% of the box writes the root transform 0 times until pointer up, then once; no shape renders", () => {
    const { counter, writes, wrapper } = setup();
    const svg = canvasSvg();
    pointer("pointerdown", svg, { x: 400, y: 300 });
    for (let i = 1; i <= 60; i++) {
      pointer("pointermove", svg, { x: 400 - i, y: 300 });
      frame();
    }
    expect(writes()).toBe(0);
    expect(wrapper.style.transform).toMatch(/translate/);
    expect(wrapper.style.willChange).toBe("transform");
    pointer("pointerup", svg, { x: 340, y: 300 });
    act(() => {});
    expect(writes()).toBe(1);
    expect(wrapper.style.transform).toBe("");
    expect(wrapper.style.willChange).toBe("");
    expect(counter.counts).toEqual({ shape: 0, bedContents: 0 });
  });

  it("a fast pan across two boxes commits at most once per 250 ms (≤ 4 + the final one)", () => {
    const { counter, writes, wrapper } = setup();
    const svg = canvasSvg();
    pointer("pointerdown", svg, { x: 700, y: 300 });
    let mid = 0;
    for (let i = 1; i <= 62; i++) {
      pointer("pointermove", svg, { x: 700 - (1600 * i) / 62, y: 300 });
      const before = writes();
      frame();
      if (writes() > before) {
        mid++;
        // Each commit hands the gesture back to the matrix: the wrapper's transform is reset.
        expect(wrapper.style.transform).toBe("");
      }
    }
    expect(mid).toBeGreaterThanOrEqual(2);
    expect(mid).toBeLessThanOrEqual(4);
    pointer("pointerup", svg, { x: -900, y: 300 });
    act(() => {});
    expect(writes()).toBe(mid + 1);
    expect(counter.counts).toEqual({ shape: 0, bedContents: 0 });
  });

  it("a pinch to 1.2 does not commit mid-gesture, a pinch to 1.3 does; shapes render at most once each at the end", () => {
    const { counter, writes } = setup();
    const svg = canvasSvg();
    const s0 = scaleOf(rootGroup().getAttribute("transform"));
    const pinchTo = (k: number) => {
      pointer("pointerdown", svg, { id: 1, pointerType: "touch", x: 350, y: 300 });
      pointer("pointerdown", svg, { id: 2, pointerType: "touch", x: 450, y: 300 });
      for (let i = 1; i <= 10; i++) {
        const half = 50 * (1 + ((k - 1) * i) / 10);
        pointer("pointermove", svg, { id: 1, pointerType: "touch", x: 400 - half, y: 300 });
        pointer("pointermove", svg, { id: 2, pointerType: "touch", x: 400 + half, y: 300 });
        frame();
      }
    };
    const end = () => {
      pointer("pointerup", svg, { id: 1, pointerType: "touch", x: 0, y: 0 });
      pointer("pointerup", svg, { id: 2, pointerType: "touch", x: 0, y: 0 });
      act(() => {});
    };

    pinchTo(1.2);
    expect(writes()).toBe(0);
    expect(counter.counts).toEqual({ shape: 0, bedContents: 0 });
    end();
    expect(writes()).toBe(1);
    expect(scaleOf(rootGroup().getAttribute("transform"))).toBeCloseTo(s0 * 1.2, 5);

    counter.reset();
    pinchTo(1.3);
    expect(writes()).toBe(2);
    expect(counter.counts).toEqual({ shape: 0, bedContents: 0 });
    end();
    // At the end: one render per shape at most (a level-of-detail change), never more.
    const objects = document.querySelectorAll("[data-site-object]").length;
    expect(counter.counts.shape).toBeLessThanOrEqual(objects);
    expect(counter.counts.bedContents).toBeLessThanOrEqual(2);
  });

  it("dragging one bed (keyboard pick-up, three steps, drop) renders no SiteBedContents", () => {
    const { b1, counter } = setup();
    const id = bedObjectId(b1);
    const x0 = object(id).x;
    const node = objectNode(id);
    act(() => node.focus());
    act(() => { fireEvent.keyDown(node, { code: "Space", key: " " }); });
    act(() => { vi.advanceTimersByTime(1); });
    for (let i = 0; i < 3; i++) act(() => { fireEvent.keyDown(node, { code: "ArrowRight", key: "ArrowRight" }); });
    act(() => { fireEvent.keyDown(node, { code: "Space", key: " " }); });
    act(() => { vi.advanceTimersByTime(100); });
    expect(object(id).x).toBeGreaterThan(x0);
    expect(counter.counts.bedContents).toBe(0);
    // The moved bed's shape itself renders once for its new position.
    expect(counter.counts.shape).toBeLessThanOrEqual(1);
  });
});

describe("site viewport, review round 1", () => {
  const view = () => {
    const m = /matrix\(([^ ]+) 0 0 [^ ]+ ([^ ]+) ([^ )]+)\)/.exec(rootGroup().getAttribute("transform") ?? "")!;
    return { s: Number(m[1]), e: Number(m[2]), f: Number(m[3]) };
  };
  const wheel = (init: WheelEventInit) => {
    const box = document.querySelector("[data-site-canvas]")!;
    act(() => { box.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 400, clientY: 300, ...init })); });
    act(() => { vi.advanceTimersByTime(200); });
  };

  it("Ctrl+wheel: one notch (100 px) zooms ×1.22, a huge delta at most ×1.25, a line notch (deltaMode 1) like 48 px", () => {
    setup();
    let s0 = view().s;
    wheel({ deltaY: -100, ctrlKey: true });
    expect(view().s / s0).toBeCloseTo(Math.exp(0.2), 5);
    s0 = view().s;
    wheel({ deltaY: -2000, ctrlKey: true });
    expect(view().s / s0).toBeCloseTo(1.25, 5);
    s0 = view().s;
    wheel({ deltaY: 3, deltaMode: 1, ctrlKey: true });
    expect(view().s / s0).toBeCloseTo(Math.exp(-48 * 0.002), 5);
  });

  it("a Space held when the window loses focus no longer turns a mouse press on an object into a pan", () => {
    const { b1 } = setup();
    const node = objectNode(bedObjectId(b1));
    const t0 = rootGroup().getAttribute("transform");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " " })); });
    act(() => { window.dispatchEvent(new Event("blur")); });
    pointer("pointerdown", node, { x: 400, y: 300 });
    for (let x = 390; x >= 300; x -= 10) {
      pointer("pointermove", node, { x, y: 300 });
      frame();
    }
    pointer("pointerup", node, { x: 300, y: 300 });
    act(() => {});
    expect(rootGroup().getAttribute("transform")).toBe(t0);
  });

  it("a touch double-tap zooms ×2 once, also when the browser adds a dblclick", () => {
    setup();
    const svg = canvasSvg();
    const s0 = view().s;
    for (let i = 0; i < 2; i++) {
      pointer("pointerdown", svg, { pointerType: "touch", x: 400, y: 300 });
      pointer("pointerup", svg, { pointerType: "touch", x: 400, y: 300 });
      act(() => { vi.advanceTimersByTime(80); });
    }
    act(() => { fireEvent.dblClick(svg, { clientX: 400, clientY: 300 }); });
    expect(view().s / s0).toBeCloseTo(2, 5);
    // A mouse double-click still zooms.
    pointer("pointerdown", svg, { x: 400, y: 300 });
    pointer("pointerup", svg, { x: 400, y: 300 });
    act(() => { fireEvent.dblClick(svg, { clientX: 400, clientY: 300 }); });
    expect(view().s / s0).toBeCloseTo(4, 5);
  });

  it("a pick-up stops a running reveal animation where it is", () => {
    seedGarden({ objects: [pot("near", 100, 100), pot("far", 1400, 100)] });
    renderAt(<SiteMapPage />, "/map");
    act(() => { vi.advanceTimersByTime(300); });
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: en.site.zoomIn }));
    act(() => objectNode("near").focus());
    for (let i = 0; i < 4 && document.activeElement !== objectNode("far"); i++) {
      act(() => { fireEvent.keyDown(document.activeElement!, { key: "ArrowRight", code: "ArrowRight" }); });
    }
    expect(document.activeElement).toBe(objectNode("far"));
    // Mid-animation (200 ms ease): pick the object up.
    act(() => { vi.advanceTimersByTime(48); });
    act(() => { fireEvent.keyDown(objectNode("far"), { code: "Space", key: " " }); });
    act(() => { vi.advanceTimersByTime(1); });
    const stopped = rootGroup().getAttribute("transform");
    act(() => { vi.advanceTimersByTime(400); });
    expect(rootGroup().getAttribute("transform")).toBe(stopped);
    expect(canvasSvg().parentElement!.style.transform).toBe("");
    act(() => { fireEvent.keyDown(objectNode("far"), { code: "Escape", key: "Escape" }); });
  });

  describe("box resize (the inspector opens)", () => {
    let width = 1000;
    let observed: (() => void) | null = null;
    beforeEach(() => {
      width = 1000;
      observed = null;
      const real = Element.prototype.getBoundingClientRect;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        return this.hasAttribute("data-site-canvas") ? ({ x: 0, y: 0, left: 0, top: 0, width, height: 600, right: width, bottom: 600, toJSON: () => ({}) } as DOMRect) : real.call(this);
      });
      vi.stubGlobal("ResizeObserver", class {
        constructor(cb: () => void) { observed = cb; }
        observe() {}
        disconnect() {}
      });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const resize = (w: number) => {
      width = w;
      act(() => observed!());
    };
    const fitFor = (w: number) => {
      const g = useStore.getState().gardens[0];
      return fitView(siteBounds(g.site!, siteCtx(g, 30)), { w, h: 600 });
    };

    it("an untouched fit is fitted again", () => {
      setup();
      expect(view().s).toBeCloseTo(fitFor(1000).s, 6);
      // Narrow enough that the fit becomes width-bound: a kept centre alone would keep the scale.
      resize(400);
      const f = fitFor(400);
      expect(f.s).toBeLessThan(fitFor(1000).s * 0.9);
      expect(view().s).toBeCloseTo(f.s, 6);
      expect(view().e).toBeCloseTo(f.tx + 0.25 * 400, 4);
    });

    it("a new selection reads the new box size before revealing (the effect runs before the observer)", () => {
      const { b1 } = setup();
      const s0 = view().s;
      width = 400;
      fireEvent.click(objectNode(bedObjectId(b1)));
      act(() => { vi.advanceTimersByTime(300); });
      // Scaled to keep what was visible visible (×0.4), not left at the old scale and clipped.
      expect(view().s).toBeCloseTo(s0 * 0.4, 6);
    });

    it("after a selection the plan is not re-fitted: opening and closing the inspector is a round trip", () => {
      const { b1 } = setup();
      const v0 = view();
      expect(v0.s).toBeCloseTo(fitFor(1000).s, 6);
      fireEvent.click(objectNode(bedObjectId(b1)));
      act(() => { vi.advanceTimersByTime(300); });
      resize(400);
      expect(fitFor(400).s).not.toBeCloseTo(v0.s * 0.4, 3);
      expect(view().s).toBeCloseTo(v0.s * 0.4, 6);
      resize(1000);
      expect(view().s).toBeCloseTo(v0.s, 6);
      expect(view().e).toBeCloseTo(v0.e, 4);
      expect(view().f).toBeCloseTo(v0.f, 4);
    });

    it("a reveal in the narrow box survives the inspector closing: the plan comes back at its own scale, moved by the reveal", () => {
      seedGarden({ objects: [pot("west", -400, 100)] });
      renderAt(<SiteMapPage />, "/map");
      act(() => { vi.advanceTimersByTime(300); });
      // A user pan to the left: the western pot ends up off the left edge.
      for (let i = 0; i < 3; i++) fireEvent.keyDown(canvasSvg(), { key: "ArrowRight", code: "ArrowRight" });
      const user = view();
      const centre = (w: number, v: { s: number; e: number; f: number }) => [(w / 2 - (v.e - 0.25 * w)) / v.s, (300 - (v.f - 0.25 * 600)) / v.s];
      // Select it, then the inspector takes its space (the selection's reveal reads the size first).
      width = 400;
      fireEvent.click(objectNode("west"));
      act(() => { vi.advanceTimersByTime(400); });
      const narrow = view();
      expect(narrow.s).toBeCloseTo(user.s * 0.4, 6);
      const [nx, ny] = centre(400, narrow);
      // The reveal moved the view: the centre is no longer the user's.
      expect(Math.abs(nx - centre(1000, user)[0])).toBeGreaterThan(1);
      resize(1000);
      const back = view();
      expect(back.s).toBeCloseTo(user.s, 6);
      const [bx, by] = centre(1000, back);
      expect(bx).toBeCloseTo(nx, 4);
      expect(by).toBeCloseTo(ny, 4);
    });

    it("a reveal stopped by a pick-up leaves the resize reference where the view stopped", () => {
      seedGarden({ objects: [pot("near", 100, 100), pot("far", 1400, 100)] });
      renderAt(<SiteMapPage />, "/map");
      act(() => { vi.advanceTimersByTime(300); });
      for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: en.site.zoomIn }));
      act(() => objectNode("near").focus());
      for (let i = 0; i < 4 && document.activeElement !== objectNode("far"); i++) {
        act(() => { fireEvent.keyDown(document.activeElement!, { key: "ArrowRight", code: "ArrowRight" }); });
      }
      act(() => { vi.advanceTimersByTime(48); });
      act(() => { fireEvent.keyDown(objectNode("far"), { code: "Space", key: " " }); });
      act(() => { vi.advanceTimersByTime(1); });
      const stopped = view();
      resize(1000 * 0.8);
      const after = view();
      const centreX = (w: number, v: { s: number; e: number }) => (w / 2 - (v.e - 0.25 * w)) / v.s;
      expect(after.s).toBeCloseTo(stopped.s * 0.8, 6);
      expect(centreX(800, after)).toBeCloseTo(centreX(1000, stopped), 4);
      act(() => { fireEvent.keyDown(objectNode("far"), { code: "Escape", key: "Escape" }); });
    });

    it("a resize during a pan is applied at its end: the centre shift is not lost", () => {
      setup();
      const v0 = view();
      const svg = canvasSvg();
      pointer("pointerdown", svg, { x: 500, y: 300 });
      for (let x = 490; x >= 440; x -= 10) {
        pointer("pointermove", svg, { x, y: 300 });
        frame();
      }
      resize(400);
      pointer("pointerup", svg, { x: 440, y: 300 });
      act(() => {});
      const tx0 = v0.e - 0.25 * 1000;
      // Pan −60, then the box centre moved by (400 − 1000) / 2; the matrix carries the new overscan.
      expect(view().s).toBe(v0.s);
      expect(view().e).toBeCloseTo(tx0 - 60 - 300 + 0.25 * 400, 4);
      // The next resize is not swallowed either.
      resize(1000);
      expect(view().e).toBeCloseTo(tx0 - 60 + 0.25 * 1000, 4);
    });

    it("a moved view keeps the world point under the box centre", () => {
      setup();
      fireEvent.keyDown(canvasSvg(), { key: "ArrowLeft", code: "ArrowLeft" });
      const before = view();
      const centreX = (w: number, v: { s: number; e: number }) => (w / 2 - (v.e - 0.25 * w)) / v.s;
      const c0 = centreX(1000, before);
      resize(680);
      const after = view();
      expect(after.s).toBeCloseTo(before.s * 0.68, 6);
      expect(centreX(680, after)).toBeCloseTo(c0, 6);
    });
  });
});
