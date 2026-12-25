import { memo, useEffect, useRef, useState, type RefObject } from "react";
import type { SiteLineObject, SitePoint } from "@/types/site";
import { screenScaled } from "./SiteObjectShape";

/** The line being drawn (§7.1, Draw mode): its kind and the vertices so far, in world cm. */
export interface DrawState {
  kind: SiteLineObject["kind"];
  points: SitePoint[];
}

/** Within this many screen px of the first point, a tap closes a fence (§7.1). */
export const CLOSE_PX = 20;

interface Props {
  draw: DrawState;
  svgRef: RefObject<SVGSVGElement | null>;
  /** Client px → world cm, snapped as a tap would be. */
  toWorld: (clientX: number, clientY: number, alt: boolean) => SitePoint;
}

const LOOK: Record<DrawState["kind"], string> = {
  path: "stroke-gray-500 dark:stroke-gray-300",
  irrigation: "stroke-water-500 dark:stroke-water-300",
  fence: "stroke-gray-700 dark:stroke-gray-200",
};

/**
 * Draw mode's overlay: the vertices placed so far, and a live segment from
 * the last one to the pointer (mouse and pen; a finger has no hover). The
 * hover lives here, so a mouse move renders this layer only, never the
 * objects. A fence with three points marks its first point: a tap there
 * closes the shape.
 */
export const SiteDrawLayer = memo(function SiteDrawLayer({ draw, svgRef, toWorld }: Props) {
  const [hover, setHover] = useState<SitePoint | null>(null);
  const toWorldRef = useRef(toWorld);
  useEffect(() => {
    toWorldRef.current = toWorld;
  });

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    let frame: number | null = null;
    let last: PointerEvent | null = null;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      last = e;
      frame ??= requestAnimationFrame(() => {
        frame = null;
        if (last) setHover(toWorldRef.current(last.clientX, last.clientY, last.altKey));
      });
    };
    const onLeave = () => setHover(null);
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerleave", onLeave);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      svg.removeEventListener("pointermove", onMove);
      svg.removeEventListener("pointerleave", onLeave);
    };
  }, [svgRef]);

  const { points, kind } = draw;
  const d = points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join(" ");
  const tail = points.at(-1);
  const closable = kind === "fence" && points.length >= 3;
  return (
    <g data-site-draw aria-hidden="true" className="pointer-events-none">
      {points.length > 1 && (
        <path d={d} fill="none" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" className={LOOK[kind]} />
      )}
      {tail && hover && (
        <line x1={tail[0]} y1={tail[1]} x2={hover[0]} y2={hover[1]} strokeWidth={2} strokeDasharray="6 4" vectorEffect="non-scaling-stroke" className="stroke-garden-600 dark:stroke-garden-300" />
      )}
      {closable && (
        <circle style={screenScaled(points[0][0], points[0][1])} r={CLOSE_PX} strokeWidth={2} strokeDasharray="4 3" className="fill-garden-500/10 stroke-garden-600 dark:stroke-garden-300" />
      )}
      {points.map(([x, y], i) => (
        <circle key={i} style={screenScaled(x, y)} r={i === 0 ? 6 : 5} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
      ))}
    </g>
  );
});
