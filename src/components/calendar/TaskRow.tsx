import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { startOfMonth } from "date-fns";
import { Check, LayoutGrid, Repeat } from "lucide-react";
import type { Task } from "@/types/task";
import type { Plant } from "@/types/plant";
import type { TaskGroup } from "@/lib/tasks";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { ListRow } from "@/components/ui/List";
import { Badge } from "@/components/ui/Badge";
import { TONE_SOFT } from "@/components/ui/tone";
import { formatAt } from "@/components/planner/planTime";
import { toDate, todayISO } from "@/lib/format";

/**
 * Planner link of a plan task: its bed at the month of the due date (this
 * month once that is past: past months are read-only, as PlannedThisWeek).
 */
function plannerLink(task: Task): string | null {
  if (task.source !== "plan" || !task.bedId) return null;
  const due = task.dueDate.slice(0, 10);
  const today = todayISO();
  const day = toDate(due < today ? today : due);
  if (!day) return null;
  return `/planner?${new URLSearchParams({ bed: task.bedId, at: formatAt(startOfMonth(day)) }).toString()}`;
}

interface Props {
  task: Task;
  group: TaskGroup;
  plant?: Plant;
  bedName?: string;
  onComplete: (task: Task) => void;
  onReopen?: (task: Task) => void;
  /** Whole row → edit dialog (task page) or deep link (dashboard). */
  onOpen?: (task: Task) => void;
  /** Row menu (task page). */
  actions?: ReactNode;
}

/**
 * One task row for the dashboard and the task page: round checkbox on the
 * left (tap to complete, tap again to reopen), title with overdue/recurring
 * badges, "Typ · Beet · Pflanze · Datum" meta.
 */
export const TaskRow = memo(function TaskRow({ task, group, plant, bedName, onComplete, onReopen, onOpen, actions }: Props) {
  const { t, i18n } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const done = !!task.completedDate;
  // A task from an older version, a backup or sync may carry no type or one this version does not know.
  const typeKey = `calendar.taskTypes.${task.type}`;
  const typeLabel = task.type && i18n.exists(typeKey) ? t(typeKey) : t("calendar.taskTypeUnknown");
  const due = task.dueDate.slice(0, 10);
  const plantName = plant ? getPlantName(plant.id) : null;
  const planLink = plannerLink(task);

  const meta = [
    task.type === "custom" ? null : typeLabel,
    // Glossary order: plant · bed.
    plantName && !task.title.includes(plantName) ? plantName : null,
    bedName ?? null,
    // The group header already says "Heute"/"Morgen"; within a group every row
    // uses the same date format.
    done
      ? t("calendar.doneOn", { date: formatDate(task.completedDate!.slice(0, 10), "relativeInline") })
      : group === "overdue" || group === "today" || group === "tomorrow" ? null
        // Short dates use non-breaking spaces: "Di., 13. Okt." wraps as a whole.
        : formatDate(due, group === "later" ? "short" : "weekdayDate"),
  ];

  return (
    <ListRow
      muted={done}
      onClick={onOpen ? () => onOpen(task) : undefined}
      clickLabel={task.title}
      leading={
        <button
          type="button"
          onClick={() => (done ? onReopen?.(task) : onComplete(task))}
          disabled={done && !onReopen}
          aria-label={done ? t("calendar.reopenNamed", { title: task.title }) : t("dashboard.markDone", { title: task.title })}
          aria-pressed={done}
          className="group/check relative z-10 -m-1.5 inline-flex size-11 items-center justify-center rounded-full"
        >
          <span
            className={
              done
                ? "inline-flex size-6 items-center justify-center rounded-full bg-garden-600 text-white dark:bg-garden-400 dark:text-gray-950"
                : "inline-flex size-6 items-center justify-center rounded-full border-2 border-gray-400 text-transparent transition-colors group-hover/check:border-garden-600 group-hover/check:text-garden-600 dark:border-white/30 dark:group-hover/check:border-garden-400 dark:group-hover/check:text-garden-300"
            }
          >
            <Check size={14} strokeWidth={3} aria-hidden="true" />
          </span>
        </button>
      }
      title={<span className={done ? "line-through" : undefined}>{task.title}</span>}
      badges={
        <>
          {group === "overdue" && <Badge tone="danger" dot>{t("calendar.overdueSince", { date: formatDate(due, "relative"), dateInline: formatDate(due, "relativeInline") })}</Badge>}
          {task.recurring && <Badge icon={Repeat} title={t("calendar.recurrence")}>{t(`calendar.recurring.${task.recurring.interval}`)}</Badge>}
          {/* "From plan": a badge-sized link into the planner; the pseudo-element gives it a 44 px hit area above the row's own button. */}
          {planLink && (
            <Link
              to={planLink}
              aria-label={t("calendar.fromPlanOpen", { title: task.title })}
              className={`relative z-10 inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium after:absolute after:-inset-y-3 after:-inset-x-1 after:content-[''] hover:underline ${TONE_SOFT.brand}`}
            >
              <LayoutGrid size={12} aria-hidden="true" className="shrink-0" />
              {t("calendar.fromPlan")}
            </Link>
          )}
        </>
      }
      meta={meta}
      description={task.description}
      // No trailing icon: it appeared on some rows only and read as a control.
      // Type, bed and plant are all named in the meta line.
      actions={actions}
    />
  );
});
