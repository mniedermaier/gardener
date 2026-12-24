import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { useFormat } from "@/hooks/useFormat";
import { useToast } from "@/components/ui/Toast";
import { useGuardUndo } from "@/hooks/useUndo";
import { usePlantingLifecycle } from "@/hooks/usePlantingLifecycle";
import { nextDue } from "@/lib/tasks";
import { todayISO } from "@/lib/format";
import type { Task } from "@/types/task";
import type { Planting } from "@/types/garden";

/** Relative date in mid-sentence: "morgen", not "Morgen". */
const inline = (s: string) => (/^\p{L}/u.test(s) ? s.charAt(0).toLocaleLowerCase() + s.slice(1) : s);

/** The plan a plan task's transplant/sow outdoors stands for, while it is still a plan. */
function planOfTask(task: Task): { gardenId: string; bedId: string; planting: Planting } | null {
  if (task.source !== "plan" || (task.type !== "transplant" && task.type !== "sow_outdoors") || !task.plantingId || !task.bedId) return null;
  const bed = useStore.getState().gardens.find((g) => g.id === task.gardenId)?.beds.find((b) => b.id === task.bedId);
  const planting = bed?.plantings.find((p) => p.id === task.plantingId && p.status === "planned");
  return planting ? { gardenId: task.gardenId, bedId: task.bedId, planting } : null;
}

/**
 * Checking a task off, the same everywhere (dashboard and task page):
 * recurring tasks roll forward to their next date, others are closed;
 * both with an undo toast. Checking off the transplant or sowing task of a
 * plan also marks the plan planted (today), with one undo for both.
 */
export function useTaskActions() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { formatDate } = useFormat();
  const guardUndo = useGuardUndo();
  const { promote } = usePlantingLifecycle();
  const updateTask = useStore(useShallow((s) => s.updateTask));

  const complete = useCallback(async (task: Task) => {
    const next = nextDue(task);
    if (next) {
      updateTask(task.id, { dueDate: next });
      toast(t("calendar.nextOccurrence", { title: task.title, date: inline(formatDate(next, "relative")) }), "success", {
        action: { label: t("common.undo"), onClick: () => updateTask(task.id, { dueDate: task.dueDate }) },
      });
      return;
    }
    const plan = planOfTask(task);
    // Completed first: once the plan is growing, the sync no longer wants an
    // open planting task and would remove it.
    updateTask(task.id, { completedDate: todayISO() });
    if (plan) {
      // The plan's other open tasks (sow indoors, harden off) are no longer
      // wanted once it grows and the sync removes them; undo puts them back
      // (in "suggest only" the sync would not re-create them).
      const openBefore = useStore.getState().tasks.filter((x) => x.source === "plan" && x.plantingId === plan.planting.id && x.id !== task.id && !x.completedDate);
      let revertPlan: (() => void) | null = null;
      const promoted = await promote(plan.gardenId, plan.bedId, plan.planting, { inline: true, onPromoted: (revert) => { revertPlan = revert; } });
      if (!promoted) {
        // Declined (crops still on the cells): the task stays open.
        updateTask(task.id, { completedDate: undefined });
        return;
      }
      toast(t("calendar.planTaskDone", { title: task.title }), "success", {
        action: {
          label: t("common.undo"),
          onClick: guardUndo(() => {
            revertPlan?.();
            useStore.getState().restoreTasks(openBefore);
            updateTask(task.id, { completedDate: undefined });
          }),
        },
      });
      return;
    }
    toast(t("dashboard.taskDone", { title: task.title }), "success", {
      action: { label: t("common.undo"), onClick: () => updateTask(task.id, { completedDate: undefined }) },
    });
  }, [updateTask, toast, t, formatDate, promote, guardUndo]);

  // A plan task reopened by hand is the user's from then on: the sync would
  // otherwise remove it again once its plan moved on (planted, cleared).
  const reopen = useCallback(
    (task: Task) => updateTask(task.id, task.source === "plan" ? { completedDate: undefined, userEdited: true } : { completedDate: undefined }),
    [updateTask],
  );

  return { complete, reopen };
}
