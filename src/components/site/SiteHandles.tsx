import { memo, useEffect, useRef, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { RotateCw } from "lucide-react";
import { useRenderProbe } from "./renderProbe";
import type { SiteLineObject, SiteObject, SitePoint } from "@/types/site";
import {
  angleFromCentre, centreOf, insertLinePoint, isLineObject, isRectObject, isRoundObject, lineSegments, moveLinePoint, objectShape, resizeRect, resizeRound, rotateAboutCentre,
  snapValue, type Corner, type SiteCtx,
} from "@/lib/site";

/** How a handle gesture ended: what the store gets (one write, one undo entry). */
export type HandleEdit = "rotate" | "resize" | "vertex" | "insert";

/** The snapping a handle applies, read at every move (the toggle, the step, Alt). */
export interface HandleSnap {
  /** Grid step in cm, or null when snapping is off. */
  stepCm: number | null;
}

interface Props {
  object: SiteObject;
  ctx: SiteCtx;
  /** Committed px per cm: midpoint handles are hidden where a segment is too short to carry them. */
  s: number;
  /** A vertex may be inserted (the line and the site are below their point caps). */
  canInsert: boolean;
  snap: HandleSnap;
  /** Client px → world cm, with the live view (also mid-gesture). */
  toWorld: (clientX: number, clientY: number) => SitePoint;
  /** Another pointer is down on the canvas: a finger landing on a handle then joins a pinch instead. */
  hasOtherPointer: (pointerId: number) => boolean;
  /** The object as the running gesture would leave it; null when it ends or is cancelled. */
  onPreview: (o: SiteObject | null) => void;
  onCommit: (before: SiteObject, after: SiteObject, edit: HandleEdit) => void;
  /** Long press or right-click on a vertex: its menu (Insert point, Delete point). */
  onVertexMenu: (id: string, index: number, client: SitePoint) => void;
  /** A press and release on the knob or a corner/radius target without moving: meant for what lies under it. */
  onTapThrough: (client: SitePoint) => void;
  /** A gesture started: the vertex menu closes. */
  onGestureStart: () => void;
  /** The handles go away (deselected, a drag, Draw mode): a running gesture and the vertex menu end without a write. */
  onDismiss: () => void;
}

/** Screen px inside a world-space group: scaled by --k (1 / s, written with the view matrix), no render per zoom step. */
const SCREEN: CSSProperties = { transform: "scale(var(--k, 1))" };
/** Hit areas are 44 px across (DESIGN_SYSTEM: touch targets), whatever the visible handle. */
const HIT_R = 22;
/** The rotation handle's centre above the object's top edge, in screen px. */
const ROTATE_OFFSET = 36;
const LONG_PRESS_MS = 500;
const TOUCH_SLOP = 8;
const CORNERS: Corner[] = ["nw", "ne", "se", "sw"];
/** Corner and radius targets sit this far (px, each axis) outside their handle: a small object's body stays draggable. */
const HIT_OUT = 14;

interface Gesture {
  pointerId: number;
  edit: HandleEdit;
  before: SiteObject;
  /** The object the moves apply to (for an insert: with the new vertex). */
  base: SiteObject;
  corner?: Corner;
  index?: number;
  last: SiteObject;
  moved: boolean;
  start: SitePoint;
  timer: ReturnType<typeof setTimeout> | null;
}

/** The top centre of the object's local frame, where the rotation handle hangs. */
function topCentre(o: SiteObject, ctx: SiteCtx): SitePoint | null {
  const shape = objectShape(o, ctx);
  if (!shape) return null;
  if (shape.type === "rect") return [shape.width / 2, 0];
  if (shape.type === "text") return [0, -shape.height / 2];
  if (shape.type === "circle") return [0, -shape.radius];
  let minX = Infinity, maxX = -Infinity, minY = Infinity;
  for (const [x, y] of shape.points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
  }
  return [(minX + maxX) / 2, minY - shape.width / 2];
}

/**
 * The selected object's handles (§7.3), drawn in world space above every
 * object and sized in screen px: a rotation handle above the object (not for
 * round kinds and water sources, which look the same at any angle), four
 * corner handles on greenhouses and buildings, a radius handle on pots, trees
 * and shrubs, and on lines a handle per vertex plus a "+" in the middle of
 * each segment that inserts one. Beds rotate only: their size belongs to the
 * planner.
 *
 * Plain pointer capture, not dnd-kit: the viewport ignores pointers that start
 * on `[data-site-handle]` (no pan, no tap) until a second finger turns the
 * gesture into a pinch, which cancels the handle's gesture. Every move
 * previews; the release commits once. Esc, a second pointer or a lost
 * capture cancel. The handles are not tab stops (§8): R and the inspector's
 * fields do the same by keyboard.
 */
export const SiteHandles = memo(function SiteHandles({
  object: o, ctx, s, canInsert, snap, toWorld, hasOtherPointer, onPreview, onCommit, onVertexMenu, onTapThrough, onGestureStart, onDismiss,
}: Props) {
  useRenderProbe("handles", o.id);
  const gesture = useRef<Gesture | null>(null);
  const latest = useRef({ ctx, snap, toWorld, hasOtherPointer, onPreview, onCommit, onVertexMenu, onTapThrough, onDismiss });
  useEffect(() => {
    latest.current = { ctx, snap, toWorld, hasOtherPointer, onPreview, onCommit, onVertexMenu, onTapThrough, onDismiss };
  });

  // Window listeners while a gesture runs: moves, the release, a second pointer, Esc.
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    stopRef.current?.();
    const g = gesture.current;
    if (g?.timer) clearTimeout(g.timer);
    gesture.current = null;
    latest.current.onDismiss();
  }, []);

  /** Alt: no snapping; Shift: a corner keeps the rect's proportions (§7.3). */
  const apply = (g: Gesture, pt: SitePoint, alt: boolean, shift: boolean): SiteObject => {
    const { ctx: c, snap: sn } = latest.current;
    const step = alt ? null : sn.stepCm;
    const b = g.base;
    switch (g.edit) {
      case "rotate": {
        const deg = angleFromCentre(centreOf(b, c), pt, step ? 15 : 0);
        return { ...b, ...rotateAboutCentre(b, deg, c) } as SiteObject;
      }
      case "resize":
        if (isRectObject(b) && g.corner) return resizeRect(b, g.corner, pt, { keepRatio: shift, stepCm: step ?? undefined });
        if (isRoundObject(b)) return { ...b, diameterCm: resizeRound(b, pt, step ?? undefined) };
        return b;
      case "vertex":
      case "insert": {
        if (!isLineObject(b) || g.index === undefined) return b;
        const at: SitePoint = step ? [snapValue(pt[0], step), snapValue(pt[1], step)] : pt;
        return moveLinePoint(b, g.index, at);
      }
    }
  };

  const end = (commit: boolean) => {
    const g = gesture.current;
    gesture.current = null;
    stopRef.current?.();
    stopRef.current = null;
    if (!g) return;
    if (g.timer) clearTimeout(g.timer);
    latest.current.onPreview(null);
    // An insert commits on a plain tap too (the new vertex at the midpoint); the rest only when moved.
    if (commit && (g.moved || g.edit === "insert")) latest.current.onCommit(g.before, g.last, g.edit);
    // The knob and the corner and radius targets reach over the plan (above a line, over a neighbour):
    // a plain tap there selects what is under it.
    else if (commit && (g.edit === "rotate" || g.edit === "resize")) latest.current.onTapThrough(g.start);
  };

  const begin = (e: ReactPointerEvent, edit: HandleEdit, extra: { corner?: Corner; index?: number; base?: SiteObject } = {}) => {
    if (e.button !== 0 || gesture.current) return;
    // A finger already on the map (the viewport saw it first): this one makes a pinch, not an edit.
    if (latest.current.hasOtherPointer(e.pointerId)) return;
    e.stopPropagation();
    onGestureStart();
    try {
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    } catch {
      /* the pointer is gone */
    }
    const base = extra.base ?? o;
    const g: Gesture = {
      pointerId: e.pointerId, edit, before: o, base, corner: extra.corner, index: extra.index, last: base, moved: false,
      start: [e.clientX, e.clientY], timer: null,
    };
    gesture.current = g;
    if (edit === "insert") onPreview(base);
    // A long press on a vertex (touch, pen) opens its menu, as a right-click does with a mouse.
    if (edit === "vertex" && e.pointerType !== "mouse" && extra.index !== undefined) {
      const index = extra.index;
      g.timer = setTimeout(() => {
        if (gesture.current !== g || g.moved) return;
        end(false);
        latest.current.onVertexMenu(g.before.id, index, g.start);
      }, LONG_PRESS_MS);
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      if (!g.moved && Math.hypot(ev.clientX - g.start[0], ev.clientY - g.start[1]) < (ev.pointerType === "mouse" ? 2 : TOUCH_SLOP)) return;
      g.moved = true;
      if (g.timer) {
        clearTimeout(g.timer);
        g.timer = null;
      }
      g.last = apply(g, latest.current.toWorld(ev.clientX, ev.clientY), ev.altKey, ev.shiftKey);
      latest.current.onPreview(g.last);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === g.pointerId) end(ev.type === "pointerup");
    };
    // A second finger (or any other pointer) makes it a pinch of the map: the handle lets go.
    const onOtherDown = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) end(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        end(false);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("pointerdown", onOtherDown, true);
    window.addEventListener("keydown", onKey, true);
    stopRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("pointerdown", onOtherDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  };

  const shape = objectShape(o, ctx);
  if (!shape) return null;
  const frame = `translate(${o.x} ${o.y}) rotate(${o.rotationDeg})`;
  const top = o.kind === "water" || isRoundObject(o) ? null : topCentre(o, ctx);
  const lineBox = shape.type === "line" ? lineFrame(shape.points, shape.width) : null;
  // The knob keeps its 44 px target clear of the corners' targets, also on a narrow rect.
  const knobOffset = isRectObject(o) ? rotateOffset(o.widthCm * s) : ROTATE_OFFSET;

  return (
    <g data-site-handles aria-hidden="true" className="touch-none">
      <g transform={frame}>
        {lineBox && (
          // The line's frame, so the knob above it is visibly attached to this line.
          <rect
            data-site-line-frame
            x={lineBox.x}
            y={lineBox.y}
            width={lineBox.width}
            height={lineBox.height}
            fill="none"
            strokeWidth={1}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
            className="pointer-events-none stroke-garden-600/70 dark:stroke-garden-300/70"
          />
        )}
        {top && (
          <g transform={`translate(${top[0]} ${top[1]})`}>
            <g style={SCREEN} data-site-handle="rotate" onPointerDown={(e) => begin(e, "rotate")}>
              <line y2={-knobOffset + 13} strokeWidth={1.5} className="stroke-garden-600 dark:stroke-garden-300" />
              <g transform={`translate(0 ${-knobOffset})`}>
                <circle r={13} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
                <RotateCw x={-7} y={-7} size={14} strokeWidth={2.25} className="text-garden-700 dark:text-garden-200" />
                <circle r={HIT_R} fill="transparent" style={{ cursor: "grab" }} />
              </g>
            </g>
          </g>
        )}
        {isRectObject(o) && CORNERS.map((corner) => {
          const sx = corner[1] === "e" ? 1 : -1;
          const sy = corner[0] === "s" ? 1 : -1;
          return (
            <g key={corner} transform={`translate(${sx > 0 ? o.widthCm : 0} ${sy > 0 ? o.heightCm : 0})`}>
              <g style={SCREEN} data-site-handle={`resize-${corner}`} onPointerDown={(e) => begin(e, "resize", { corner })}>
                <rect x={-6} y={-6} width={12} height={12} rx={2} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
                {/* The target sits mostly outside the corner, so the body of a small object stays draggable. */}
                <circle cx={sx * HIT_OUT} cy={sy * HIT_OUT} r={HIT_R} fill="transparent" style={{ cursor: resizeCursor(Math.atan2(sy, sx) * 180 / Math.PI + o.rotationDeg) }} />
              </g>
            </g>
          );
        })}
        {isRoundObject(o) && (
          <g transform={`translate(${o.diameterCm / 2} 0)`}>
            <g style={SCREEN} data-site-handle="radius" onPointerDown={(e) => begin(e, "resize")}>
              <rect x={-6} y={-6} width={12} height={12} rx={2} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
              <circle cx={HIT_OUT} r={HIT_R} fill="transparent" style={{ cursor: resizeCursor(o.rotationDeg) }} />
            </g>
          </g>
        )}
        {isLineObject(o) && <LineHandles o={o} s={s} canInsert={canInsert} begin={begin} onMenu={(i, e) => {
          e.preventDefault();
          if (gesture.current) end(false);
          latest.current.onVertexMenu(o.id, i, [e.clientX, e.clientY]);
        }} />}
      </g>
    </g>
  );
});

/** The bounds of a line's points in its own frame, widened by half its width. */
function lineFrame(points: readonly SitePoint[], width: number) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const h = width / 2;
  return { x: minX - h, y: minY - h, width: maxX - minX + width, height: maxY - minY + width };
}

/** How far above a rect (px) the knob hangs so its target never overlaps the corners' (both 44 px, corners pushed out by HIT_OUT). */
export function rotateOffset(widthPx: number): number {
  const across = widthPx / 2 + HIT_OUT;
  return Math.max(ROTATE_OFFSET, HIT_OUT + Math.sqrt(Math.max(0, (2 * HIT_R) ** 2 - across ** 2)));
}

const RESIZE_CURSORS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const;
/** The resize cursor nearest to a direction on screen (degrees, clockwise from east, y down). */
export function resizeCursor(deg: number): (typeof RESIZE_CURSORS)[number] {
  const d = ((deg % 180) + 180) % 180;
  return RESIZE_CURSORS[Math.round(d / 45) % 4];
}

function LineHandles({ o, s, canInsert, begin, onMenu }: {
  o: SiteLineObject; s: number; canInsert: boolean;
  begin: (e: ReactPointerEvent, edit: HandleEdit, extra?: { index?: number; base?: SiteObject }) => void;
  onMenu: (index: number, e: ReactMouseEvent) => void;
}) {
  const n = o.points.length;
  const segments = lineSegments(o);
  return (
    <>
      {canInsert && Array.from({ length: segments }, (_, i) => {
        const a = o.points[i];
        const b = o.points[(i + 1) % n];
        // Room for a 44 px "+" between two 44 px vertex targets.
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) * s < 4 * HIT_R) return null;
        const inserted = insertLinePoint(o, i);
        return (
          <g key={`m${i}`} transform={`translate(${(a[0] + b[0]) / 2} ${(a[1] + b[1]) / 2})`}>
            <g style={SCREEN} data-site-handle="insert">
              <circle r={8} strokeWidth={1.5} className="fill-white/90 stroke-garden-600 dark:fill-gray-900/90 dark:stroke-garden-300" />
              <path d="M-4 0 H4 M0 -4 V4" strokeWidth={1.8} strokeLinecap="round" className="stroke-garden-700 dark:stroke-garden-200" />
              <circle
                r={HIT_R}
                fill="transparent"
                style={{ cursor: "copy" }}
                onPointerDown={(e) => inserted && begin(e, "insert", { index: i + 1, base: inserted })}
              />
            </g>
          </g>
        );
      })}
      {o.points.map(([x, y], i) => (
        <g key={`v${i}`} transform={`translate(${x} ${y})`}>
          <g style={SCREEN} data-site-handle="vertex" data-index={i}>
            <circle r={7} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
            <circle
              r={HIT_R}
              fill="transparent"
              style={{ cursor: "move" }}
              onPointerDown={(e) => begin(e, "vertex", { index: i })}
              onContextMenu={(e) => onMenu(i, e)}
            />
          </g>
        </g>
      ))}
    </>
  );
}
