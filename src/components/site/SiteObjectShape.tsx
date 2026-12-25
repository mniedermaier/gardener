import { memo, type CSSProperties, type ReactNode } from "react";
import type { Bed, EnvironmentType } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { SiteObject } from "@/types/site";
import { bedCellCm } from "@/lib/plantCounts";
import { bedFootprintCm, centreOf, DEFAULT_LABEL_FONT_CM, mapBedName, MARKER_DIAMETER_CM, objectBounds, type SiteCtx } from "@/lib/site";
import { KIND_ICON } from "./kinds";
import { SiteBedContents } from "./SiteBedContents";
import { bucketScale, cellDetail, useRenderProbe } from "./renderProbe";

interface Props {
  object: SiteObject;
  /** The placed bed (beds only): its size, crops and frame. */
  bed?: Bed;
  /** The global cell size (gridCellSizeCm); a bed with its own cellSizeCm uses that (bedCellCm). */
  cellCm: number;
  /** Zoom bucket (renderProbe.zoomBucket): the only zoom input, so pans and small zooms do not re-render. */
  zoom: number;
  plantMap: Map<string, Plant>;
  /** Prefix of this renderer's <defs> ids (patterns, plant symbols). */
  idPrefix: string;
  /** Read-only renderer (dashboard): no hit areas. */
  interactive: boolean;
  /** Bed names under the beds; off where the caller places its own (the dashboard overview). */
  names?: boolean;
}

/** Counter-scaled content: `size` screen px whatever the zoom (reads --k = 1/s from the root group). */
export function screenScaled(x: number, y: number): CSSProperties {
  return { transform: `translate(${x}px, ${y}px) scale(var(--k, 1))` };
}

const STROKE = { vectorEffect: "non-scaling-stroke" } as const;

/** Frame per environment, as on the dashboard map (§6.5): soil, a wooden frame, glass. */
const BED_FRAME: Record<EnvironmentType, { className: string; width: number; dash?: string; glass?: boolean; round?: boolean }> = {
  outdoor_bed: { className: "stroke-earth-400/80 dark:stroke-earth-500/60", width: 1 },
  raised_bed: { className: "stroke-earth-500/80 dark:stroke-earth-400/70", width: 3 },
  greenhouse: { className: "stroke-earth-400/70 dark:stroke-earth-500/50", width: 1, glass: true },
  polytunnel: { className: "stroke-earth-400/70 dark:stroke-earth-500/50", width: 1, glass: true, round: true },
  cold_frame: { className: "stroke-earth-400/70 dark:stroke-earth-500/50", width: 1, glass: true },
  container: { className: "stroke-earth-500/70 dark:stroke-earth-400/70", width: 2, round: true },
  windowsill: { className: "stroke-gray-400 dark:stroke-white/25", width: 2 },
  vertical: { className: "stroke-earth-500/70 dark:stroke-earth-400/60", width: 2, dash: "6 4" },
};

/** A scalloped crown outline (shrubs), centred on the origin. */
function scallopPath(r: number, bumps = 10): string {
  const pts = Array.from({ length: bumps }, (_, i) => {
    const a = (2 * Math.PI * i) / bumps;
    return [Math.cos(a) * r * 0.88, Math.sin(a) * r * 0.88];
  });
  const chord = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  const ar = (chord / 2) * 1.15;
  return `M${pts[0][0]} ${pts[0][1]}` + pts.map((_, i) => {
    const [x, y] = pts[(i + 1) % bumps];
    return ` A${ar} ${ar} 0 0 1 ${x} ${y}`;
  }).join("") + "Z";
}

/**
 * One map object, drawn in its local frame (`translate(x y) rotate(r)`), plus
 * its upright icon and name in world space. Memoised on the object, its bed,
 * the cell size and the zoom bucket (§6.4): dnd-kit's transform and the live
 * pan/zoom never reach it.
 */
export const SiteObjectShape = memo(function SiteObjectShape({ object: o, bed, cellCm, zoom, plantMap, idPrefix, interactive, names = true }: Props) {
  useRenderProbe("shape", o.id);
  const ctx: SiteCtx = { beds: new Map(bed ? [[bed.id, bed]] : []), gridCellSizeCm: cellCm };
  if (o.kind === "bed" && !bed) return null;
  const s = bucketScale(zoom);
  const b = objectBounds(o, ctx);
  const [cx, cy] = centreOf(o, ctx);
  const screenMin = Math.min(b.width, b.height) * s;
  const Icon = KIND_ICON[o.kind];
  const showIcon = o.kind !== "bed" && o.kind !== "label" && o.kind !== "path" && o.kind !== "fence" && o.kind !== "irrigation" && screenMin >= 26;
  const frame = `translate(${o.x} ${o.y}) rotate(${o.rotationDeg})`;

  let body: ReactNode = null;
  switch (o.kind) {
    case "bed": {
      const fp = bedFootprintCm(bed!, cellCm);
      // The bed's own cell size (square and free beds), else the global one (cellCm).
      const bedCm = bedCellCm(bed!, cellCm);
      const look = BED_FRAME[bed!.environmentType ?? "outdoor_bed"];
      const rx = look.round ? Math.min(fp.widthCm, fp.heightCm) * 0.25 : Math.min(fp.widthCm, fp.heightCm) * 0.04;
      body = (
        <>
          {look.glass && (
            <rect x={-8} y={-8} width={fp.widthCm + 16} height={fp.heightCm + 16} rx={rx + 8} fill="none" strokeWidth={2} {...STROKE} className="stroke-water-400/80 dark:stroke-water-300/50" />
          )}
          <rect width={fp.widthCm} height={fp.heightCm} rx={rx} fill={`url(#${idPrefix}soil)`} />
          <SiteBedContents bed={bed!} cellCm={bedCm} detail={cellDetail(bedCm * s)} plantMap={plantMap} symbolPrefix={`${idPrefix}pi-`} />
          <rect width={fp.widthCm} height={fp.heightCm} rx={rx} fill="none" strokeWidth={look.width} strokeDasharray={look.dash} {...STROKE} className={look.className} />
        </>
      );
      break;
    }
    case "greenhouse":
      body = <rect width={o.widthCm} height={o.heightCm} rx={Math.min(o.widthCm, o.heightCm) * 0.03} strokeWidth={2} {...STROKE} className="fill-water-300/20 stroke-water-500 dark:fill-water-400/10 dark:stroke-water-300/70" />;
      break;
    case "building":
      body = (
        <>
          <rect width={o.widthCm} height={o.heightCm} className="fill-gray-200/70 dark:fill-white/10" />
          <rect width={o.widthCm} height={o.heightCm} fill={`url(#${idPrefix}hatch)`} strokeWidth={1.5} {...STROKE} className="stroke-gray-500 dark:stroke-gray-400" />
        </>
      );
      break;
    case "pot": {
      const r = o.diameterCm / 2;
      body = (
        <>
          <circle r={r} strokeWidth={3} {...STROKE} className="fill-earth-200/80 stroke-earth-500 dark:fill-earth-700/40 dark:stroke-earth-400/80" />
          <circle r={r * 0.72} className="fill-earth-300/40 dark:fill-earth-600/30" />
        </>
      );
      break;
    }
    case "tree": {
      const r = o.diameterCm / 2;
      body = (
        <>
          <circle r={r} strokeWidth={1.5} {...STROKE} className="fill-garden-500/25 stroke-garden-700/50 dark:fill-garden-400/15 dark:stroke-garden-300/40" />
          {!showIcon && <circle r={Math.max(5, r * 0.08)} className="fill-earth-600 dark:fill-earth-400" />}
        </>
      );
      break;
    }
    case "shrub":
      body = <path d={scallopPath(o.diameterCm / 2)} strokeWidth={1.5} {...STROKE} className="fill-garden-500/30 stroke-garden-700/60 dark:fill-garden-400/20 dark:stroke-garden-300/50" />;
      break;
    case "water":
      body = <circle r={MARKER_DIAMETER_CM / 2} strokeWidth={1.5} {...STROKE} className="fill-water-400/60 stroke-water-600 dark:fill-water-400/30 dark:stroke-water-300" />;
      break;
    case "label": {
      const fs = o.fontSizeCm ?? DEFAULT_LABEL_FONT_CM;
      const w = Math.max(1, [...o.text].length) * fs * 0.6;
      body = (
        <>
          <rect x={-w / 2 - fs * 0.3} y={-fs * 0.7} width={w + fs * 0.6} height={fs * 1.4} rx={fs * 0.7} className="fill-white/85 stroke-gray-300 dark:fill-gray-900/85 dark:stroke-white/15" strokeWidth={1} {...STROKE} />
          <text textAnchor="middle" dominantBaseline="central" fontSize={fs} className="fill-gray-800 font-medium dark:fill-gray-100">{o.text}</text>
        </>
      );
      break;
    }
    case "path":
    case "irrigation":
    case "fence": {
      const d = o.points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join(" ") + (o.closed ? " Z" : "");
      const look = o.kind === "path"
        ? { className: "stroke-gray-300 dark:stroke-white/20", width: o.widthCm, dash: undefined, scaling: true }
        : o.kind === "irrigation"
          ? { className: "stroke-water-500 dark:stroke-water-300", width: 2, dash: "6 4", scaling: false }
          : { className: "stroke-gray-600 dark:stroke-gray-300", width: 2, dash: undefined, scaling: false };
      body = (
        <path
          d={d}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={look.width}
          strokeDasharray={look.dash}
          vectorEffect={look.scaling ? undefined : "non-scaling-stroke"}
          className={look.className}
        />
      );
      break;
    }
  }

  // Bed names under the bed, upright and in screen px: whole on a wide bed, cut to the
  // bed's width with an ellipsis on a small one, none on a tiny one (mapBedName).
  const name = names && o.kind === "bed" ? mapBedName(bed!.name, b.width * s) : null;

  return (
    <g>
      <g transform={frame}>{body}</g>
      {showIcon && (
        <g style={screenScaled(cx, cy)} aria-hidden="true">
          <Icon x={-8} y={-8} size={16} strokeWidth={2} className="text-gray-700 dark:text-gray-200" />
        </g>
      )}
      {name && (
        <text
          style={screenScaled(cx, b.y + b.height)}
          y={14}
          textAnchor="middle"
          paintOrder="stroke"
          strokeWidth={3}
          strokeLinejoin="round"
          className="pointer-events-none fill-gray-700 stroke-gray-50 text-xs font-medium select-none dark:fill-gray-200 dark:stroke-gray-950"
          aria-hidden="true"
        >
          {name}
        </text>
      )}
      {/* Tiny objects at low zoom stay hittable: an invisible 44 px disc at the centre (§17). */}
      {interactive && <circle style={screenScaled(cx, cy)} r={22} fill="transparent" aria-hidden="true" />}
    </g>
  );
}, (a, b) => a.object === b.object && a.bed === b.bed && a.cellCm === b.cellCm && a.zoom === b.zoom && a.plantMap === b.plantMap
  && a.idPrefix === b.idPrefix && a.interactive === b.interactive && a.names === b.names);
