import { memo, useMemo, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { addMonths, differenceInCalendarDays, startOfDay } from "date-fns";
import { ChartGantt, ChevronDown, TriangleAlert } from "lucide-react";
import type { Bed, Planting } from "@/types/garden";
import { bedIssues, isSkippedPlan, occupancy, seasonStart, type OccupancyCtx, type PlantingIssue } from "@/lib/occupancy";
import { cn } from "@/lib/cn";
import { useFormat } from "@/hooks/useFormat";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { useIssueText } from "@/hooks/useIssueText";
import { Badge } from "@/components/ui/Badge";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { PLANTING_STATUS, plantingRowStatus, type PlantingRowStatus } from "./plantingStatus";

interface Props {
  /** The stored bed (not a month view): every planting of the season is listed. */
  bed: Bed;
  ctx: OccupancyCtx;
  /** The season shown (the time bar's, or today's). */
  season: number;
  /** The viewed month (time bar), marked on the axis; null = Now. */
  month?: Date | null;
  /** Open on first render (tests, deep links); otherwise the section starts closed. */
  defaultOpen?: boolean;
}

interface Row {
  planting: Planting;
  status: PlantingRowStatus;
  start: Date;
  /** null = until cleared (perennials, crops without a harvest window). */
  end: Date | null;
  /** Bar position in % of the season. */
  left: number;
  width: number;
  /** The bar runs on before / after the season. */
  before: boolean;
  after: boolean;
}

const BAR: Record<PlantingRowStatus, { className: string; style?: CSSProperties }> = {
  growing: { className: "bg-garden-600 dark:bg-garden-500" },
  // Hatched = planned (the same convention as forecasts in the charts).
  planned: { className: "border border-dashed border-info text-info", style: { backgroundImage: "repeating-linear-gradient(135deg, currentColor 0 2px, transparent 2px 6px)" } },
  overdue: { className: "border border-dashed border-warning text-warning", style: { backgroundImage: "repeating-linear-gradient(135deg, currentColor 0 2px, transparent 2px 6px)" } },
  cleared: { className: "bg-gray-300 dark:bg-white/25" },
  skipped: { className: "hidden" },
};

/**
 * The bed's timeline for one season (design §4.1, optional "Timeline"): one
 * row per planting block that stands in the bed during the season, with its
 * status (icon + text), cells, dates and same-cell overlaps in text; the bars
 * on the month axis repeat that for sighted users and are hidden from screen
 * readers. A closed disclosure under the bed, so the editor stays as it was.
 * Phones: text above a full-width bar, no sideways scrolling.
 */
export const BedTimeline = memo(function BedTimeline({ bed, ctx, season, month = null, defaultOpen = false }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const from = useMemo(() => seasonStart(season, ctx.locationLat), [season, ctx.locationLat]);

  const rows = useMemo(() => {
    const to = addMonths(from, 12); // exclusive
    const span = differenceInCalendarDays(to, from);
    const pct = (d: Date) => Math.min(100, Math.max(0, (differenceInCalendarDays(d, from) / span) * 100));
    const out: Row[] = [];
    for (const p of bed.plantings) {
      if (isSkippedPlan(p)) continue;
      const occ = occupancy(p, bed, ctx);
      const start = occ.start ?? from;
      if (start >= to || (occ.end && occ.end <= from)) continue;
      const left = pct(start);
      const right = occ.end ? pct(occ.end) : 100;
      out.push({
        planting: p,
        status: plantingRowStatus(p, ctx.today),
        start,
        end: occ.end,
        left,
        width: Math.max(right - left, 1.5),
        before: start < from,
        after: !occ.end || occ.end > to,
      });
    }
    return out.sort((a, b) => a.start.getTime() - b.start.getTime() || a.planting.id.localeCompare(b.planting.id));
  }, [bed, ctx, from]);

  return (
    <details
      className="group border-t border-gray-100 dark:border-white/5"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      data-bed-timeline
    >
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-semibold text-gray-900 hover:bg-gray-50 sm:px-4 dark:text-gray-100 dark:hover:bg-white/5 [&::-webkit-details-marker]:hidden">
        <ChartGantt size={16} aria-hidden="true" className="shrink-0 text-gray-500 dark:text-gray-400" />
        <span className="min-w-0 flex-1">
          {t("planner.timeline.title", { season: t("season.current", { year: season }) })}
          <span className="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">{t("planner.timeline.crops", { count: rows.length })}</span>
        </span>
        <ChevronDown size={16} aria-hidden="true" className="shrink-0 text-gray-500 transition-transform group-open:rotate-180" />
      </summary>
      {/* The overlap checks run only while the timeline is open. */}
      {open && <TimelineBody rows={rows} bed={bed} from={from} month={month} ctx={ctx} />}
    </details>
  );
});

function TimelineBody({ rows, bed, from, month, ctx }: { rows: Row[]; bed: Bed; from: Date; month: Date | null; ctx: OccupancyCtx }) {
  const { t } = useTranslation();
  const bedName = bed.name || t("planner.bed");
  // Same-cell overlaps with another planting (overlap / occupied), by planting id.
  const overlaps = useMemo(() => {
    const out = new Map<string, PlantingIssue>();
    for (const [id, issues] of bedIssues(bed, ctx)) {
      const hit = issues.find((i) => i.type === "overlap" || i.type === "occupied");
      if (hit) out.set(id, hit);
    }
    return out;
  }, [bed, ctx]);
  const { formatDate, formatDateRange } = useFormat();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const today = startOfDay(ctx.today);
  const months = Array.from({ length: 12 }, (_, i) => addMonths(from, i));
  const span = differenceInCalendarDays(addMonths(from, 12), from);
  const pct = (d: Date) => (differenceInCalendarDays(d, from) / span) * 100;
  const todayPct = today >= from && today < addMonths(from, 12) ? pct(today) : null;
  const monthIndex = month ? months.findIndex((m) => m.getFullYear() === month.getFullYear() && m.getMonth() === month.getMonth()) : -1;

  if (rows.length === 0) {
    return <p className="px-3 pb-4 text-sm text-gray-500 sm:px-4 dark:text-gray-400">{t("planner.timeline.empty")}</p>;
  }

  const dates = (r: Row) => {
    const iso = r.planting.plantedDate ?? r.planting.plannedDate;
    if (r.status === "cleared") return formatDateRange(r.start, r.end ?? r.start, { now: today });
    if (!r.end) {
      // Open-ended (perennials, crops without a harvest window): a plan starts on its day, a crop stands since its day.
      if (!iso) return t("planner.timeline.untilCleared");
      const date = formatDate(r.start, "short", today);
      return r.status === "planned" || r.status === "overdue" ? t("planner.plan.from", { date }) : t("planner.plan.since", { date });
    }
    const range = formatDateRange(r.start, r.end, { now: today });
    return t("planner.timeline.expected", { range });
  };

  // Track: today's line and the viewed month, the same on the axis and every row.
  const guides = (
    <>
      {monthIndex >= 0 && <span className="absolute inset-y-0 bg-garden-500/10 dark:bg-garden-400/10" style={{ left: `${(monthIndex / 12) * 100}%`, width: `${100 / 12}%` }} />}
      {todayPct !== null && <span className="absolute inset-y-0 w-0.5 bg-garden-600 dark:bg-garden-400" style={{ left: `${todayPct}%` }} />}
    </>
  );

  return (
    <div className="px-3 pb-4 sm:px-4">
      {/* Month axis (visual only): every month from sm, every other one on phones. */}
      <div className="flex items-end gap-3 sm:pl-0" aria-hidden="true">
        <div className="hidden w-52 shrink-0 sm:block" />
        <div className="relative flex flex-1 text-xs text-gray-500 dark:text-gray-400">
          {months.map((m, i) => (
            <div key={i} className={cn("min-w-0 flex-1 truncate border-l border-gray-200 pl-0.5 dark:border-white/10", i % 2 === 1 && "max-sm:invisible", i === monthIndex && "font-semibold text-gray-900 dark:text-gray-100")}>
              {formatDate(m, "month")}
            </div>
          ))}
        </div>
      </div>
      <ul className="mt-1 divide-y divide-gray-100 dark:divide-white/5" aria-label={t("planner.timeline.listLabel", { bed: bedName })}>
        {rows.map((r) => {
          const { tone, icon } = PLANTING_STATUS[r.status];
          const bar = BAR[r.status];
          const plant = ctx.plantMap.get(r.planting.plantId);
          const overlap = overlaps.get(r.planting.id) ?? null;
          return (
            <li key={r.planting.id} className="py-2 sm:flex sm:items-center sm:gap-3" data-planting-status={r.status}>
              <div className="flex min-w-0 items-center gap-2 sm:w-52 sm:shrink-0">
                <span className={cn("flex shrink-0", (r.status === "planned" || r.status === "overdue") && "opacity-70", r.status === "cleared" && "opacity-50")}>
                  <PlantIconDisplay plantId={r.planting.plantId} emoji={plant?.icon ?? ""} size={20} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">{cropLabel(getPlantName(r.planting.plantId), r.planting.variety)}</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">
                    {t("season.cells", { count: r.planting.cells.length })} · {dates(r)}
                  </span>
                </span>
                <Badge tone={tone} icon={icon}>{t(`planner.plan.status.${r.status}`)}</Badge>
              </div>
              <div className="mt-1.5 min-w-0 flex-1 sm:mt-0">
                <div className="relative h-4 overflow-hidden rounded bg-gray-50 dark:bg-white/[0.03]" aria-hidden="true">
                  {guides}
                  <span
                    className={cn(
                      "absolute inset-y-0.5",
                      bar.className,
                      r.before ? "rounded-l-none" : "rounded-l",
                      r.after ? "rounded-r-none" : "rounded-r",
                      overlap && "ring-2 ring-danger",
                    )}
                    style={{ ...bar.style, left: `${r.left}%`, width: `${Math.min(r.width, 100 - r.left)}%` }}
                  />
                </div>
                {overlap && (
                  <p className="mt-1 flex items-start gap-1 text-xs text-danger">
                    <TriangleAlert size={14} aria-hidden="true" className="mt-px shrink-0" />
                    <span>{issueText(overlap)}</span>
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {/* Legend: each look is named, so nothing depends on colour. */}
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400" aria-label={t("planner.legend")}>
        <li className="inline-flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm bg-garden-600 dark:bg-garden-500" aria-hidden="true" />{t("planner.plan.status.growing")}</li>
        <li className="inline-flex items-center gap-1.5"><span className={cn("h-2.5 w-4 rounded-sm", BAR.planned.className)} style={BAR.planned.style} aria-hidden="true" />{t("planner.plan.status.planned")}</li>
        <li className="inline-flex items-center gap-1.5"><span className={cn("h-2.5 w-4 rounded-sm", BAR.cleared.className)} aria-hidden="true" />{t("planner.plan.status.cleared")}</li>
        {overlaps.size > 0 && rows.some((r) => overlaps.has(r.planting.id)) && (
          <li className="inline-flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm ring-2 ring-danger" aria-hidden="true" />{t("planner.timeline.overlapLegend")}</li>
        )}
        {todayPct !== null && <li className="inline-flex items-center gap-1.5"><span className="h-3 w-0.5 bg-garden-600 dark:bg-garden-400" aria-hidden="true" />{t("calendar.today")}</li>}
      </ul>
    </div>
  );
}
