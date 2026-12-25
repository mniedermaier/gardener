import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { bedObjectId } from "@/lib/site";
import { canvasSvg, object, objectNode, pointer, renderAt, renderCounter, rootGroup, seedGarden, stubBrowser } from "./siteTestUtils";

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
