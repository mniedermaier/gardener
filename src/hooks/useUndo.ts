import { useState, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "@/store";
import { useToast } from "@/components/ui/Toast";

interface UndoAction {
  label: string;
  undo: () => void;
  /**
   * Edits of one field typed or stepped in a row: an action whose key equals the top entry's is not pushed, so the
   * top entry (recorded before the first of them) undoes them all at once.
   */
  coalesce?: string;
}

/**
 * Wraps an undo so it only runs while the store holds the state it was
 * recorded against: it captures `syncEpoch` now, and when sync has adopted or
 * merged a snapshot since (the epoch moved on), it does nothing and calls
 * `onStale` instead. A snapshot undo would otherwise overwrite what sync
 * brought in (docs/design/seasonal-planning.md §4.5).
 *
 * Every toast undo action goes through it, except the insert-only restores
 * (restoreBed, restoreGarden), which cannot overwrite synced data.
 */
export function guardUndo(fn: () => void, onStale?: () => void): () => void {
  const epoch = useStore.getState().syncEpoch;
  return () => {
    if (useStore.getState().syncEpoch !== epoch) {
      onStale?.();
      return;
    }
    fn();
  };
}

/** guardUndo bound to the toast "Undo is no longer available …" (planner.undoStale). */
export function useGuardUndo(): (fn: () => void) => () => void {
  const { toast } = useToast();
  const { t } = useTranslation();
  return useCallback((fn: () => void) => guardUndo(fn, () => toast(t("planner.undoStale"), "warning")), [toast, t]);
}

/**
 * Small per-component undo stack (max 20), with `coalesce` for runs of edits of one
 * field. The stack lives in a ref so the
 * undo side effect runs exactly once — calling it inside a state updater ran
 * it twice under StrictMode. Every entry is guarded (guardUndo): an entry
 * recorded before a sync adopt does nothing and says so.
 */
export function useUndo() {
  const stack = useRef<(UndoAction & { epoch: number })[]>([]);
  const [size, setSize] = useState(0);
  const guard = useGuardUndo();

  const pushUndo = useCallback((action: UndoAction) => {
    const top = stack.current[stack.current.length - 1];
    const epoch = useStore.getState().syncEpoch;
    // Not into an entry from before a sync: that one is stale, and the new edit deserves a step that works.
    if (action.coalesce !== undefined && top?.coalesce === action.coalesce && top.epoch === epoch) return;
    stack.current = [...stack.current.slice(-19), { ...action, epoch, undo: guard(action.undo) }];
    setSize(stack.current.length);
  }, [guard]);

  const undo = useCallback(() => {
    const last = stack.current.pop();
    setSize(stack.current.length);
    last?.undo();
  }, []);

  return { pushUndo, undo, canUndo: size > 0, guardUndo: guard };
}
