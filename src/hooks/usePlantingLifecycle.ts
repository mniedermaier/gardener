import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "@/store";
import { isSquareFootprint } from "@/lib/plantCounts";
import type { Planting } from "@/types/garden";
import { occupantsOf, promotedKeys } from "@/lib/lifecycle";
import { findPlanting, layerOf, type Layer } from "@/lib/layers";
import { toISODate } from "@/lib/format";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { useGuardUndo } from "@/hooks/useUndo";
import { useToast } from "@/components/ui/Toast";

/** The bed as stored now (undo callbacks run long after the render that made them). */
export const storedBed = (gid: string, bedId: string) => useStore.getState().gardens.find((g) => g.id === gid)?.beds.find((b) => b.id === bedId);

/** The layer of the bed that holds planting `id` (main when it is not found), and that layer's array. */
function layerSnapshot(gid: string, bedId: string, id: string): { layer: Layer; before: Planting[] } | null {
  const bed = storedBed(gid, bedId);
  if (!bed) return null;
  const layer = findPlanting(bed, id)?.layer ?? "main";
  return { layer, before: layerOf(bed, layer) };
}

/** Whether the layer still is the array captured before the action (nothing changed). */
function unchanged(gid: string, bedId: string, layer: Layer, before: Planting[]): boolean {
  const bed = storedBed(gid, bedId);
  return !bed || layerOf(bed, layer) === before;
}

/** Puts one layer back (undo); the other layer stays as it is now (design intercropping §4). */
export function restoreLayer(gid: string, bedId: string, layer: Layer, before: Planting[]): void {
  const store = useStore.getState();
  if (layer === "main") {
    store.setBedPlantings(gid, bedId, before);
    return;
  }
  const bed = storedBed(gid, bedId);
  if (bed) store.setBedPlantings(gid, bedId, bed.plantings, before);
}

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

  /** Records the undo (stack + toast) for a snapshot of one layer taken before the change. */
  const offerUndo = useCallback((gid: string, bedId: string, layer: Layer, before: Planting[], label: string, message: string) => {
    const revert = () => restoreLayer(gid, bedId, layer, before);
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
    // An intercrop shares its keys on purpose: promoting it clears nothing, so nothing to ask.
    if (!opts.confirmed && findPlanting(bed, plan.id)?.layer !== "intercrop") {
      const occupants = occupantsOf(bed.plantings, promotedKeys(plan, isSquareFootprint(bed, plan) ? undefined : opts.keys), plan.id, bed);
      if (occupants.length > 0) {
        const crops = occupants.map((o) => t("planner.life.cropCells", { crop: getPlantName(o.planting.plantId), count: o.keys.length })).join(", ");
        const ok = await confirm(t("planner.life.confirmOccupants", { crops, plant }), { confirmLabel: t("planner.life.clearAndPlant"), danger: false });
        if (!ok) return false;
      }
    }
    const snap = layerSnapshot(gid, bedId, plan.id);
    if (!snap) return false;
    const { layer, before } = snap;
    const id = useStore.getState().promotePlanting(gid, bedId, plan.id, opts.date ?? toISODate(), opts.keys);
    if (!id) return false;
    if (opts.inline) opts.onPromoted?.(() => restoreLayer(gid, bedId, layer, before));
    else offerUndo(gid, bedId, layer, before, "promote", t("planner.life.promoted", { plant }));
    return true;
  }, [getPlantName, confirm, t, offerUndo]);

  /** Clear into history (harvest finished); `keys` clears only those cells. */
  const clear = useCallback((gid: string, bedId: string, planting: Planting, opts: { date?: string; keys?: string[] } = {}) => {
    const snap = layerSnapshot(gid, bedId, planting.id);
    if (!snap) return;
    const { layer, before } = snap;
    useStore.getState().clearPlanting(gid, bedId, planting.id, opts.date ?? toISODate(), opts.keys);
    if (unchanged(gid, bedId, layer, before)) return;
    offerUndo(gid, bedId, layer, before, "clear", t("planner.life.cleared", { plant: getPlantName(planting.plantId) }));
  }, [offerUndo, t, getPlantName]);

  /**
   * A growing crop with a future planting day back into a plan. With
   * `inline`, the caller shows the change and its undo itself (a dialog,
   * where a toast would sit unreachable behind the modal): no toast, no
   * stack entry, and the guarded revert is returned. Null when nothing changed.
   */
  const turnIntoPlan = useCallback((gid: string, bedId: string, planting: Planting, opts: { inline?: boolean } = {}): (() => void) | null => {
    const snap = layerSnapshot(gid, bedId, planting.id);
    if (!snap || !planting.plantedDate) return null;
    const { layer, before } = snap;
    useStore.getState().turnIntoPlan(gid, bedId, planting.id);
    if (unchanged(gid, bedId, layer, before)) return null;
    if (opts.inline) return guardUndo(() => restoreLayer(gid, bedId, layer, before));
    offerUndo(gid, bedId, layer, before, "plan", t("planner.life.turnedIntoPlan", { plant: getPlantName(planting.plantId), date: formatDate(planting.plantedDate, "short") }));
    return null;
  }, [offerUndo, t, getPlantName, formatDate, guardUndo]);

  /** Moves a plan by a week. */
  const postpone = useCallback((gid: string, bedId: string, plan: Planting) => {
    const snap = layerSnapshot(gid, bedId, plan.id);
    if (!snap) return;
    const { layer, before } = snap;
    useStore.getState().postponePlanting(gid, bedId, plan.id, 7);
    const after = storedBed(gid, bedId);
    const moved = after ? findPlanting(after, plan.id)?.planting : undefined;
    if (!moved || moved.plannedDate === plan.plannedDate) return;
    offerUndo(gid, bedId, layer, before, "postpone", t("planner.plan.postponed", { plant: getPlantName(plan.plantId), date: formatDate(moved.plannedDate!, "short") }));
  }, [offerUndo, t, getPlantName, formatDate]);

  /** Skips a plan (it stays in history as skipped). */
  const skip = useCallback((gid: string, bedId: string, plan: Planting) => {
    const snap = layerSnapshot(gid, bedId, plan.id);
    if (!snap) return;
    const { layer, before } = snap;
    useStore.getState().skipPlanting(gid, bedId, plan.id, toISODate());
    if (unchanged(gid, bedId, layer, before)) return;
    offerUndo(gid, bedId, layer, before, "skip", t("planner.plan.skipped", { plant: getPlantName(plan.plantId) }));
  }, [offerUndo, t, getPlantName]);

  return { promote, clear, turnIntoPlan, postpone, skip };
}
