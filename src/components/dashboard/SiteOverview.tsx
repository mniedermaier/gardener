import { memo, useMemo, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import type { Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { SiteLayer } from "@/types/site";
import { objectBounds, objectShape, siteCtx, type Rect, type SiteBedStatus, type SiteCtx } from "@/lib/site";
import { usePlantName } from "@/hooks/usePlantName";
import { SiteDefs, sortedObjects } from "@/components/site/SiteRenderer";
import { SiteObjectShape } from "@/components/site/SiteObjectShape";
import { SiteImageLayer } from "@/components/site/SiteImageLayer";
import { useSiteImage } from "@/components/site/useSiteImage";
import { zoomBucket } from "@/components/site/renderProbe";
import { bedMapLabel, Pin, pinsOf } from "./mapPins";

/** Room above the plan for the pins of the top beds (screen px). */
const PAD_TOP = 34;
/** Room below for the names of the bottom beds. */
const PAD_BOTTOM = 22;
const PAD_X = 8;
/** Every bed link is at least this big in screen px (§11 tap targets). */
export const MIN_TARGET_PX = 44;
/** No closer than the editor's closest zoom (a 30 cm cell = 120 px). */
const MAX_SCALE = 4;
/** Image opacity on Heute (§11 item 3): context, not content. */
const DASHBOARD_IMAGE_OPACITY = 0.4;

/** Whether the garden's map has at least one bed placed (then Heute shows the site plan, §11). */
export function hasPlacedBed(garden: Pick<Garden, "beds" | "site">): boolean {
  const site = garden.site;
  if (!site || site.version !== 1) return false;
  const ids = new Set(garden.beds.map((b) => b.id));
  return site.objects.some((o) => o.kind === "bed" && ids.has(o.bedId));
}

export interface OverviewLayout {
  /** px per cm. */
  s: number;
  tx: number;
  ty: number;
  width: number;
  height: number;
}

/**
 * Fits the plan's objects into `width` × `maxHeight` px with room for pins
 * above and names below. The aerial image does not count: it is context and
 * is clipped to the plan, so a large photo never shrinks the beds.
 */
export function layoutOverview(bounds: Rect, width: number, maxHeight: number): OverviewLayout {
  const bw = Math.max(bounds.width, 1);
  const bh = Math.max(bounds.height, 1);
  const s = Math.max(1e-3, Math.min(MAX_SCALE, (width - 2 * PAD_X) / bw, (maxHeight - PAD_TOP - PAD_BOTTOM) / bh));
  const height = Math.ceil(bh * s + PAD_TOP + PAD_BOTTOM);
  return { s, tx: (width - bw * s) / 2 - bounds.x * s, ty: PAD_TOP - bounds.y * s, width, height };
}

/** A bed's tap target in screen px: its rotated bounds, grown about the centre to at least 44 × 44 px. */
export function bedTarget(b: Rect, l: Pick<OverviewLayout, "s" | "tx" | "ty">): Rect {
  const x = b.x * l.s + l.tx;
  const y = b.y * l.s + l.ty;
  const w = b.width * l.s;
  const h = b.height * l.s;
  const tw = Math.max(w, MIN_TARGET_PX);
  const th = Math.max(h, MIN_TARGET_PX);
  return { x: x - (tw - w) / 2, y: y - (th - h) / 2, width: tw, height: th };
}

interface Props {
  garden: Garden & { site: SiteLayer };
  gridCellSizeCm: number;
  status: Map<string, SiteBedStatus>;
  plantMap: Map<string, Plant>;
  width: number;
  maxHeight: number;
  showImage: boolean;
}

interface BedLink {
  id: string;
  bedId: string;
  label: string;
  /** Rotated bounds in screen px. */
  box: Rect;
  target: Rect;
  pins: ReturnType<typeof pinsOf>;
  tasks: number;
}

/**
 * The dashboard's site plan (§11): the map read-only, fitted to the card,
 * from the aerial image's thumbnail. Only the beds are targets — each a link
 * to the planner, padded to 44 px, the smaller bed on top where targets
 * overlap; pins sit above each bed's rotated bounds and never rotate. The
 * background, the other objects and the image are decoration (page scroll).
 */
export const SiteOverview = memo(function SiteOverview({ garden, gridCellSizeCm, status, plantMap, width, maxHeight, showImage }: Props) {
  const { t } = useTranslation();
  const plantName = usePlantName();
  const site = garden.site;
  const ctx: SiteCtx = useMemo(() => siteCtx(garden, gridCellSizeCm), [garden, gridCellSizeCm]);
  const objects = useMemo(() => sortedObjects(site.objects).filter((o) => objectShape(o, ctx)), [site.objects, ctx]);
  const bounds = useMemo(() => {
    let r: Rect | null = null;
    for (const o of objects) {
      const b = objectBounds(o, ctx);
      r = r ? union(r, b) : b;
    }
    return r ?? { x: 0, y: 0, width: 100, height: 100 };
  }, [objects, ctx]);
  const layout = useMemo(() => layoutOverview(bounds, width, maxHeight), [bounds, width, maxHeight]);

  const image = showImage && site.image && !site.image.hidden ? site.image : null;
  // Always the 768 px thumbnail (§11 item 1); it falls back to the image and makes the thumbnail once.
  const resolved = useSiteImage(image?.ref, { thumb: true });

  const links = useMemo((): BedLink[] => {
    const out: BedLink[] = [];
    for (const o of objects) {
      if (o.kind !== "bed") continue;
      const bed = ctx.beds.get(o.bedId)!;
      const b = objectBounds(o, ctx);
      const s = status.get(bed.id);
      out.push({
        id: o.id,
        bedId: bed.id,
        label: bedMapLabel(bed, s, t, plantName),
        box: { x: b.x * layout.s + layout.tx, y: b.y * layout.s + layout.ty, width: b.width * layout.s, height: b.height * layout.s },
        target: bedTarget(b, layout),
        pins: pinsOf(s),
        tasks: s?.tasks ?? 0,
      });
    }
    // The bigger bed first: where padded targets overlap, the smaller one lies on top and stays reachable.
    return out.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height || (a.id < b.id ? -1 : 1));
  }, [objects, ctx, status, t, plantName, layout]);

  const idPrefix = `dash-${garden.id.replace(/[^a-zA-Z0-9_-]/g, "")}-`;
  const zoom = zoomBucket(layout.s);
  const world: CSSProperties = { ["--k" as string]: String(1 / layout.s) };

  return (
    <svg
      role="group"
      aria-label={t("dashboard.mapLabel")}
      width={layout.width}
      height={layout.height}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      className="block overflow-visible select-none"
      data-site-overview
    >
      <SiteDefs site={site} ctx={ctx} plantMap={plantMap} idPrefix={idPrefix} />
      <defs>
        <clipPath id={`${idPrefix}clip`}>
          <rect width={layout.width} height={layout.height} rx={6} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${idPrefix}clip)`}>
        <g transform={`matrix(${layout.s} 0 0 ${layout.s} ${layout.tx} ${layout.ty})`} style={world} aria-hidden="true" className="pointer-events-none">
          {image && resolved.status === "ready" && (
            <SiteImageLayer
              image={{ ...image, opacity: DASHBOARD_IMAGE_OPACITY }}
              src={resolved.src}
              status={resolved.status}
              idPrefix={idPrefix}
              mode="show"
              missingLabel=""
            />
          )}
          {objects.map((o) => (
            <SiteObjectShape
              key={o.id}
              object={o}
              bed={o.kind === "bed" ? ctx.beds.get(o.bedId) : undefined}
              cellCm={gridCellSizeCm}
              zoom={zoom}
              plantMap={plantMap}
              idPrefix={idPrefix}
              interactive={false}
            />
          ))}
        </g>
      </g>
      {links.map((l) => (
        <Link
          key={l.id}
          to={`/planner?bed=${encodeURIComponent(l.bedId)}`}
          aria-label={l.label}
          className="group outline-none"
          data-site-overview-bed={l.bedId}
        >
          <title>{l.label}</title>
          <rect data-hit x={l.target.x} y={l.target.y} width={l.target.width} height={l.target.height} fill="transparent" />
          {/* Hover and keyboard focus: a ring around the bed itself (outline on SVG is unreliable). */}
          <rect
            x={l.box.x - 3}
            y={l.box.y - 3}
            width={l.box.width + 6}
            height={l.box.height + 6}
            rx={4}
            fill="none"
            strokeWidth={2}
            className="pointer-events-none stroke-garden-600 opacity-0 transition-opacity duration-150 group-hover:opacity-60 group-focus-visible:opacity-100 motion-reduce:transition-none dark:stroke-garden-300"
          />
          {l.pins.length > 0 && (
            // Above the bed's rotated bounds, upright; part of the link (no target of its own).
            <foreignObject x={l.box.x + l.box.width / 2 - 60} y={l.box.y - 30} width={120} height={28} aria-hidden="true" data-site-overview-pins>
              <div className="flex h-full items-end justify-center gap-1">
                {l.pins.map((k) => <Pin key={k} kind={k} count={k === "task" ? l.tasks : undefined} />)}
              </div>
            </foreignObject>
          )}
        </Link>
      ))}
    </svg>
  );
});

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}
