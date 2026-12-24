import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { addDays, format, startOfDay } from "date-fns";
import type { Bed } from "@/types/garden";
import { bedIssues, isSkippedPlan, type bedAt, type OccupancyCtx, type PlantingIssue } from "@/lib/occupancy";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { useIssueText } from "@/hooks/useIssueText";
import type { CellTimeInfo } from "./BedGrid";

/** How far ahead the Now view shows upcoming plans as ghosts on empty cells (design §4.1). */
export const GHOST_DAYS = 14;

const isoDay = (d: Date) => format(d, "yyyy-MM-dd");

/**
 * The time-axis look of every cell (BedGrid's timeInfo), with translated,
 * formatted texts for the aria-labels: in a month view status, dates, the
 * first warning and handovers; in the Now view only ghosts of plans due
 * within GHOST_DAYS on empty cells.
 */
export function useCellTimeInfo(openBed: Bed | null, view: ReturnType<typeof bedAt> | null, ctx: OccupancyCtx): Map<string, CellTimeInfo> {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const issuesByPlanting = useMemo(() => (openBed && view ? bedIssues(openBed, ctx) : null), [openBed, view, ctx]);

  /** Short, lower-case cell texts for the aria-label: "overlaps radish by 6 days". */
  const cellIssueText = useCallback((issue: PlantingIssue) => {
    const p = issue.messageParams ?? {};
    if (issue.type === "overlap") return t("planner.plan.cellOverlap", { other: getPlantName(String(p.other)), count: Number(p.count) || 0 });
    if (issue.type === "occupied") return t("planner.plan.cellOccupied", { occupant: getPlantName(String(p.occupant)) });
    return issueText(issue);
  }, [t, getPlantName, issueText]);

  return useMemo(() => {
    const out = new Map<string, CellTimeInfo>();
    if (!openBed) return out;
    if (view) {
      const byId = new Map(openBed.plantings.map((p) => [p.id, p]));
      for (const cell of view.bed.cells) {
        const key = `${cell.cellX}-${cell.cellY}`;
        const p = cell.plantingId ? byId.get(cell.plantingId) : undefined;
        const status = view.status.get(key);
        if (!p || !status) continue;
        const statusText = status === "planned"
          ? t("planner.plan.cellPlanned", { date: formatDate(p.plannedDate!, "short") })
          : status === "overdue"
            ? t("planner.plan.cellOverdue", { date: formatDate(p.plannedDate!, "short") })
            : status === "cleared"
              ? (isSkippedPlan(p) || !p.clearedDate ? undefined : t("planner.plan.cellCleared", { date: formatDate(p.clearedDate, "short") }))
              : p.plantedDate ? t("planner.plan.cellGrowing", { date: formatDate(p.plantedDate, "short") }) : undefined;
        const warning = issuesByPlanting?.get(p.id)?.find((i) => i.severity === "warning" && (!i.cells || i.cells.includes(key)));
        const extra = view.extra.get(key);
        out.set(key, {
          status,
          statusText,
          issueText: warning ? cellIssueText(warning) : undefined,
          alsoText: extra?.length ? t("planner.plan.cellAlso", { plants: extra.map((e) => getPlantName(e.plantId)).join(", ") }) : undefined,
        });
      }
      return out;
    }
    // Now: empty cells show plans due within GHOST_DAYS (or overdue) as a ghost.
    const today = startOfDay(ctx.today);
    const todayIso = isoDay(today);
    const taken = new Set(openBed.cells.map((c) => `${c.cellX}-${c.cellY}`));
    const paths = new Set(openBed.paths ?? []);
    const horizon = isoDay(addDays(today, GHOST_DAYS));
    const plans = openBed.plantings
      .filter((p) => p.status === "planned" && p.plannedDate && p.plannedDate <= horizon)
      .sort((a, b) => a.plannedDate!.localeCompare(b.plannedDate!));
    for (const p of plans) {
      const overdue = p.plannedDate! < todayIso;
      for (const key of p.cells) {
        if (taken.has(key) || paths.has(key) || out.has(key)) continue;
        out.set(key, {
          status: overdue ? "overdue" : "planned",
          ghostPlantId: p.plantId,
          statusText: t(overdue ? "planner.plan.cellOverdue" : "planner.plan.cellPlanned", { date: formatDate(p.plannedDate!, "short") }),
        });
      }
    }
    return out;
  }, [openBed, view, issuesByPlanting, ctx.today, t, formatDate, getPlantName, cellIssueText]);
}
