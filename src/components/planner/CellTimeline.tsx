import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { format, startOfDay } from "date-fns";
import { CalendarClock, CalendarDays, CalendarPlus, Check, CircleSlash, Clock, Info, Sprout, Trash2, TriangleAlert, Archive } from "lucide-react";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { EPOCH } from "@/lib/plantings";
import { isFutureGrowing } from "@/lib/lifecycle";
import { isSkippedPlan, occupancy, plantingIssues, suggestPlannedDate, type OccupancyCtx, type PlantingIssue } from "@/lib/occupancy";
import { suitsEnvironment } from "@/lib/season";
import { toDate } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useFormat } from "@/hooks/useFormat";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { usePlants } from "@/hooks/usePlants";
import { useIssueText } from "@/hooks/useIssueText";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import type { Tone } from "@/components/ui/tone";
import { PlantingDateDialog, type PlantingDateMode } from "./PlantingDateDialog";

export interface PlanNextRequest {
  plantId: string;
  keys: string[];
  plannedDate: string;
  successionOf?: string;
}

interface Props {
  /** The stored bed (not a month view): the timeline lists every planting. */
  bed: Bed;
  cellKey: string;
  ctx: OccupancyCtx;
  /** Month a plan without a predecessor is suggested in (the viewed month, or today's). */
  planMonth: Date;
  onPostpone: (planting: Planting) => void;
  onSkip: (planting: Planting) => void;
  onDelete: (planting: Planting) => void;
  onPlanNext: (request: PlanNextRequest) => void;
  /** "Mark planted" on a plan (date and cells from the dialog; clearing occupants is confirmed there). */
  onPromote?: (planting: Planting, date: string, keys: string[] | undefined) => void;
  /** Clear a growing crop into history. */
  onClear?: (planting: Planting, date: string, keys: string[] | undefined) => void;
  /** A growing crop with a future planting day back into a plan. */
  onTurnIntoPlan?: (planting: Planting) => void;
  /** A past month: history only, no plan actions. */
  readOnly?: boolean;
  /** Carries "focus the heading" across a remount (useFocusRequest in the caller). */
  focusRequest?: FocusRequest;
}

export interface FocusRequest {
  request: () => void;
  /** True once after request(). */
  take: () => boolean;
}

/** A focus request that survives a remount of the component that takes it. */
export function useFocusRequest(): FocusRequest {
  const pending = useRef(false);
  return useMemo(() => ({
    request: () => { pending.current = true; },
    take: () => {
      const was = pending.current;
      pending.current = false;
      return was;
    },
  }), []);
}

type RowStatus = "planned" | "overdue" | "growing" | "cleared" | "skipped";

const STATUS: Record<RowStatus, { tone: Tone; icon: typeof Sprout }> = {
  planned: { tone: "info", icon: CalendarDays },
  overdue: { tone: "warning", icon: Clock },
  growing: { tone: "positive", icon: Sprout },
  cleared: { tone: "neutral", icon: Archive },
  skipped: { tone: "neutral", icon: CircleSlash },
};

const iso = (d: Date) => format(d, "yyyy-MM-dd");

/**
 * The cell's timeline in the inspector (design §4.2): every planting of the
 * cell, past, current and planned, with a status chip, its dates, the advice
 * from plantingIssues, and the plan actions (postpone, skip, delete). "Plan
 * next crop" opens a short plant list sorted by rotation fit and bed type.
 */
export const CellTimeline = memo(function CellTimeline({ bed, cellKey, ctx, planMonth, onPostpone, onSkip, onDelete, onPlanNext, onPromote, onClear, onTurnIntoPlan, readOnly = false, focusRequest }: Props) {
  const { t } = useTranslation();
  const { formatDate, formatDateRange } = useFormat();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const [picking, setPicking] = useState(false);
  const [onlyCell, setOnlyCell] = useState(false);
  const [dateDialog, setDateDialog] = useState<{ mode: PlantingDateMode; planting: Planting } | null>(null);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // After an action the button that was pressed may be gone: focus moves to the heading.
  // The request lives with the caller, as the action may remount the timeline (the
  // inspector switches between a growing and an empty cell).
  const ownFocus = useFocusRequest();
  const focus = focusRequest ?? ownFocus;
  const [, rerender] = useState(0);
  useEffect(() => {
    if (focus.take()) headingRef.current?.focus();
  });
  const after = <A,>(fn: (arg: A) => void) => (arg: A) => {
    focus.request();
    fn(arg);
    rerender((n) => n + 1);
  };

  const todayIso = iso(startOfDay(ctx.today));
  const rows = useMemo(() => {
    const today = startOfDay(ctx.today);
    const list = bed.plantings
      .filter((p) => p.cells.includes(cellKey))
      .map((p) => {
        const occ = occupancy(p, bed, ctx);
        const planned = toDate(p.plannedDate ?? "");
        const status: RowStatus = isSkippedPlan(p)
          ? "skipped"
          : p.status === "planned"
            ? (planned && planned < today ? "overdue" : "planned")
            : p.status;
        const issues = p.status === "cleared"
          ? []
          : plantingIssues(bed, p, ctx).filter((i) => !i.cells || i.cells.includes(cellKey));
        return { p, occ, status, issues };
      });
    return list.sort((a, b) => (a.occ.start?.getTime() ?? 0) - (b.occ.start?.getTime() ?? 0) || a.p.id.localeCompare(b.p.id));
  }, [bed, cellKey, ctx]);

  // "Plan next crop" follows the latest planting that still holds the cell.
  const predecessor = rows.toReversed().find((r) => r.p.status !== "cleared") ?? null;
  const blockKeys = predecessor ? predecessor.p.cells : [cellKey];
  const keys = onlyCell || blockKeys.length <= 1 ? [cellKey] : blockKeys;
  const predecessorEnd = predecessor?.occ.end ?? null;

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-gray-900 focus:outline-none dark:text-gray-100">{t("planner.plan.timelineTitle")}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{t("planner.plan.timelineEmpty")}</p>
      ) : (
        <ol className="divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-white/5 dark:border-white/10">
          {rows.map(({ p, occ, status, issues }) => {
            const { tone, icon } = STATUS[status];
            const dateText = status === "planned" || status === "overdue"
              ? t("planner.plan.from", { date: formatDate(p.plannedDate!, "short") })
              : status === "growing"
                ? (p.plantedDate ? t("planner.plan.since", { date: formatDate(p.plantedDate, "short") }) : null)
                : status === "skipped"
                  ? t("planner.plan.wasPlannedFor", { date: formatDate(p.plannedDate!, "short") })
                  : occ.start && p.clearedDate
                    ? formatDateRange(occ.start, p.clearedDate)
                    : null;
            return (
              <li key={p.id} className="space-y-2 px-3 py-2.5" data-planting-status={status}>
                <div className="flex items-center gap-2">
                  <span className={cn("flex", (status === "planned" || status === "overdue") && "opacity-70", (status === "cleared" || status === "skipped") && "opacity-50")}>
                    <PlantIconDisplay plantId={p.plantId} emoji={ctx.plantMap.get(p.plantId)?.icon ?? ""} size={22} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                      {cropLabel(getPlantName(p.plantId), p.variety)}
                    </span>
                    {dateText && <span className="block text-xs text-gray-500 dark:text-gray-400">{dateText}</span>}
                  </span>
                  <Badge tone={tone} icon={icon}>{t(`planner.plan.status.${status}`)}</Badge>
                </div>
                {issues.length > 0 && (
                  <ul className="space-y-1">
                    {issues.map((issue, i) => (
                      <li key={`${issue.type}-${i}`} className={cn("flex gap-1.5 text-xs", issue.severity === "info" ? "text-gray-600 dark:text-gray-300" : "text-warning")}>
                        {issue.severity === "info"
                          ? <Info size={14} aria-hidden="true" className="mt-px shrink-0" />
                          : <TriangleAlert size={14} aria-hidden="true" className="mt-px shrink-0" />}
                        <span>{issueText(issue)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {p.status === "growing" && !readOnly && isFutureGrowing(p, todayIso) && onTurnIntoPlan && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-info/10 px-2.5 py-2 text-xs text-gray-700 dark:bg-info/15 dark:text-gray-200">
                    <Info size={14} aria-hidden="true" className="shrink-0 text-info" />
                    <span className="min-w-0 flex-1">{t("planner.life.futureHint", { date: formatDate(p.plantedDate!, "short") })}</span>
                    <Button size="sm" variant="secondary" onClick={() => after(onTurnIntoPlan)(p)}>
                      <CalendarPlus size={16} aria-hidden="true" />
                      {t("planner.life.turnIntoPlan")}
                    </Button>
                  </div>
                )}
                {p.status === "growing" && !readOnly && onClear && (
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => setDateDialog({ mode: "clear", planting: p })}>
                      <Archive size={16} aria-hidden="true" />
                      {t("planner.life.clearMore")}
                    </Button>
                  </div>
                )}
                {p.status === "planned" && !readOnly && (
                  <div className="flex flex-wrap gap-1.5">
                    {onPromote && (
                      <Button size="sm" variant="secondary" onClick={() => setDateDialog({ mode: "promote", planting: p })}>
                        <Sprout size={16} aria-hidden="true" />
                        {t("planner.life.promoteMore")}
                      </Button>
                    )}
                    <Button size="sm" variant="secondary" onClick={() => after(onPostpone)(p)}>
                      <CalendarClock size={16} aria-hidden="true" />
                      {t("planner.plan.postpone")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => after(onSkip)(p)}>
                      <CircleSlash size={16} aria-hidden="true" />
                      {t("planner.plan.skip")}
                    </Button>
                    <Button size="sm" variant="danger-ghost" onClick={() => after(onDelete)(p)}>
                      <Trash2 size={16} aria-hidden="true" />
                      {t("planner.plan.deletePlan")}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {readOnly ? null : !picking ? (
        <Button size="sm" variant="secondary" onClick={() => setPicking(true)}>
          <CalendarDays size={16} aria-hidden="true" />
          {t("planner.plan.planNext")}
        </Button>
      ) : (
        <PlanNextPicker
          bed={bed}
          ctx={ctx}
          keys={keys}
          planMonth={planMonth}
          predecessor={predecessor?.p ?? null}
          predecessorEnd={predecessorEnd}
          blockSize={blockKeys.length}
          onlyCell={onlyCell}
          onOnlyCell={setOnlyCell}
          onCancel={() => setPicking(false)}
          onPick={(request) => { setPicking(false); after(onPlanNext)(request); }}
        />
      )}

      {dateDialog && (
        <PlantingDateDialog
          mode={dateDialog.mode}
          planting={dateDialog.planting}
          bed={bed}
          cellKey={cellKey}
          todayIso={todayIso}
          onClose={() => setDateDialog(null)}
          onConfirm={(date, keys) => {
            const { mode, planting } = dateDialog;
            setDateDialog(null);
            focus.request();
            (mode === "promote" ? onPromote : onClear)?.(planting, date, keys);
            rerender((n) => n + 1);
          }}
        />
      )}
    </section>
  );
});

interface PickerProps {
  bed: Bed;
  ctx: OccupancyCtx;
  keys: string[];
  planMonth: Date;
  predecessor: Planting | null;
  predecessorEnd: Date | null;
  blockSize: number;
  onlyCell: boolean;
  onOnlyCell: (v: boolean) => void;
  onCancel: () => void;
  onPick: (request: PlanNextRequest) => void;
}

const ROTATION = new Set(["rotationSameFamily", "rotationBreak"]);

/** Score of a candidate (lower is better): rotation conflicts weigh most, then time conflicts, then other advice. */
function score(issues: PlantingIssue[], suits: boolean): number {
  let s = suits ? 0 : 5;
  for (const i of issues) s += ROTATION.has(i.type) ? 4 : i.type === "overlap" || i.type === "occupied" ? 3 : i.severity === "warning" ? 2 : 1;
  return s;
}

/** The plant list for "Plan next crop", sorted by rotation fit (§3.2) and suitsEnvironment. */
function PlanNextPicker({ bed, ctx, keys, planMonth, predecessor, predecessorEnd, blockSize, onlyCell, onOnlyCell, onCancel, onPick }: PickerProps) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const plants = usePlants();
  const [query, setQuery] = useState("");
  const search = useDebouncedValue(query, 200);
  const todayIso = iso(startOfDay(ctx.today));
  const env = bed.environmentType ?? "outdoor_bed";

  const candidates = useMemo(() => {
    const fixedDate = predecessor ? iso(predecessorEnd && predecessorEnd > ctx.today ? predecessorEnd : startOfDay(ctx.today)) : null;
    return plants
      .map((plant: Plant) => {
        let date = fixedDate ?? suggestPlannedDate(bed, plant.id, keys, planMonth, ctx);
        if (date < todayIso) date = todayIso;
        const probe: Planting = { id: "\u0000candidate", plantId: plant.id, cells: keys, status: "planned", plannedDate: date, updatedAt: EPOCH };
        if (predecessor) probe.successionOf = predecessor.id;
        // Starting on the predecessor's expected end is always a tight handover: the same for every candidate, so no help in choosing.
        const issues = plantingIssues(bed, probe, ctx).filter((i) => i.type !== "tight");
        const suits = suitsEnvironment(plant, env);
        return { plant, date, issues, suits, score: score(issues, suits), name: getPlantName(plant.id) };
      })
      .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  }, [plants, bed, keys, planMonth, ctx, predecessor, predecessorEnd, todayIso, env, getPlantName]);

  const q = search.trim().toLowerCase();
  const shown = q ? candidates.filter((c) => c.name.toLowerCase().includes(q)) : candidates;

  return (
    <div className="space-y-2 rounded-lg border border-gray-200 p-3 dark:border-white/10">
      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
        {predecessor
          ? t("planner.plan.planNextAfter", { crop: getPlantName(predecessor.plantId), date: formatDate(candidates[0]?.date ?? todayIso, "short") })
          : t("planner.plan.planNextEmpty")}
      </p>
      {blockSize > 1 && (
        <Checkbox
          label={t("planner.plan.onlyThisCell")}
          description={t("planner.plan.wholeBlock", { count: blockSize })}
          checked={onlyCell}
          onChange={(e) => onOnlyCell(e.target.checked)}
        />
      )}
      <Input label={t("planner.plan.searchLabel")} placeholder={t("plants.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
      <ul className="max-h-72 space-y-1 overflow-y-auto overscroll-contain" aria-label={t("planner.plan.candidates")}>
        {shown.map(({ plant, date, issues, suits, score: s, name }) => (
          <li key={plant.id}>
            <button
              type="button"
              onClick={() => onPick({ plantId: plant.id, keys, plannedDate: date, successionOf: predecessor?.id })}
              className="flex min-h-11 w-full items-center gap-2 rounded-lg border border-gray-200 px-2 py-1.5 text-left text-sm hover:border-garden-400 hover:bg-garden-50 dark:border-white/10 dark:hover:border-garden-500/50 dark:hover:bg-garden-500/10"
            >
              <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={20} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-gray-900 dark:text-gray-100">{name}</span>
                <span className={cn("flex items-center gap-1 text-xs", s === 0 ? "text-positive" : "text-gray-500 dark:text-gray-400")}>
                  {s === 0 && <Check size={12} aria-hidden="true" className="shrink-0" />}
                  <span className="truncate">
                    {s === 0
                      ? t("planner.plan.goodFit", { date: formatDate(date, "short") })
                      : !suits
                        ? t("planner.plan.unsuitedBed")
                        : issueText(issues.find((i) => i.severity === "warning") ?? issues[0])}
                  </span>
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Button size="sm" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
    </div>
  );
}
