import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "@/store";
import type { Planting } from "@/types/garden";
import { occupantsOf, promotedKeys } from "@/lib/lifecycle";
import { toISODate } from "@/lib/format";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { useGuardUndo } from "@/hooks/useUndo";
import { useToast } from "@/components/ui/Toast";

const storedBed = (gid: string, bedId: string) => useStore.getState().gardens.find((g) => g.id === gid)?.beds.find((b) => b.id === bedId);

interface Options {
  /** The caller's undo stack (planner); toast undo actions are offered either way. */
  pushUndo?: (action: { label: string; undo: () => void }) => void;
}

/**
 * The lifecycle actions of one planting (design §4.4), shared by the planner
 * (cell timeline) and the dashboard card "Planned for this week": mark
 * planted, clear, turn into plan, postpone, skip. Every action snapshots the
 * bed's plantings and offers a guarded undo (toast, and the planner's stack).
 */
export function usePlantingLifecycle({ pushUndo }: Options = {}) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const { toast, confirm } = useToast();
  const guardUndo = useGuardUndo();

  /** Records the undo (stack + toast) for a bed snapshot taken before the change. */
  const offerUndo = useCallback((gid: string, bedId: string, before: Planting[], label: string, message: string) => {
    const revert = () => useStore.getState().setBedPlantings(gid, bedId, before);
    pushUndo?.({ label, undo: revert });
    toast(message, "success", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
  }, [pushUndo, toast, t, guardUndo]);

  /**
   * Mark planted. Growing crops on the cells are cleared on the planting day;
   * unless the caller already showed that (`confirmed`), a confirmation asks
   * first. Resolves to whether the plan was promoted. With `inline`, the
   * caller offers the undo itself (completing a plan task: one toast for both):
   * no toast, no stack entry, and `onPromoted` receives the revert (unguarded:
   * the caller guards its combined undo).
   */
  const promote = useCallback(async (
    gid: string,
    bedId: string,
    plan: Planting,
    opts: { date?: string; keys?: string[]; confirmed?: boolean; inline?: boolean; onPromoted?: (revert: () => void) => void } = {},
  ): Promise<boolean> => {
    const bed = storedBed(gid, bedId);
    if (!bed) return false;
    const plant = getPlantName(plan.plantId);
    if (!opts.confirmed) {
      const occupants = occupantsOf(bed.plantings, promotedKeys(plan, opts.keys), plan.id);
      if (occupants.length > 0) {
        const crops = occupants.map((o) => t("planner.life.cropCells", { crop: getPlantName(o.planting.plantId), count: o.keys.length })).join(", ");
        const ok = await confirm(t("planner.life.confirmOccupants", { crops, plant }), { confirmLabel: t("planner.life.clearAndPlant"), danger: false });
        if (!ok) return false;
      }
    }
    const current = storedBed(gid, bedId);
    if (!current) return false;
    const before = current.plantings;
    const id = useStore.getState().promotePlanting(gid, bedId, plan.id, opts.date ?? toISODate(), opts.keys);
    if (!id) return false;
    if (opts.inline) opts.onPromoted?.(() => useStore.getState().setBedPlantings(gid, bedId, before));
    else offerUndo(gid, bedId, before, "promote", t("planner.life.promoted", { plant }));
    return true;
  }, [getPlantName, confirm, t, offerUndo]);

  /** Clear into history (harvest finished); `keys` clears only those cells. */
  const clear = useCallback((gid: string, bedId: string, planting: Planting, opts: { date?: string; keys?: string[] } = {}) => {
    const bed = storedBed(gid, bedId);
    if (!bed) return;
    const before = bed.plantings;
    useStore.getState().clearPlanting(gid, bedId, planting.id, opts.date ?? toISODate(), opts.keys);
    if (storedBed(gid, bedId)?.plantings === before) return;
    offerUndo(gid, bedId, before, "clear", t("planner.life.cleared", { plant: getPlantName(planting.plantId) }));
  }, [offerUndo, t, getPlantName]);

  /**
   * A growing crop with a future planting day back into a plan. With
   * `inline`, the caller shows the change and its undo itself (a dialog,
   * where a toast would sit unreachable behind the modal): no toast, no
   * stack entry, and the guarded revert is returned. Null when nothing changed.
   */
  const turnIntoPlan = useCallback((gid: string, bedId: string, planting: Planting, opts: { inline?: boolean } = {}): (() => void) | null => {
    const bed = storedBed(gid, bedId);
    if (!bed || !planting.plantedDate) return null;
    const before = bed.plantings;
    useStore.getState().turnIntoPlan(gid, bedId, planting.id);
    if (storedBed(gid, bedId)?.plantings === before) return null;
    if (opts.inline) return guardUndo(() => useStore.getState().setBedPlantings(gid, bedId, before));
    offerUndo(gid, bedId, before, "plan", t("planner.life.turnedIntoPlan", { plant: getPlantName(planting.plantId), date: formatDate(planting.plantedDate, "short") }));
    return null;
  }, [offerUndo, t, getPlantName, formatDate, guardUndo]);

  /** Moves a plan by a week. */
  const postpone = useCallback((gid: string, bedId: string, plan: Planting) => {
    const bed = storedBed(gid, bedId);
    if (!bed) return;
    const before = bed.plantings;
    useStore.getState().postponePlanting(gid, bedId, plan.id, 7);
    const moved = storedBed(gid, bedId)?.plantings.find((p) => p.id === plan.id);
    if (!moved || moved.plannedDate === plan.plannedDate) return;
    offerUndo(gid, bedId, before, "postpone", t("planner.plan.postponed", { plant: getPlantName(plan.plantId), date: formatDate(moved.plannedDate!, "short") }));
  }, [offerUndo, t, getPlantName, formatDate]);

  /** Skips a plan (it stays in history as skipped). */
  const skip = useCallback((gid: string, bedId: string, plan: Planting) => {
    const bed = storedBed(gid, bedId);
    if (!bed) return;
    const before = bed.plantings;
    useStore.getState().skipPlanting(gid, bedId, plan.id, toISODate());
    if (storedBed(gid, bedId)?.plantings === before) return;
    offerUndo(gid, bedId, before, "skip", t("planner.plan.skipped", { plant: getPlantName(plan.plantId) }));
  }, [offerUndo, t, getPlantName]);

  return { promote, clear, turnIntoPlan, postpone, skip };
}
