import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { format, startOfDay } from "date-fns";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Bed, Planting } from "@/types/garden";
import { occupancy, plantingIssues, suggestPlannedDate, type bedAt, type OccupancyCtx } from "@/lib/occupancy";
import { parseKey } from "@/lib/plantings";
import { validatePlacement } from "@/lib/placementValidation";
import { bedCellCm } from "@/lib/plantCounts";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { useIssueText } from "@/hooks/useIssueText";
import { useToast } from "@/components/ui/Toast";
import type { PlanNextRequest } from "./CellTimeline";
import { formatAt, isPastMonth } from "./planTime";

const isoDay = (d: Date) => format(d, "yyyy-MM-dd");
const storedBed = (gid: string, bedId: string) => useStore.getState().gardens.find((g) => g.id === gid)?.beds.find((b) => b.id === bedId);

interface Args {
  gardenId: string | null;
  /** The stored bed (never the month view). */
  openBed: Bed | null;
  viewMonth: Date | null;
  view: ReturnType<typeof bedAt> | null;
  ctx: OccupancyCtx;
  gridCellSizeCm: number;
  /** The palette plant being placed: a new choice starts a new plan block. */
  placingPlantId: string | null;
  pushUndo: (action: { label: string; undo: () => void }) => void;
  guardUndo: (fn: () => void) => () => void;
  setFeedback: (text: string | null, tone?: "warning" | "info") => void;
  resolveParams: (params?: Record<string, string | number>) => Record<string, string | number>;
}

/**
 * The planner's plan actions (design §4.2): planAt (palette tap or drop in a
 * month view), planNext (inspector, "Plan after"), offerPlanAfter (Now view,
 * drop on a planted cell) and changePlan (postpone, skip, delete). Every
 * change snapshots the bed's plantings for undo, through the undo stack and
 * a guarded toast action.
 */
export function usePlanActions({ gardenId, openBed, viewMonth, view, ctx, gridCellSizeCm, placingPlantId, pushUndo, guardUndo, setFeedback, resolveParams }: Args) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const { toast } = useToast();
  const { addPlanting, deletePlanting, postponePlanting, skipPlanting } = useStore(useShallow((s) => ({
    addPlanting: s.addPlanting, deletePlanting: s.deletePlanting, postponePlanting: s.postponePlanting, skipPlanting: s.skipPlanting,
  })));
  const todayIso = isoDay(startOfDay(ctx.today));
  const pastView = viewMonth ? isPastMonth(viewMonth, ctx.today) : false;

  // Consecutive taps with the same plant and day on neighbouring cells extend one block.
  // Choosing another plant or another month starts a new one.
  // The ref remembers which palette choice and month the block belongs to; a change of either resets it.
  const lastPlanRef = useRef<{ bedId: string; plantId: string; date: string; id: string; placing: string | null; at: string } | null>(null);
  const atKey = viewMonth ? formatAt(viewMonth) : null;
  useEffect(() => {
    const last = lastPlanRef.current;
    if (last && (last.placing !== placingPlantId || last.at !== atKey)) lastPlanRef.current = null;
  }, [placingPlantId, atKey]);

  /**
   * A month view: a palette tap or drop plans the crop. The day is
   * suggestPlannedDate's (never before today). Checked like placeAt, on the
   * month as it stands without the crop the plan follows in this cell, plus
   * plantingIssues; a warning comes as a toast with undo.
   */
  const planAt = useCallback((plantId: string, x: number, y: number): boolean => {
    if (!gardenId || !openBed || !viewMonth || !view) return false;
    if (pastView) {
      setFeedback(t("planner.plan.pastReadOnly"));
      return false;
    }
    const key = `${x}-${y}`;
    if ((openBed.paths ?? []).includes(key)) {
      setFeedback(t("planner.onPath"));
      return false;
    }
    const checkBed = { ...view.bed, cells: view.bed.cells.filter((c) => c.cellX !== x || c.cellY !== y) };
    const result = validatePlacement(plantId, x, y, checkBed, ctx.plantMap, bedCellCm(openBed, gridCellSizeCm));
    const error = result.issues.find((i) => i.severity === "error");
    if (error) {
      setFeedback(t(error.messageKey, resolveParams(error.messageParams)));
      return false;
    }
    let date = suggestPlannedDate(openBed, plantId, [key], viewMonth, ctx);
    if (date < todayIso) date = todayIso;
    const gid = gardenId;
    const bedId = openBed.id;
    const before = openBed.plantings;
    const at = formatAt(viewMonth);
    const last = lastPlanRef.current;
    const block = last && last.bedId === bedId && last.plantId === plantId && last.date === date && last.placing === placingPlantId && last.at === at
      ? openBed.plantings.find((p) => p.id === last.id)
      : undefined;
    const adjacent = !!block?.cells.some((k) => {
      const [bx, by] = parseKey(k);
      return Math.abs(bx - x) + Math.abs(by - y) === 1;
    });
    const id = addPlanting(gid, bedId, { plantId, cells: [key], plannedDate: date }, { extend: adjacent ? block!.id : undefined });
    if (!id) return false;
    lastPlanRef.current = { bedId, plantId, date, id, placing: placingPlantId, at };
    const revert = () => useStore.getState().setBedPlantings(gid, bedId, before);
    pushUndo({ label: "plan", undo: revert });
    const stored = storedBed(gid, bedId);
    const planting = stored?.plantings.find((p) => p.id === id);
    const warnings = stored && planting
      ? plantingIssues(stored, planting, ctx).filter((i) => i.severity === "warning" && (!i.cells || i.cells.includes(key)))
      : [];
    const neighbour = result.issues.find((i) => i.type === "antagonist" && i.messageKey === "validation.antagonistDirect");
    const warning = warnings[0] ? issueText(warnings[0]) : neighbour ? t(neighbour.messageKey, resolveParams(neighbour.messageParams)) : null;
    if (warning) {
      toast(warning, "warning", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
      setFeedback(null);
    } else {
      setFeedback(t("planner.plan.plannedFor", { plant: getPlantName(plantId), date: formatDate(date, "short") }), "info");
    }
    return true;
  }, [gardenId, openBed, viewMonth, view, pastView, gridCellSizeCm, ctx, todayIso, placingPlantId, addPlanting, pushUndo, guardUndo, t, resolveParams, setFeedback, toast, issueText, getPlantName, formatDate]);

  /** Creates a plan from the inspector or a "Plan after" offer, with undo. */
  const planNext = useCallback((bedId: string, req: PlanNextRequest) => {
    if (!gardenId) return;
    const gid = gardenId;
    const bed = storedBed(gid, bedId);
    if (!bed) return;
    const before = bed.plantings;
    const id = addPlanting(gid, bedId, { plantId: req.plantId, cells: req.keys, plannedDate: req.plannedDate, successionOf: req.successionOf });
    if (!id) return;
    const revert = () => useStore.getState().setBedPlantings(gid, bedId, before);
    pushUndo({ label: "plan", undo: revert });
    toast(t("planner.plan.plannedFor", { plant: getPlantName(req.plantId), date: formatDate(req.plannedDate, "short") }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(revert) },
    });
  }, [gardenId, addPlanting, pushUndo, guardUndo, toast, t, getPlantName, formatDate]);

  /** Now view, a drop on a planted cell: offer "Plan after <crop>" from its expected end. */
  const offerPlanAfter = useCallback((bed: Bed, plantId: string, x: number, y: number) => {
    const key = `${x}-${y}`;
    const occupant = bed.plantings.find((p) => p.status === "growing" && p.cells.includes(key));
    const end = occupant ? occupancy(occupant, bed, ctx).end : null;
    if (!occupant || !end) {
      setFeedback(t("planner.cellTaken"));
      return;
    }
    const date = end > startOfDay(ctx.today) ? isoDay(end) : todayIso;
    const crop = getPlantName(occupant.plantId);
    toast(t("planner.plan.cellTakenOffer", { crop, date: formatDate(date, "short") }), "info", {
      action: { label: t("planner.plan.planAfter", { crop }), onClick: () => planNext(bed.id, { plantId, keys: [key], plannedDate: date, successionOf: occupant.id }) },
    });
  }, [ctx, todayIso, getPlantName, toast, t, formatDate, planNext, setFeedback]);

  /** Timeline actions on a plan: postpone a week, skip, delete; each with undo. */
  const changePlan = useCallback((planting: Planting, kind: "postpone" | "skip" | "delete") => {
    if (!gardenId || !openBed) return;
    const gid = gardenId;
    const bedId = openBed.id;
    const before = openBed.plantings;
    if (kind === "postpone") postponePlanting(gid, bedId, planting.id, 7);
    else if (kind === "skip") skipPlanting(gid, bedId, planting.id, todayIso);
    else deletePlanting(gid, bedId, planting.id);
    const revert = () => useStore.getState().setBedPlantings(gid, bedId, before);
    pushUndo({ label: kind, undo: revert });
    const plant = getPlantName(planting.plantId);
    const moved = storedBed(gid, bedId)?.plantings.find((p) => p.id === planting.id);
    const message = kind === "postpone"
      ? t("planner.plan.postponed", { plant, date: formatDate(moved?.plannedDate ?? planting.plannedDate ?? todayIso, "short") })
      : kind === "skip" ? t("planner.plan.skipped", { plant }) : t("planner.plan.deleted", { plant });
    toast(message, "success", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
  }, [gardenId, openBed, postponePlanting, skipPlanting, deletePlanting, todayIso, pushUndo, guardUndo, getPlantName, t, formatDate, toast]);

  return { planAt, planNext, offerPlanAfter, changePlan, pastView };
}
