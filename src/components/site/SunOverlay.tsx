import { memo, useRef, type PointerEvent as ReactPointerEvent } from "react";
import type { SitePoint } from "@/types/site";
import { normalizeDeg, snapAngle } from "@/lib/site";
import { siteDirection, type SunSample } from "@/lib/sunlight";

/**
 * The sun on the map (docs/design/property-map.md §9.1): the sun path as a
 * dial around the visible map, the sun at the chosen time and the shadow
 * direction from its centre (screen space, `SunDial`), and the shadows of
 * objects with a height (world space, `SiteShadows`). Neither is a pointer
 * target, except the north needle while "Set north" runs.
 */

/** The sun's path is drawn on the dial with the horizon on the ring and the zenith at the centre. */
export function dialPoint(c: SitePoint, radius: number, azimuthDeg: number, altitudeDeg: number, northDeg: number): SitePoint {
  const d = siteDirection(azimuthDeg, northDeg);
  const r = radius * (1 - Math.max(0, Math.min(90, altitudeDeg)) / 90);
  return [c[0] + d.x * r, c[1] + d.y * r];
}

/** The dial's ring: inside the box, clear of the corner controls. */
export function dialRadius(size: { w: number; h: number }): number {
  return Math.max(40, Math.min(size.w, size.h) / 2 - 40);
}

interface DialProps {
  size: { w: number; h: number };
  northDeg: number;
  /** Sunrise to sunset; empty on a polar day or night, without a location, or in "Set north" alone. */
  path: SunSample[];
  /** The sun at the chosen time (null: no sun to show). */
  sun: SunSample | null;
  /** "N" as the language writes it. */
  northLabel: string;
  /** "Set north": the needle on the ring can be turned; called with the new angle while dragging. */
  onNorth?: (deg: number) => void;
  /** 15° steps while turning the needle (the map's snap; Alt frees). */
  snap?: boolean;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export const SunDial = memo(function SunDial({ size, northDeg, path, sun, northLabel, onNorth, snap = true }: DialProps) {
  const dragging = useRef<number | null>(null);
  if (size.w <= 0 || size.h <= 0) return null;
  const c: SitePoint = [size.w / 2, size.h / 2];
  const R = dialRadius(size);
  const points = path.map((p) => dialPoint(c, R, p.azimuthDeg, p.altitudeDeg, northDeg));
  const hours = path.filter((p) => p.time.getMinutes() === 0 && p.time.getSeconds() === 0);
  const north = siteDirection(0, northDeg);
  const ring: SitePoint = [c[0] + north.x * R, c[1] + north.y * R];
  const sunAt = sun ? dialPoint(c, R, sun.azimuthDeg, sun.altitudeDeg, northDeg) : null;
  // The shadow falls away from the sun: an arrow from the centre, a third of the ring long.
  const toSun = sun ? siteDirection(sun.azimuthDeg, northDeg) : null;
  const arrowLen = R * 0.38;
  const tip: SitePoint | null = toSun ? [c[0] - toSun.x * arrowLen, c[1] - toSun.y * arrowLen] : null;

  const angleAt = (e: ReactPointerEvent) => {
    const box = (e.currentTarget as Element).closest("svg")!.getBoundingClientRect();
    const dx = e.clientX - box.left - c[0];
    const dy = e.clientY - box.top - c[1];
    const deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
    return snap && !e.altKey ? snapAngle(deg, 15) : normalizeDeg(Math.round(deg));
  };

  return (
    <svg
      width={size.w}
      height={size.h}
      className="pointer-events-none absolute inset-0"
      aria-hidden="true"
      data-site-sun-dial
    >
      <circle cx={c[0]} cy={c[1]} r={R} fill="none" strokeWidth={1.5} strokeDasharray="3 6" className="stroke-gray-600/60 dark:stroke-gray-300/50" />
      {!onNorth && <text
        x={r1(c[0] + north.x * (R + 14))}
        y={r1(c[1] + north.y * (R + 14))}
        textAnchor="middle"
        dominantBaseline="central"
        paintOrder="stroke"
        strokeWidth={3}
        className="fill-gray-800 stroke-white text-xs font-semibold dark:fill-gray-100 dark:stroke-gray-900"
      >
        {northLabel}
      </text>}
      {points.length > 1 && (
        <polyline
          data-site-sun-path
          points={points.map((p) => `${r1(p[0])},${r1(p[1])}`).join(" ")}
          fill="none"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="stroke-amber-500/80 dark:stroke-amber-300/70"
        />
      )}
      {hours.map((p) => {
        const [x, y] = dialPoint(c, R, p.azimuthDeg, p.altitudeDeg, northDeg);
        return <circle key={p.time.getTime()} cx={r1(x)} cy={r1(y)} r={3} className="fill-amber-600 dark:fill-amber-300" />;
      })}
      {tip && (
        <g data-site-shadow-arrow className="stroke-gray-800 dark:stroke-gray-100" strokeWidth={2.5} strokeLinecap="round">
          <line x1={c[0]} y1={c[1]} x2={r1(tip[0])} y2={r1(tip[1])} />
          <ArrowHead tip={tip} dir={[-toSun!.x, -toSun!.y]} />
        </g>
      )}
      {sunAt && (
        <g data-site-sun-marker transform={`translate(${r1(sunAt[0])} ${r1(sunAt[1])})`}>
          {Array.from({ length: 8 }, (_, i) => {
            const a = (i * Math.PI) / 4;
            return <line key={i} x1={Math.cos(a) * 12} y1={Math.sin(a) * 12} x2={Math.cos(a) * 16} y2={Math.sin(a) * 16} strokeWidth={2} strokeLinecap="round" className="stroke-amber-600 dark:stroke-amber-300" />;
          })}
          <circle r={9} strokeWidth={2} className="fill-amber-400 stroke-white dark:fill-amber-300 dark:stroke-gray-900" />
        </g>
      )}
      {onNorth && (
        <g data-site-north-needle>
          <line x1={c[0]} y1={c[1]} x2={r1(ring[0])} y2={r1(ring[1])} strokeWidth={3} strokeLinecap="round" className="stroke-garden-700 dark:stroke-garden-300" />
          <circle cx={c[0]} cy={c[1]} r={5} className="fill-garden-700 dark:fill-garden-300" />
          {/* The knob: 28 px, inside a 44 px target; dragged around the ring. */}
          <g
            transform={`translate(${r1(ring[0])} ${r1(ring[1])})`}
            className="pointer-events-auto cursor-grab touch-none active:cursor-grabbing"
            style={{ touchAction: "none" }}
            data-site-north-knob
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              dragging.current = e.pointerId;
              try {
                (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
              } catch {
                /* the pointer is gone */
              }
            }}
            onPointerMove={(e) => {
              if (dragging.current !== e.pointerId) return;
              onNorth(angleAt(e));
            }}
            onPointerUp={(e) => {
              if (dragging.current === e.pointerId) dragging.current = null;
            }}
            onPointerCancel={() => { dragging.current = null; }}
          >
            <circle r={22} fill="transparent" />
            <circle r={14} strokeWidth={2} className="fill-white stroke-garden-700 dark:fill-gray-800 dark:stroke-garden-300" />
            <text textAnchor="middle" dominantBaseline="central" className="fill-garden-800 text-xs font-bold select-none dark:fill-garden-200">{northLabel}</text>
          </g>
        </g>
      )}
    </svg>
  );
});

function ArrowHead({ tip, dir }: { tip: SitePoint; dir: [number, number] }) {
  const len = Math.hypot(dir[0], dir[1]) || 1;
  const ux = dir[0] / len;
  const uy = dir[1] / len;
  const back: SitePoint = [tip[0] - ux * 10, tip[1] - uy * 10];
  const left: SitePoint = [back[0] - uy * 6, back[1] + ux * 6];
  const right: SitePoint = [back[0] + uy * 6, back[1] - ux * 6];
  return <polyline points={[left, tip, right].map((p) => `${r1(p[0])},${r1(p[1])}`).join(" ")} fill="none" strokeLinejoin="round" />;
}

/**
 * Shadow footprints in world cm, over the objects (shade on a bed is what
 * matters), never a target. Opaque fills inside one translucent group: where
 * two shadows overlap the shade stays the same, as in the garden.
 */
export const SiteShadows = memo(function SiteShadows({ shadows }: { shadows: Array<{ id: string; polygons: SitePoint[][] }> }) {
  if (shadows.length === 0) return null;
  return (
    <g data-site-shadows aria-hidden="true" className="pointer-events-none fill-gray-900 opacity-15 dark:fill-black dark:opacity-35">
      {shadows.flatMap((s) => s.polygons.map((poly, i) => (
        <polygon key={`${s.id}-${i}`} data-site-shadow={s.id} points={poly.map((p) => p.join(",")).join(" ")} />
      )))}
    </g>
  );
});
