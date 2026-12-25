import { memo, useCallback, useEffect, useMemo, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { CircleHelp, TriangleAlert, WifiOff, type LucideProps } from "lucide-react";
import type { Bed } from "@/types/garden";
import { mapBedName, objectBounds, type Rect, type SiteCtx } from "@/lib/site";
import type { SiteObject } from "@/types/site";
import { badgeWidth, BADGE_GAP, BADGE_H, placeBadges, type SensorBadge } from "@/lib/sensorBadges";
import { KIND_ICON, useValueText } from "@/components/sensors/sensorDisplay";
import { useAlertText } from "@/components/weather/alerts";
import { useFormat } from "@/hooks/useFormat";
import { sensorKindLabel } from "@/components/sensors/SensorDetail";
import { bucketScale } from "./renderProbe";
import { screenScaled } from "./SiteObjectShape";

/**
 * Sensor badges on the property map (docs/design/iot.md §9.3, PR 6): one pill
 * per bed or map object with sensors, above its bounds, upright and in screen
 * px at every zoom. The kind's icon and the value; an open warning shows the
 * alert's triangle in its tone, a stale value a crossed-out signal, greyed.
 * Nothing is said by colour alone. A tap, Enter or Space opens the sensor's
 * history. Where badges would cover each other or a bed name, the lower
 * priority one is left out (alerts first), and the corner legend counts them.
 */

type Tone = "normal" | "warning" | "danger" | "stale";

const PILL: Record<Tone, { rect: string; text: string; icon: string }> = {
  normal: { rect: "fill-white stroke-gray-300 dark:fill-gray-800 dark:stroke-white/25", text: "fill-gray-900 dark:fill-gray-100", icon: "text-sky-700 dark:text-sky-300" },
  // The tone is the ring and the triangle (the tokens swap to lighter values in dark mode).
  warning: { rect: "fill-white stroke-warning dark:fill-gray-800", text: "fill-gray-900 dark:fill-gray-100", icon: "text-warning" },
  danger: { rect: "fill-white stroke-danger dark:fill-gray-800", text: "fill-gray-900 dark:fill-gray-100", icon: "text-danger" },
  stale: { rect: "fill-gray-100 stroke-gray-300 dark:fill-gray-800 dark:stroke-white/15", text: "fill-gray-500 dark:fill-gray-400", icon: "text-gray-500 dark:text-gray-400" },
};

export function badgeTone(b: SensorBadge): Tone {
  if (b.alert) return b.alert.severity === "danger" ? "danger" : "warning";
  return b.stale ? "stale" : "normal";
}

/** The badge's icon: the alert's triangle, a crossed-out signal when stale, else the kind's. */
export function BadgeIcon({ badge: b, ...props }: { badge: SensorBadge } & LucideProps) {
  if (b.alert) return <TriangleAlert {...props} />;
  if (b.stale) return <WifiOff {...props} />;
  const Icon = b.kind ? KIND_ICON[b.kind] : CircleHelp;
  return <Icon {...props} />;
}

/** What a badge says: "23 %", "–" without a value. */
export function useBadgeText(): (b: SensorBadge) => string {
  const valueText = useValueText();
  return useCallback((b: SensorBadge) => (b.value !== undefined ? valueText(b.kind, b.value) : "–"), [valueText]);
}

/**
 * A badge's accessible name: "Bodenfeuchte 23 %, vor 4 Min., Hochbeet 2. Zu trocken. Verlauf anzeigen".
 * `action: false` leaves out the last part where the tap does something else (Heute: the planner).
 */
export function useBadgeLabel(): (b: SensorBadge, place: string | undefined, nowMs: number, o?: { action?: boolean }) => string {
  const { t } = useTranslation();
  const f = useFormat();
  const text = useBadgeText();
  const alertText = useAlertText();
  return useCallback((b: SensorBadge, place: string | undefined, nowMs: number, o: { action?: boolean } = {}) => {
    const kind = sensorKindLabel({ kind: b.kind, medium: b.medium }, t);
    const age = b.at ? (b.retained ? t("sensors.lastReported") : f.formatAgo(b.at, new Date(nowMs))) : null;
    const parts = [
      [`${kind} ${text(b)}`, age, place].filter(Boolean).join(", "),
      b.stale ? (b.silent ? t("sensors.silent") : t("sensors.bed.stale")) : null,
      b.alert ? alertText(b.alert).title : null,
      b.more > 0 ? t("sensors.map.more", { count: b.more }) : null,
      o.action === false ? null : t("sensors.chart.open"),
    ];
    return parts.filter(Boolean).join(". ");
  }, [t, f, text, alertText]);
}

/** The world box of a badge's place: the map object, or the bed's object. */
function placeObject(b: SensorBadge, objects: readonly SiteObject[]): SiteObject | undefined {
  return b.bedId ? objects.find((o) => o.kind === "bed" && o.bedId === b.bedId) : objects.find((o) => o.id === b.siteObjectId);
}

interface LayerProps {
  badges: readonly SensorBadge[];
  objects: readonly SiteObject[];
  ctx: SiteCtx;
  /** The zoom bucket (renderProbe): placement follows it, not every wheel tick. */
  zoom: number;
  nowMs: number;
  /** Stable (a ref-backed callback). */
  onOpen: (b: SensorBadge) => void;
  /** How many badges this zoom leaves out (for the legend); stable. */
  onHidden?: (count: number) => void;
}

/** The scale badges are placed at for a zoom bucket: its smallest (a bucket spans half an octave). */
export function placementScale(zoom: number): number {
  return bucketScale(zoom - 0.5);
}

/** Bed names under the beds, in screen px at scale `s` (where SiteObjectShape draws them): badges keep off them. */
function nameRects(objects: readonly SiteObject[], ctx: SiteCtx, s: number, lodS: number): Rect[] {
  const out: Rect[] = [];
  for (const o of objects) {
    if (o.kind !== "bed") continue;
    const bed: Bed | undefined = ctx.beds.get(o.bedId);
    if (!bed) continue;
    const b = objectBounds(o, ctx);
    const name = mapBedName(bed.name, b.width * lodS);
    if (!name) continue;
    const w = name.length * 6.5 + 6;
    out.push({ x: (b.x + b.width / 2) * s - w / 2, y: (b.y + b.height) * s + 2, width: w, height: 16 });
  }
  return out;
}

/**
 * The editor's badge layer, inside the world group: counter-scaled pills
 * (screenScaled), placed once per zoom bucket. Memoised: a pan, a poll that
 * changes nothing or a selection does not re-render it.
 */
export const SensorBadgeLayer = memo(function SensorBadgeLayer({ badges, objects, ctx, zoom, nowMs, onOpen, onHidden }: LayerProps) {
  const text = useBadgeText();
  const label = useBadgeLabel();
  // Placed once per zoom bucket, at its smallest scale: the places shrink within the bucket while the
  // pills keep their screen size, so badges apart there stay apart at every zoom of the bucket.
  const s = placementScale(zoom);
  const lodS = bucketScale(zoom);
  const placed = useMemo(() => {
    const byKey = new Map<string, { badge: SensorBadge; text: string; place?: string }>();
    const candidates = [];
    for (const b of badges) {
      const o = placeObject(b, objects);
      if (!o) continue;
      const tx = text(b);
      const box = objectBounds(o, ctx);
      const place = o.kind === "bed" ? ctx.beds.get(o.bedId)?.name : ("name" in o && o.name) || undefined;
      byKey.set(b.key, { badge: b, text: tx, place });
      candidates.push({ key: b.key, rank: b.rank, alert: !!b.alert, box, width: badgeWidth(tx, b.more) });
    }
    const result = placeBadges(candidates, s, nameRects(objects, ctx, s, lodS), lodS);
    return { items: result.placed.map((p) => ({ ...p, ...byKey.get(p.key)! })), hidden: result.hidden };
  }, [badges, objects, ctx, s, lodS, text]);

  // The legend counts what is left out; reported after the commit (the parent keeps the number in state).
  const hiddenCount = placed.hidden.length;
  useEffect(() => onHidden?.(hiddenCount), [hiddenCount, onHidden]);

  return (
    <g data-site-badges>
      {placed.items.map((p) => (
        <BadgePill key={p.key} badge={p.badge} text={p.text} x={p.x} y={p.y} width={p.width} label={label(p.badge, p.place, nowMs)} onOpen={onOpen} />
      ))}
    </g>
  );
});

const BadgePill = memo(function BadgePill({ badge: b, text, x, y, width, label, onOpen }: {
  badge: SensorBadge; text: string; x: number; y: number; width: number; label: string; onOpen: (b: SensorBadge) => void;
}) {
  const tone = badgeTone(b);
  const look = PILL[tone];
  const top = -BADGE_GAP - BADGE_H;
  const left = -width / 2;
  const open = (e: MouseEvent | KeyboardEvent) => {
    e.stopPropagation();
    onOpen(b);
  };
  return (
    <g
      style={screenScaled(x, y)}
      data-site-badge={b.key}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open(e);
        }
      }}
      className="cursor-pointer outline-none [&:focus-visible>rect[data-pill]]:stroke-focus [&:focus-visible>rect[data-pill]]:stroke-[3px]"
    >
      {/* A 44 px tall hit area around the 22 px pill (touch targets, §17). */}
      <rect x={left - 4} y={top - 11} width={width + 8} height={BADGE_H + 22} fill="transparent" />
      <rect data-pill x={left} y={top} width={width} height={BADGE_H} rx={BADGE_H / 2} strokeWidth={tone === "warning" || tone === "danger" ? 1.5 : 1} className={`${look.rect} drop-shadow-sm`} />
      <BadgeIcon badge={b} x={left + 7} y={top + 4} size={14} strokeWidth={2.25} aria-hidden="true" className={look.icon} />
      <text x={left + 25} y={top + BADGE_H / 2} dy="0.35em" className={`${look.text} pointer-events-none text-xs font-semibold tabular-nums select-none`}>
        {text}
        {b.more > 0 && <tspan dx={4} className="fill-gray-500 font-medium dark:fill-gray-400">{`+${b.more}`}</tspan>}
      </text>
    </g>
  );
});

/**
 * The corner legend (bottom left, above the scale bar): the whole-garden
 * sensors (air, rain, humidity), each a button to its history, and how many
 * badges this zoom leaves out.
 */
export const SensorBadgeLegend = memo(function SensorBadgeLegend({ badges, hidden, nowMs, onOpen }: {
  badges: readonly SensorBadge[]; hidden: number; nowMs: number; onOpen: (b: SensorBadge) => void;
}) {
  const { t } = useTranslation();
  const text = useBadgeText();
  const label = useBadgeLabel();
  if (!badges.length && !hidden) return null;
  return (
    <div data-site-badge-legend className="flex flex-wrap items-center gap-1 rounded-lg border border-gray-200 bg-white/90 p-1 text-xs shadow-xs dark:border-white/10 dark:bg-gray-800/90">
      {badges.length > 0 && <span className="px-1 font-medium text-gray-600 dark:text-gray-300">{t("sensors.map.garden")}</span>}
      {badges.map((b) => {
        const tone = badgeTone(b);
        return (
          <button
            key={b.key}
            type="button"
            data-site-badge-garden={b.key}
            aria-label={label(b, t("sensors.map.garden"), nowMs)}
            onClick={() => onOpen(b)}
            className={`inline-flex min-h-11 items-center gap-1 rounded-full px-2 font-semibold tabular-nums pointer-fine:sm:min-h-7 focus-visible:outline-2 focus-visible:outline-focus ${tone === "stale" ? "text-gray-500 dark:text-gray-400" : "text-gray-900 dark:text-gray-100"} hover:bg-gray-100 dark:hover:bg-white/10`}
          >
            <BadgeIcon badge={b} size={14} aria-hidden="true" className={PILL[tone].icon} />
            {text(b)}
          </button>
        );
      })}
      {hidden > 0 && <span className="px-1 text-gray-500 dark:text-gray-400" data-site-badge-hidden>{t("sensors.map.hidden", { count: hidden })}</span>}
    </div>
  );
});

const PILL_HTML: Record<Tone, string> = {
  normal: "bg-white text-gray-900 ring-1 ring-gray-300 dark:bg-gray-800 dark:text-gray-100 dark:ring-white/25",
  warning: "bg-white text-gray-900 ring-2 ring-warning dark:bg-gray-800 dark:text-gray-100",
  danger: "bg-white text-gray-900 ring-2 ring-danger dark:bg-gray-800 dark:text-gray-100",
  stale: "bg-gray-100 text-gray-500 ring-1 ring-gray-300 dark:bg-gray-800 dark:text-gray-400 dark:ring-white/15",
};

/** The badge as an HTML pill (Heute's pin row): the same icon, value and tone as on the editor map. */
export function SensorPill({ badge, text }: { badge: SensorBadge; text: string }) {
  const tone = badgeTone(badge);
  return (
    <span data-sensor-pill={badge.key} className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-semibold tabular-nums whitespace-nowrap shadow-sm dark:shadow-none ${PILL_HTML[tone]}`}>
      <BadgeIcon badge={badge} size={13} strokeWidth={2.25} aria-hidden="true" className={PILL[tone].icon} />
      {text}
      {badge.more > 0 && <span className="font-medium text-gray-500 dark:text-gray-400">+{badge.more}</span>}
    </span>
  );
}
