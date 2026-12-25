import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TouchSensor } from "@dnd-kit/core";
import { PinchAwareTouchSensor } from "@/components/site/pinchAwareTouchSensor";

/**
 * The second finger of a pinch cancels a pending long-press drag
 * (docs/design/property-map.md §6.3), and the extra document listener the
 * sensor adds never outlives its gesture.
 */

function touchEvent(type: string, target: EventTarget, points: Array<[number, number]>): TouchEvent {
  const e = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const touches = points.map(([clientX, clientY], i) => ({ identifier: i, clientX, clientY, target }));
  Object.defineProperty(e, "touches", { value: touches });
  Object.defineProperty(e, "changedTouches", { value: touches.slice(-1) });
  Object.defineProperty(e, "target", { value: target });
  return e;
}

let node: HTMLElement;
let added: Array<{ type: string; fn: EventListenerOrEventListenerObject }>;
let removed: Array<{ type: string; fn: EventListenerOrEventListenerObject }>;

/** touchstart listeners on the document that the sensor added and has not removed yet. */
const liveTouchStart = () => added.filter((a) => a.type === "touchstart" && !removed.some((r) => r.fn === a.fn && r.type === a.type)).length;

function start(delay = 180) {
  const calls = { start: 0, end: 0, cancel: 0, abort: 0 };
  const event = touchEvent("touchstart", node, [[10, 10]]);
  const sensor = new PinchAwareTouchSensor({
    active: "a",
    activeNode: { current: node } as never,
    event,
    context: { current: {} } as never,
    options: { activationConstraint: { delay, tolerance: 8 } },
    onStart: () => { calls.start++; },
    onMove: () => {},
    onEnd: () => { calls.end++; },
    onCancel: () => { calls.cancel++; },
    onAbort: () => { calls.abort++; },
    onPending: () => {},
  } as never);
  return { sensor, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
  node = document.createElement("div");
  document.body.appendChild(node);
  added = [];
  removed = [];
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type, fn, opts) => {
    if (fn) added.push({ type, fn });
    add(type, fn, opts);
  });
  vi.spyOn(document, "removeEventListener").mockImplementation((type, fn, opts) => {
    if (fn) removed.push({ type, fn });
    remove(type, fn, opts);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  node.remove();
});

describe("PinchAwareTouchSensor", () => {
  it("relies on TouchSensor's handleCancel (guard against a dnd-kit upgrade renaming it)", () => {
    expect(typeof (TouchSensor.prototype as unknown as { handleCancel?: unknown }).handleCancel).toBe("function");
  });

  it("a second finger during the long-press delay cancels the pending drag", () => {
    const { calls } = start();
    vi.advanceTimersByTime(100);
    document.dispatchEvent(touchEvent("touchstart", node, [[10, 10], [60, 60]]));
    vi.advanceTimersByTime(200);
    expect(calls.start).toBe(0);
    expect(calls.cancel).toBe(1);
    expect(liveTouchStart()).toBe(0);
  });

  it("without a second finger the long press activates, and then a second finger does not cancel", () => {
    const { calls } = start();
    vi.advanceTimersByTime(180);
    expect(calls.start).toBe(1);
    expect(liveTouchStart()).toBe(0);
    document.dispatchEvent(touchEvent("touchstart", node, [[10, 10], [60, 60]]));
    expect(calls.cancel).toBe(0);
  });

  it("a normal end without activation removes the listener", () => {
    const { calls } = start();
    vi.advanceTimersByTime(50);
    node.dispatchEvent(touchEvent("touchend", node, []));
    expect(calls.end).toBe(1);
    expect(liveTouchStart()).toBe(0);
  });

  it("leaves no touchstart listener behind after 20 gestures of every kind", () => {
    for (let i = 0; i < 20; i++) {
      start();
      if (i % 3 === 0) {
        vi.advanceTimersByTime(100);
        document.dispatchEvent(touchEvent("touchstart", node, [[10, 10], [60, 60]]));
      } else if (i % 3 === 1) {
        vi.advanceTimersByTime(200);
        node.dispatchEvent(touchEvent("touchend", node, []));
      } else {
        vi.advanceTimersByTime(20);
        node.dispatchEvent(touchEvent("touchend", node, []));
      }
    }
    expect(added.filter((a) => a.type === "touchstart")).toHaveLength(20);
    expect(liveTouchStart()).toBe(0);
  });
});
