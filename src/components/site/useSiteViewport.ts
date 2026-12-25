import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Rect } from "@/lib/site";
import type { SitePoint } from "@/types/site";

/**
 * Pan and zoom of the map editor (docs/design/property-map.md §6.3).
 *
 * `view = { s, tx, ty }`: screen (canvas box px) = world cm × s + t.
 *
 * During a gesture React does not render: each animation frame writes only the
 * delta since the last commit to the CSS transform of an HTML wrapper around
 * the <svg> (compositor only). The <svg> is 1.5× the box and offset by −25 %
 * (overscan), so a pan of a quarter viewport shows painted content. The
 * matrix is committed to the root <g> — attribute writes, no render —
 *  - at gesture end (pointer up; 120 ms after the last wheel event), followed
 *    by one React `view` update (LOD, scale bar);
 *  - mid-gesture only when the shift reaches half the overscan margin (12.5 %
 *    of the box) or the scale leaves 0.8–1.25×, at most once per 250 ms.
 *
 * Pointer rules (so dnd-kit keeps its pointers):
 *  - `pointerdown` is observed on the <svg> in the capture phase, passively;
 *    it never calls preventDefault and does not capture at once;
 *  - a pointer that starts on the background is captured right away;
 *  - a touch that starts on an object is captured once it moved past 8 px
 *    (dnd-kit's TouchSensor tolerance has cancelled the pending drag by then),
 *    and both touches of a pinch are captured;
 *  - a mouse that starts on an object belongs to the MouseSensor (drag after
 *    4 px) and is never captured; mouse panning starts on the background or
 *    with the middle button / Space held.
 */

export interface View {
  /** Screen px per world cm. */
  s: number;
  tx: number;
  ty: number;
}

export interface Size {
  w: number;
  h: number;
}

/** The overscan margin on each side, as a share of the box (svg = 1 + 2 × OVERSCAN). */
export const OVERSCAN = 0.25;
/** Upper zoom bound: 4 px per cm (a 30 cm cell = 120 px). */
export const MAX_SCALE = 4;
const COMMIT_SHIFT = OVERSCAN / 2;
const COMMIT_MIN_K = 0.8;
const COMMIT_MAX_K = 1.25;
const COMMIT_INTERVAL_MS = 250;
const WHEEL_END_MS = 120;
const TOUCH_SLOP = 8;
const MOUSE_SLOP = 3;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 24;
/** Ctrl+wheel (and trackpad pinch): zoom per px of deltaY, and the most one event may zoom. */
const WHEEL_ZOOM_PER_PX = 0.002;
const WHEEL_MAX_K = 1.25;
/** Used where layout reports nothing (jsdom). */
const FALLBACK_SIZE: Size = { w: 800, h: 600 };

interface Pointer {
  id: number;
  type: string;
  x: number;
  y: number;
  startX: number;
  startY: number;
  onObject: boolean;
  /** Started on something no drag moves (a sensor badge, a locked object): a mouse drag pans from it. */
  fixed: boolean;
  /** Started on a handle (SiteHandles, pointer capture of its own): never pans or taps; joins a pinch. */
  onHandle: boolean;
  captured: boolean;
  /** Pans the map (past the slop, or captured for panning from the start). */
  panning: boolean;
  forcePan: boolean;
  target: Element | null;
}

interface Options {
  boxRef: RefObject<HTMLDivElement | null>;
  wrapRef: RefObject<HTMLDivElement | null>;
  svgRef: RefObject<SVGSVGElement | null>;
  gRef: RefObject<SVGGElement | null>;
  /** World bounds to fit (siteBounds). */
  content: Rect;
  /** True while a dnd-kit drag runs: the pan is suspended. */
  dragActiveRef: RefObject<boolean>;
  /** A tap on the background (no movement), at a point of the box: deselect, or a vertex in Draw mode. */
  onBackgroundTap?: (at: SitePoint, e: PointerEvent) => void;
  /** True while two quick taps must stay two taps (Draw mode): no double-tap or double-click zoom. */
  noDoubleTapRef?: RefObject<boolean>;
}

export interface SiteViewport {
  view: View;
  size: Size;
  minScale: number;
  zoomBy: (factor: number, about?: SitePoint) => void;
  fit: () => void;
  panBy: (dx: number, dy: number) => void;
  /** Pans so the world point is at the box centre (instant, or a 200 ms ease). */
  panTo: (world: SitePoint, opts?: { instant?: boolean }) => void;
  /** Pans the least so the world rect is inside the box minus `margin` px; false when it already was. */
  ensureVisible: (world: Rect, opts?: { instant?: boolean; margin?: number }) => boolean;
  /** The current (live) view, also mid-gesture. */
  getView: () => View;
  /** Stops a running pan/pinch (a drag took over) and commits where it is. */
  cancelGesture: () => void;
  /** Marks an interaction: later resizes keep the view instead of re-fitting the plan. */
  touch: () => void;
  /** Another pointer than `id` is down on the canvas (a handle gesture must not start: it is a pinch). */
  hasOtherPointer: (id: number) => boolean;
}

const matrixOf = (v: View, size: Size) =>
  `matrix(${v.s} 0 0 ${v.s} ${v.tx + OVERSCAN * size.w} ${v.ty + OVERSCAN * size.h})`;

export function fitView(content: Rect, size: Size): View {
  const cw = Math.max(1, content.width * 1.1);
  const ch = Math.max(1, content.height * 1.1);
  const s = Math.min(MAX_SCALE, Math.max(1e-4, Math.min(size.w / cw, size.h / ch)));
  return { s, tx: size.w / 2 - (content.x + content.width / 2) * s, ty: size.h / 2 - (content.y + content.height / 2) * s };
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useSiteViewport({ boxRef, wrapRef, svgRef, gRef, content, dragActiveRef, onBackgroundTap, noDoubleTapRef }: Options): SiteViewport {
  const [size, setSize] = useState<Size | null>(null);
  const sizeRef = useRef<Size>(FALLBACK_SIZE);
  // null until the box is measured; then the fit of the content, once (later edits do not re-fit).
  const [view, setViewState] = useState<View | null>(null);
  const liveRef = useRef<View | null>(null);
  const baseRef = useRef<View | null>(null);
  const anim = useRef<number | null>(null);
  const contentRef = useRef(content);
  const tapRef = useRef(onBackgroundTap);
  useEffect(() => {
    contentRef.current = content;
    tapRef.current = onBackgroundTap;
  });

  const minScale = useMemo(() => (size ? fitView(content, size).s / 4 : 1e-3), [content, size]);
  const minRef = useRef(minScale);
  useEffect(() => {
    minRef.current = minScale;
  }, [minScale]);
  const clampS = useCallback((s: number) => Math.min(MAX_SCALE, Math.max(minRef.current, s)), []);

  // --- writing to the DOM ----------------------------------------------------------
  const writeBase = useCallback((v: View) => {
    const g = gRef.current;
    const wrap = wrapRef.current;
    if (!g) return;
    const m = matrixOf(v, sizeRef.current);
    if (g.getAttribute("transform") !== m) {
      g.setAttribute("transform", m);
      // Counter-scaling (labels, hit areas, handles) reads 1/s from CSS: no render per zoom step.
      g.style.setProperty("--k", String(1 / v.s));
    }
    baseRef.current = v;
    if (wrap && wrap.style.transform) wrap.style.transform = "";
  }, [gRef, wrapRef]);

  const writeDelta = useCallback(() => {
    const wrap = wrapRef.current;
    const base = baseRef.current;
    const live = liveRef.current;
    if (!wrap || !base || !live) return;
    const { w, h } = sizeRef.current;
    const k = live.s / base.s;
    const ox = -OVERSCAN * w;
    const oy = -OVERSCAN * h;
    const tx = live.tx - k * base.tx + (k - 1) * ox;
    const ty = live.ty - k * base.ty + (k - 1) * oy;
    wrap.style.transform = k === 1 && tx === 0 && ty === 0 ? "" : `translate(${tx}px, ${ty}px) scale(${k})`;
  }, [wrapRef]);

  const gesture = useRef<{ active: boolean; lastCommit: number; pinch: { dist: number; mid: SitePoint; view: View } | null; panStart: { x: number; y: number; view: View } | null }>({
    active: false, lastCommit: -Infinity, pinch: null, panStart: null,
  });
  /**
   * True until the first interaction (a view change, a selection, a move: `touch()`): before it,
   * a new box size re-fits the plan (pure layout changes).
   */
  const untouched = useRef(true);
  /** The view as last set by a pan, zoom or reveal, with the box size it was set for (resizes derive from it). */
  const refView = useRef<{ view: View; size: Size } | null>(null);
  /** The box size before a resize that came while a gesture ran: applied at the gesture's end. */
  const pendingResize = useRef<Size | null>(null);

  // --- measuring ---------------------------------------------------------------
  /**
   * Reads the box size (§6.3). Before any interaction a new size re-fits the
   * plan. After it, the view is derived from the last view the user (or a
   * reveal) set: the world point under its centre stays at the box centre,
   * and the scale shrinks only as far as needed to keep what was visible
   * visible (factor min(1, w / w₀, h / h₀)). So a panel or sheet that opens
   * keeps the plan framed, and closing it restores the view exactly — a
   * select/deselect round trip neither drifts nor ratchets the scale.
   * Called by the ResizeObserver and, synchronously, before every
   * ensureVisible: the effect that reveals a new selection runs before the
   * observer reports the inspector's space. During a gesture only the size is
   * taken; the view follows at the gesture's end.
   */
  const syncSize = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const next = r.width > 0 && r.height > 0 ? { w: r.width, h: r.height } : FALLBACK_SIZE;
    const prev = sizeRef.current;
    const live = liveRef.current;
    if (live && next.w === prev.w && next.h === prev.h) return;
    sizeRef.current = next;
    setSize(next);
    if (gesture.current.active) {
      pendingResize.current ??= prev;
      return;
    }
    let v: View;
    if (!live || untouched.current) {
      v = fitView(contentRef.current, next);
      untouched.current = true;
      refView.current = { view: v, size: next };
    } else {
      const ref = refView.current ?? { view: live, size: prev };
      const k = Math.min(1, next.w / ref.size.w, next.h / ref.size.h);
      const s = ref.view.s * k;
      const cx = (ref.size.w / 2 - ref.view.tx) / ref.view.s;
      const cy = (ref.size.h / 2 - ref.view.ty) / ref.view.s;
      v = { s, tx: next.w / 2 - cx * s, ty: next.h / 2 - cy * s };
    }
    liveRef.current = v;
    if (anim.current !== null) cancelAnimationFrame(anim.current);
    anim.current = null;
    writeBase(v);
    setViewState(v);
  }, [boxRef, writeBase]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(box);
    return () => ro.disconnect();
  }, [boxRef, syncSize]);

  // React's view → the DOM (fit, buttons, gesture end; an equal matrix is not rewritten).
  useLayoutEffect(() => {
    if (!view || !size || gesture.current.active) return;
    if (!liveRef.current) liveRef.current = view;
    writeBase(view);
  }, [view, size, writeBase]);

  // --- gesture state ------------------------------------------------------------------
  const pointers = useRef(new Map<number, Pointer>());
  const frame = useRef<number | null>(null);
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  /** The type of the last pointerdown: a touch double-tap also synthesises a dblclick. */
  const lastPointerType = useRef<string | null>(null);
  const spaceHeld = useRef(false);

  /**
   * Commits a view. "user" (pan, zoom, fit, a gesture) makes it the reference later resizes derive
   * from; "keep" (the end of a reveal, a stopped reveal) leaves the reference as shiftRef left it.
   */
  const commitView = useCallback((v: View, how: "user" | "fit" | "keep" = "user") => {
    untouched.current = how === "fit";
    if (how !== "keep" || !refView.current) refView.current = { view: v, size: sizeRef.current };
    liveRef.current = v;
    writeBase(v);
    setViewState(v);
  }, [writeBase]);

  const stopAnimation = useCallback(() => {
    if (anim.current !== null) cancelAnimationFrame(anim.current);
    anim.current = null;
  }, []);

  const beginGesture = useCallback(() => {
    stopAnimation();
    if (gesture.current.active) return;
    gesture.current.active = true;
    gesture.current.lastCommit = -Infinity;
    if (wrapRef.current) wrapRef.current.style.willChange = "transform";
  }, [stopAnimation, wrapRef]);

  const onFrame = useCallback(() => {
    frame.current = null;
    const base = baseRef.current;
    const live = liveRef.current;
    if (!base || !live) return;
    const { w, h } = sizeRef.current;
    const k = live.s / base.s;
    // Where the world point under the box centre went since the last commit.
    const wx = (w / 2 - base.tx) / base.s;
    const wy = (h / 2 - base.ty) / base.s;
    const shiftX = wx * live.s + live.tx - w / 2;
    const shiftY = wy * live.s + live.ty - h / 2;
    const far = Math.abs(shiftX) >= COMMIT_SHIFT * w || Math.abs(shiftY) >= COMMIT_SHIFT * h || k < COMMIT_MIN_K || k > COMMIT_MAX_K;
    const t = now();
    if (far && t - gesture.current.lastCommit >= COMMIT_INTERVAL_MS) {
      gesture.current.lastCommit = t;
      writeBase(live);
    } else {
      writeDelta();
    }
  }, [writeBase, writeDelta]);

  const schedule = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(onFrame);
  }, [onFrame]);

  const endGesture = useCallback(() => {
    if (!gesture.current.active) return;
    gesture.current.active = false;
    gesture.current.pinch = null;
    gesture.current.panStart = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (wrapRef.current) wrapRef.current.style.willChange = "";
    let live = liveRef.current;
    // A resize during the gesture: keep the world point under the box centre where the gesture left it.
    const before = pendingResize.current;
    pendingResize.current = null;
    if (live && before) {
      const { w, h } = sizeRef.current;
      live = { ...live, tx: live.tx + (w - before.w) / 2, ty: live.ty + (h - before.h) / 2 };
    }
    if (live) commitView({ ...live });
  }, [commitView, wrapRef]);

  /**
   * A reveal (ensureVisible, panTo) moves the reference by the same world distance and keeps its
   * box size and scale: a pan made in the narrow box beside the inspector survives its closing,
   * and the plan comes back at its own scale (a select/deselect round trip stays exact).
   */
  const shiftRef = useCallback((from: View, to: View) => {
    const ref = refView.current;
    if (!ref) return;
    const { w, h } = sizeRef.current;
    const dx = (w / 2 - to.tx) / to.s - (w / 2 - from.tx) / from.s;
    const dy = (h / 2 - to.ty) / to.s - (h / 2 - from.ty) / from.s;
    refView.current = { size: ref.size, view: { s: ref.view.s, tx: ref.view.tx - dx * ref.view.s, ty: ref.view.ty - dy * ref.view.s } };
  }, []);

  /** Where a running reveal is heading: the reference already moved there. */
  const animTarget = useRef<View | null>(null);
  const cancelGesture = useCallback(() => {
    for (const p of pointers.current.values()) p.panning = false;
    // A running reveal animation stops where it is: a drag must not have the map slide under it.
    if (anim.current !== null) {
      stopAnimation();
      const live = liveRef.current;
      // The reference moved to the reveal's target; it covered only the way to here.
      if (live && animTarget.current) shiftRef(animTarget.current, live);
      if (live && !gesture.current.active) commitView({ ...live }, "keep");
    }
    endGesture();
  }, [endGesture, stopAnimation, commitView, shiftRef]);

  /** Zooms by `factor` about a point of the box (default: its centre), committed at once. */
  const zoomAbout = useCallback((factor: number, about?: SitePoint) => {
    const live = liveRef.current;
    if (!live) return;
    stopAnimation();
    const { w, h } = sizeRef.current;
    const [x, y] = about ?? [w / 2, h / 2];
    const s = clampS(live.s * factor);
    const wx = (x - live.tx) / live.s;
    const wy = (y - live.ty) / live.s;
    commitView({ s, tx: x - wx * s, ty: y - wy * s });
  }, [stopAnimation, clampS, commitView]);

  // --- pointer, wheel, key listeners ----------------------------------------------------
  useEffect(() => {
    const svg = svgRef.current;
    const box = boxRef.current;
    if (!svg || !box) return;

    const local = (e: { clientX: number; clientY: number }): SitePoint => {
      const r = box.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const capture = (p: Pointer) => {
      if (p.captured) return;
      p.captured = true;
      try {
        svg.setPointerCapture?.(p.id);
      } catch {
        /* the pointer is gone */
      }
    };
    const startPinch = () => {
      const [a, b] = [...pointers.current.values()];
      const live = liveRef.current;
      if (!a || !b || !live) return;
      beginGesture();
      a.panning = b.panning = false;
      gesture.current.panStart = null;
      gesture.current.pinch = { dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: [(a.x + b.x) / 2, (a.y + b.y) / 2], view: live };
    };
    const startPan = (p: Pointer) => {
      const live = liveRef.current;
      if (!live) return;
      beginGesture();
      p.panning = true;
      gesture.current.pinch = null;
      gesture.current.panStart = { x: p.x, y: p.y, view: live };
    };

    const onDown = (e: PointerEvent) => {
      if (dragActiveRef.current) return;
      lastPointerType.current = e.pointerType;
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
      const [x, y] = local(e);
      const target = e.target instanceof Element ? e.target : null;
      const onHandle = !!target?.closest("[data-site-handle]");
      // A sensor badge is tapped like an object: no background tap (deselect), a touch drag still pans.
      const onObject = onHandle || !!target?.closest("[data-site-object], [data-site-badge]");
      const forcePan = e.pointerType === "mouse" && (e.button === 1 || spaceHeld.current);
      const fixed = !onHandle && !!target?.closest("[data-site-badge], [data-site-locked]");
      const p: Pointer = { id: e.pointerId, type: e.pointerType, x, y, startX: x, startY: y, onObject, fixed, onHandle, captured: false, panning: false, forcePan, target };
      pointers.current.set(e.pointerId, p);
      if ((!onObject || forcePan) && !onHandle) capture(p);
      if (pointers.current.size === 2) {
        for (const q of pointers.current.values()) capture(q);
        startPinch();
      } else if (forcePan) {
        startPan(p);
      }
    };

    const onMove = (e: PointerEvent) => {
      const p = pointers.current.get(e.pointerId);
      if (!p) return;
      [p.x, p.y] = local(e);
      if (dragActiveRef.current) return;
      const g = gesture.current;
      if (g.pinch && pointers.current.size >= 2) {
        const [a, b] = [...pointers.current.values()];
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const mid: SitePoint = [(a.x + b.x) / 2, (a.y + b.y) / 2];
        const v0 = g.pinch.view;
        const s = clampS(v0.s * (dist / g.pinch.dist));
        const wx = (g.pinch.mid[0] - v0.tx) / v0.s;
        const wy = (g.pinch.mid[1] - v0.ty) / v0.s;
        liveRef.current = { s, tx: mid[0] - wx * s, ty: mid[1] - wy * s };
        schedule();
        return;
      }
      if (!p.panning) {
        const moved = Math.hypot(p.x - p.startX, p.y - p.startY);
        if (p.onHandle) return; // the handle's own drag
        if (p.onObject && !p.fixed && p.type === "mouse") return; // the MouseSensor's pointer
        if (moved <= (p.type === "mouse" ? MOUSE_SLOP : TOUCH_SLOP)) return;
        capture(p);
        startPan(p);
        if (g.panStart) g.panStart = { ...g.panStart, x: p.startX, y: p.startY };
      }
      if (g.panStart) {
        const v0 = g.panStart.view;
        liveRef.current = { s: v0.s, tx: v0.tx + (p.x - g.panStart.x), ty: v0.ty + (p.y - g.panStart.y) };
        schedule();
      }
    };

    const onUp = (e: PointerEvent) => {
      const p = pointers.current.get(e.pointerId);
      if (!p) return;
      pointers.current.delete(e.pointerId);
      const g = gesture.current;
      const wasGesture = g.active;
      if (g.pinch) {
        // One finger stays: it keeps panning from here.
        const rest = [...pointers.current.values()][0];
        if (rest) {
          g.pinch = null;
          rest.startX = rest.x;
          rest.startY = rest.y;
          startPan(rest);
          return;
        }
      }
      if (pointers.current.size > 0 && g.active) return;
      if (wasGesture) {
        endGesture();
        return;
      }
      // A tap: on the background it deselects; two quick taps zoom in.
      if (e.type === "pointerup" && !p.onObject && !p.panning && !dragActiveRef.current) {
        const t = now();
        const last = lastTap.current;
        if (!noDoubleTapRef?.current && p.type !== "mouse" && last && t - last.t < DOUBLE_TAP_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_TAP_PX) {
          lastTap.current = null;
          zoomAbout(2, [p.x, p.y]);
        } else {
          lastTap.current = { t, x: p.x, y: p.y };
          tapRef.current?.([p.x, p.y], e);
        }
      }
    };

    const onDblClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (noDoubleTapRef?.current || target?.closest("[data-site-object], [data-site-handle], [data-site-badge]")) return;
      // Touch zooms on the second tap already (onUp); its synthesised dblclick would zoom twice.
      if (lastPointerType.current !== null && lastPointerType.current !== "mouse") return;
      zoomAbout(2, local(e));
    };

    const onWheel = (e: WheelEvent) => {
      if (dragActiveRef.current) return;
      e.preventDefault();
      const live = liveRef.current;
      if (!live) return;
      beginGesture();
      if (e.ctrlKey) {
        const [x, y] = local(e);
        // Pixels, lines or pages to px; one notch (~100 px) is ×1.22, never more than ×1.25 per event.
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sizeRef.current.h : 1;
        const k = Math.min(WHEEL_MAX_K, Math.max(1 / WHEEL_MAX_K, Math.exp(-e.deltaY * unit * WHEEL_ZOOM_PER_PX)));
        const s = clampS(live.s * k);
        const wx = (x - live.tx) / live.s;
        const wy = (y - live.ty) / live.s;
        liveRef.current = { s, tx: x - wx * s, ty: y - wy * s };
      } else {
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sizeRef.current.h : 1;
        liveRef.current = { ...live, tx: live.tx - e.deltaX * unit, ty: live.ty - e.deltaY * unit };
      }
      schedule();
      if (wheelTimer.current) clearTimeout(wheelTimer.current);
      wheelTimer.current = setTimeout(() => {
        wheelTimer.current = null;
        endGesture();
      }, WHEEL_END_MS);
    };

    const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !isTyping(e.target) && !(e.target instanceof Element && e.target.closest("[data-site-object], [data-site-badge]"))) spaceHeld.current = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceHeld.current = false;
    };
    // The keyup of a Space released in another window or tab never arrives.
    const releaseSpace = () => {
      spaceHeld.current = false;
    };

    svg.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerup", onUp);
    svg.addEventListener("pointercancel", onUp);
    svg.addEventListener("dblclick", onDblClick);
    box.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseSpace);
    document.addEventListener("visibilitychange", releaseSpace);
    return () => {
      svg.removeEventListener("pointerdown", onDown, { capture: true });
      svg.removeEventListener("pointermove", onMove);
      svg.removeEventListener("pointerup", onUp);
      svg.removeEventListener("pointercancel", onUp);
      svg.removeEventListener("dblclick", onDblClick);
      box.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseSpace);
      document.removeEventListener("visibilitychange", releaseSpace);
    };
    // Every dependency is stable (refs and ref-reading callbacks): listeners are attached once per element.
  }, [svgRef, boxRef, dragActiveRef, noDoubleTapRef, endGesture, beginGesture, clampS, schedule, zoomAbout]);

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    if (anim.current !== null) cancelAnimationFrame(anim.current);
    if (wheelTimer.current) clearTimeout(wheelTimer.current);
  }, []);

  // --- programmatic changes ---------------------------------------------------------------
  const zoomBy = zoomAbout;

  const fit = useCallback(() => {
    stopAnimation();
    commitView(fitView(contentRef.current, sizeRef.current), "fit");
  }, [commitView, stopAnimation]);

  const panBy = useCallback((dx: number, dy: number) => {
    const live = liveRef.current;
    if (!live) return;
    stopAnimation();
    commitView({ ...live, tx: live.tx + dx, ty: live.ty + dy });
  }, [commitView, stopAnimation]);

  const animateTo = useCallback((target: View, instant: boolean) => {
    const heading = anim.current !== null ? animTarget.current : null;
    stopAnimation();
    const from = liveRef.current;
    if (from) shiftRef(heading ?? from, target);
    animTarget.current = target;
    if (!from || instant || reducedMotion()) {
      commitView(target, "keep");
      return;
    }
    const start = now();
    const step = () => {
      const t = Math.min(1, (now() - start) / 200);
      const e = 1 - (1 - t) ** 3;
      liveRef.current = { s: from.s + (target.s - from.s) * e, tx: from.tx + (target.tx - from.tx) * e, ty: from.ty + (target.ty - from.ty) * e };
      if (t < 1) {
        writeDelta();
        anim.current = requestAnimationFrame(step);
      } else {
        anim.current = null;
        commitView(target, "keep");
      }
    };
    anim.current = requestAnimationFrame(step);
  }, [commitView, writeDelta, stopAnimation, shiftRef]);

  const panTo = useCallback((world: SitePoint, opts: { instant?: boolean } = {}) => {
    const live = liveRef.current;
    if (!live) return;
    const { w, h } = sizeRef.current;
    animateTo({ s: live.s, tx: w / 2 - world[0] * live.s, ty: h / 2 - world[1] * live.s }, opts.instant ?? false);
  }, [animateTo]);

  const ensureVisible = useCallback((world: Rect, opts: { instant?: boolean; margin?: number } = {}) => {
    syncSize();
    const live = liveRef.current;
    if (!live) return false;
    const { w, h } = sizeRef.current;
    // 48 px, but at most 4 % of the box: a fitted plan keeps ~4.5 % (fitView), and a bigger margin
    // would pan it for an object already in view (the phone's map above the sheet is ~230 px high).
    const mx = Math.min(opts.margin ?? 48, w / 25);
    const my = Math.min(opts.margin ?? 48, h / 25);
    const left = world.x * live.s + live.tx;
    const top = world.y * live.s + live.ty;
    const right = left + world.width * live.s;
    const bottom = top + world.height * live.s;
    const inside = left >= mx && top >= my && right <= w - mx && bottom <= h - my;
    if (inside) return false;
    // Too big to fit with the margin: centre it instead.
    if (right - left > w - 2 * mx || bottom - top > h - 2 * my) {
      panTo([world.x + world.width / 2, world.y + world.height / 2], opts);
      return true;
    }
    const dx = left < mx ? mx - left : right > w - mx ? w - mx - right : 0;
    const dy = top < my ? my - top : bottom > h - my ? h - my - bottom : 0;
    animateTo({ ...live, tx: live.tx + dx, ty: live.ty + dy }, opts.instant ?? false);
    return true;
  }, [animateTo, panTo, syncSize]);

  /** An interaction (selection, move, edit): from now on a resize keeps the view instead of re-fitting. */
  const touch = useCallback(() => {
    untouched.current = false;
  }, []);

  const getView = useCallback(() => liveRef.current ?? view ?? { s: 1, tx: 0, ty: 0 }, [view]);

  const hasOtherPointer = useCallback((id: number) => [...pointers.current.keys()].some((k) => k !== id), []);

  return {
    view: view ?? { s: 1, tx: 0, ty: 0 },
    size: size ?? FALLBACK_SIZE,
    minScale,
    zoomBy,
    fit,
    panBy,
    panTo,
    ensureVisible,
    getView,
    cancelGesture,
    touch,
    hasOtherPointer,
  };
}
