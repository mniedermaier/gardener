import { memo, useMemo, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import type { Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { SiteLayer } from "@/types/site";
import { fitName, objectBounds, objectShape, siteCtx, type Rect, type SiteBedStatus, type SiteCtx } from "@/lib/site";
import { usePlantName } from "@/hooks/usePlantName";
import { SiteDefs, sortedObjects } from "@/components/site/SiteRenderer";
import { SiteObjectShape } from "@/components/site/SiteObjectShape";
import { SiteImageLayer } from "@/components/site/SiteImageLayer";
import { useSiteImage } from "@/components/site/useSiteImage";
import { zoomBucket } from "@/components/site/renderProbe";
import { bedMapLabel, Pin, pinsOf } from "./mapPins";
import { MAP_NAME_MIN_PX } from "@/lib/site";
import type { SensorBadge } from "@/lib/sensorBadges";
import { plantsOnRows } from "@/lib/plantCounts";
import { SensorPill, useBadgeLabel, useBadgeText } from "@/components/site/SensorBadges";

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

/** Bed names under the beds (screen px): 12 px text, a line of 14 px, 2 px below the bed. */
const NAME_LINE = 14;
const NAME_GAP = 2;
/** A name may be this much wider than its bed before it is cut. */
const NAME_MIN_WIDTH = 56;

export interface PlacedName {
  bedId: string;
  text: string;
  x: number;
  y: number;
  width: number;
}

/**
 * Short, upright names under the beds, in planner order: each cut to its bed's
 * width (at least 56 px) with an ellipsis, and left out where it would leave
 * the plan or cover another name, another bed or its pins. Pure (tests).
 */
export function placeNames(
  beds: ReadonlyArray<{ bedId: string; name: string; box: Rect; pinsBox: Rect | null }>,
  width: number,
  height: number,
): PlacedName[] {
  const out: PlacedName[] = [];
  const taken: Rect[] = [];
  for (const b of beds) {
    const { text, width: w } = fitName(b.name, Math.max(b.box.width, NAME_MIN_WIDTH));
    const cx = b.box.x + b.box.width / 2;
    const r: Rect = { x: cx - w / 2, y: b.box.y + b.box.height + NAME_GAP, width: w, height: NAME_LINE };
    if (r.x < 0 || r.x + r.width > width || r.y + r.height > height) continue;
    const obstacles = [
      ...taken,
      ...beds.flatMap((o) => (o.bedId === b.bedId ? [] : o.pinsBox ? [o.box, o.pinsBox] : [o.box])),
    ];
    if (obstacles.some((o) => overlaps(o, r))) continue;
    taken.push(r);
    out.push({ bedId: b.bedId, text, x: cx, y: r.y, width: w });
  }
  return out;
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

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
  /** Sensor badges of the garden (useSensorBadges): beds get theirs in the pin row, as part of the bed's link. */
  sensorBadges?: readonly SensorBadge[];
  /** When the sensor list was fetched (ages in the bed's name). */
  sensorsAt?: number;
}

interface BedLink {
  id: string;
  bedId: string;
  name: string;
  label: string;
  /** Rotated bounds in screen px. */
  box: Rect;
  target: Rect;
  pins: ReturnType<typeof pinsOf>;
  tasks: number;
  sensor?: { badge: SensorBadge; text: string };
}

/**
 * The dashboard's site plan (§11): the map read-only, fitted to the card,
 * from the aerial image's thumbnail. Only the beds are targets — each a link
 * to the planner in planner order (Tab, screen readers), plus a pointer-only
 * copy padded to 44 px, the smaller bed on top where those overlap; pins sit
 * above each bed's rotated bounds and never rotate, short names below. The
 * background, the other objects and the image are decoration (page scroll).
 */
export const SiteOverview = memo(function SiteOverview({ garden, gridCellSizeCm, status, plantMap, width, maxHeight, showImage, sensorBadges, sensorsAt = 0 }: Props) {
  const { t } = useTranslation();
  const plantName = usePlantName();
  const badgeText = useBadgeText();
  const badgeLabel = useBadgeLabel();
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
      // A bed too small for its name keeps its badge only for an open warning (the editor's rule, lib/sensorBadges).
      const badge = sensorBadges?.find((x) => x.bedId === bed.id);
      const sensor = badge && (badge.alert || b.width * layout.s >= MAP_NAME_MIN_PX) ? { badge, text: badgeText(badge) } : undefined;
      const label = bedMapLabel(bed, plantsOnRows(bed, plantMap, gridCellSizeCm), s, t, plantName);
      out.push({
        id: o.id,
        bedId: bed.id,
        name: bed.name,
        // The badge's words follow the bed's (without "open the history": the link opens the planner).
        label: sensor ? `${label} ${badgeLabel(sensor.badge, undefined, sensorsAt, { action: false })}.` : label,
        box: { x: b.x * layout.s + layout.tx, y: b.y * layout.s + layout.ty, width: b.width * layout.s, height: b.height * layout.s },
        target: bedTarget(b, layout),
        pins: pinsOf(s),
        tasks: s?.tasks ?? 0,
        ...(sensor ? { sensor } : {}),
      });
    }
    // Planner order: Tab and screen readers go through the beds as the planner lists them.
    const order = new Map(garden.beds.map((b, i) => [b.id, i]));
    return out.sort((a, b) => order.get(a.bedId)! - order.get(b.bedId)!);
  }, [objects, ctx, status, t, plantName, plantMap, gridCellSizeCm, layout, garden.beds, sensorBadges, sensorsAt, badgeText, badgeLabel]);
  // The padded targets, bigger bed first: where they overlap, the smaller one lies on top and stays reachable.
  const targets = useMemo(
    () => [...links].sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height || (a.id < b.id ? -1 : 1)),
    [links],
  );
  const names = useMemo(
    () => placeNames(links.map((l) => ({ bedId: l.bedId, name: l.name, box: l.box, pinsBox: l.pins.length || l.sensor ? pinsRect(l.box, !!l.sensor) : null })), layout.width, layout.height),
    [links, layout],
  );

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
              names={false}
            />
          ))}
        </g>
      </g>
      {names.length > 0 && (
        <g aria-hidden="true" className="pointer-events-none" data-site-overview-names>
          {names.map((n) => (
            <text
              key={n.bedId}
              x={n.x}
              y={n.y + NAME_LINE - 3}
              textAnchor="middle"
              paintOrder="stroke"
              strokeWidth={3}
              className="fill-gray-700 stroke-white text-xs font-medium dark:fill-gray-200 dark:stroke-gray-900"
              data-site-overview-name={n.bedId}
            >
              {n.text}
            </text>
          ))}
        </g>
      )}
      {/* The beds in planner order: the links Tab and screen readers reach, with the focus ring and the pins. */}
      {links.map((l) => {
        const pins = pinsRect(l.box, !!l.sensor);
        return (
          <Link
            key={l.id}
            to={`/planner?bed=${encodeURIComponent(l.bedId)}`}
            aria-label={l.label}
            className="group outline-none"
            data-site-overview-bed={l.bedId}
          >
            <title>{l.label}</title>
            <rect x={l.box.x} y={l.box.y} width={l.box.width} height={l.box.height} fill="transparent" />
            {/* Keyboard focus: a ring around the bed itself (outline on SVG is unreliable). */}
            <rect
              x={l.box.x - 3}
              y={l.box.y - 3}
              width={l.box.width + 6}
              height={l.box.height + 6}
              rx={4}
              fill="none"
              strokeWidth={2}
              className="pointer-events-none stroke-garden-600 opacity-0 transition-opacity duration-150 group-focus-visible:opacity-100 motion-reduce:transition-none dark:stroke-garden-300"
            />
            {(l.pins.length > 0 || l.sensor) && (
              // Above the bed's rotated bounds, upright; part of the link (no target of its own).
              <foreignObject x={pins.x} y={pins.y} width={pins.width} height={pins.height} aria-hidden="true" data-site-overview-pins>
                <div className="flex h-full items-end justify-center gap-1">
                  {l.sensor && <SensorPill badge={l.sensor.badge} text={l.sensor.text} />}
                  {l.pins.map((k) => <Pin key={k} kind={k} count={k === "task" ? l.tasks : undefined} />)}
                </div>
              </foreignObject>
            )}
          </Link>
        );
      })}
      {/* The padded tap targets (≥ 44 px), smaller beds on top: for pointers only, the same links again. */}
      <g aria-hidden="true">
        {targets.map((l) => (
          <Link key={l.id} to={`/planner?bed=${encodeURIComponent(l.bedId)}`} tabIndex={-1} className="group" data-site-overview-hit={l.bedId}>
            {/* The tooltip on hover: the pointer lands on this copy, not on the bed's own link. */}
            <title>{l.label}</title>
            <rect data-hit x={l.target.x} y={l.target.y} width={l.target.width} height={l.target.height} fill="transparent" />
            <rect
              x={l.box.x - 3}
              y={l.box.y - 3}
              width={l.box.width + 6}
              height={l.box.height + 6}
              rx={4}
              fill="none"
              strokeWidth={2}
              className="pointer-events-none stroke-garden-600 opacity-0 transition-opacity duration-150 group-hover:opacity-60 motion-reduce:transition-none dark:stroke-garden-300"
            />
          </Link>
        ))}
      </g>
    </svg>
  );
});

/**
 * Where a bed's pins sit: a 120 × 28 px box centred above its rotated bounds,
 * 180 px wide when the bed's sensor badge joins them (only then, so a name
 * next to a bed without one is not left out for nothing).
 */
export function pinsRect(box: Rect, withBadge = false): Rect {
  const w = withBadge ? 180 : 120;
  return { x: box.x + box.width / 2 - w / 2, y: box.y - 30, width: w, height: 28 };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}
