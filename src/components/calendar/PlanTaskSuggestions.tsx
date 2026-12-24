import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { desiredPlanTasks } from "@/store/planTaskSync";
import { desiredToTask, missingPlanTasks, type DesiredTask } from "@/lib/planTasks";
import { toISODate } from "@/lib/format";
import { useToday } from "@/hooks/useToday";
import { useFormat } from "@/hooks/useFormat";
import { List, ListRow } from "@/components/ui/List";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { useToast } from "@/components/ui/Toast";

const MAX_ROWS = 5;

/**
 * "Suggest only" (Settings › Plan tasks): the tasks the bed plan would create
 * and that do not exist yet, each with Add and Dismiss, plus Add all.
 * Dismissing records the same tombstone as deleting a plan task.
 */
export const PlanTaskSuggestions = memo(function PlanTaskSuggestions({ bedNames }: { bedNames: Map<string, string> }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { formatDate } = useFormat();
  const today = useToday();
  const { planTaskMode, gardens, customPlants, lastFrostDate, locationLat, tasks, restoreTasks, setPlanTasksDismissed } = useStore(
    useShallow((s) => ({
      planTaskMode: s.planTaskMode, gardens: s.gardens, customPlants: s.customPlants, lastFrostDate: s.lastFrostDate,
      locationLat: s.locationLat, tasks: s.tasks, restoreTasks: s.restoreTasks, setPlanTasksDismissed: s.setPlanTasksDismissed,
    })),
  );

  // The plan's wish only changes with the plan and its inputs; checking a task off must not recompute it.
  const desired = useMemo(
    () => (planTaskMode === "suggest"
      ? desiredPlanTasks({ gardens, customPlants, lastFrostDate, locationLat }, t, today).sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.key.localeCompare(b.key))
      : []),
    [planTaskMode, gardens, customPlants, lastFrostDate, locationLat, t, today],
  );
  const suggestions = useMemo(() => missingPlanTasks(tasks, desired, toISODate(today)), [tasks, desired, today]);

  if (suggestions.length === 0) return null;

  const add = (list: DesiredTask[]) => {
    restoreTasks(list.map(desiredToTask));
    toast(t("calendar.suggestions.added", { count: list.length }), "success");
  };
  const dismiss = (d: DesiredTask) => {
    const mark = [{ gardenId: d.gardenId, bedId: d.bedId, plantingId: d.plantingId, suffix: `${d.kind}:${d.n}` }];
    setPlanTasksDismissed(mark, true);
    toast(t("calendar.suggestions.dismissed", { title: d.title }), "success", {
      action: { label: t("common.undo"), onClick: () => setPlanTasksDismissed(mark, false) },
    });
  };
  const hidden = suggestions.length - MAX_ROWS;

  return (
    <List
      headingLevel={2}
      className="mb-4"
      header={
        <span className="flex items-center justify-between gap-3">
          <span>{t("calendar.suggestions.title", { count: suggestions.length })}</span>
          {suggestions.length > 1 && (
            <Button variant="ghost" size="sm" className="-my-1.5" onClick={() => add(suggestions)}>
              <Plus size={14} aria-hidden="true" />
              {t("calendar.suggestions.addAll")}
            </Button>
          )}
        </span>
      }
    >
      {suggestions.slice(0, MAX_ROWS).map((d) => (
        <ListRow
          key={d.key}
          title={d.title}
          meta={[bedNames.get(d.bedId), <time key="d" dateTime={d.dueDate}>{formatDate(d.dueDate, "short")}</time>]}
          actions={
            <>
              <IconButton icon={Plus} tone="brand" label={t("calendar.suggestions.add", { title: d.title })} onClick={() => add([d])} />
              <IconButton icon={X} label={t("calendar.suggestions.dismiss", { title: d.title })} onClick={() => dismiss(d)} />
            </>
          }
        />
      ))}
      {hidden > 0 && (
        <li className="px-4 py-2 text-sm text-gray-500 dark:text-gray-400">{t("calendar.suggestions.more", { count: hidden })}</li>
      )}
    </List>
  );
});
