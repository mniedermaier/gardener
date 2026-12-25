import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { CalendarCheck, CalendarPlus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { useToday } from "@/hooks/useToday";
import { toISODate } from "@/lib/format";
import type { WeatherAlert } from "@/lib/weatherAlerts";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";

/**
 * "Gieß-Aufgabe hinzufügen" on a dry bed (docs/design/iot.md §10.5), modelled
 * on FrostTaskButton: a `water` task for the bed due today, with undo. When
 * an open `water` task for that bed is due today already (added here, on
 * another device or by hand), the button opens it instead ("Gießen geplant").
 * The alert closes when the moisture recovers, never by completing the task.
 */
export function SensorTaskButton({ alert, className }: { alert: WeatherAlert; className?: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const navigate = useNavigate();
  const { toast } = useToast();
  const today = toISODate(useToday());
  const { tasks, addTask, deleteTask } = useStore(useShallow((s) => ({ tasks: s.tasks, addTask: s.addTask, deleteTask: s.deleteTask })));
  const target = alert.target;
  if (alert.type !== "soil_dry" || !target?.bedId) return null;
  const bedId = target.bedId;
  const bed = String(alert.titleParams?.bed ?? "");
  const existing = tasks.find((x) => !x.completedDate && x.type === "water" && x.bedId === bedId && x.dueDate.slice(0, 10) === today);

  if (existing) {
    return (
      <Button variant="ghost" size="sm" className={className} aria-label={t("alerts.sensorWaterPlannedNamed", { bed })} onClick={() => navigate(`/tasks?task=${encodeURIComponent(existing.id)}`)}>
        <CalendarCheck size={16} aria-hidden="true" />
        {t("alerts.sensorWaterPlanned")}
      </Button>
    );
  }

  const create = () => {
    const p = alert.descriptionParams ?? {};
    addTask({
      gardenId: target.gardenId,
      bedId,
      type: "water",
      title: t("alerts.sensorWaterTask", { bed }),
      dueDate: today,
      description: t("alerts.sensorWaterTaskDesc", {
        moisture: f.formatPercent(Number(p.moisture) / 100),
        dryBelow: f.formatPercent(Number(p.dryBelow) / 100),
      }),
    });
    const added = useStore.getState().tasks.at(-1);
    toast(t("alerts.sensorWaterTaskAdded", { bed }), "success", {
      action: added ? { label: t("common.undo"), onClick: () => deleteTask(added.id) } : undefined,
    });
  };

  return (
    <Button variant="secondary" size="sm" className={className} aria-label={t("alerts.sensorWaterTaskNamed", { bed })} onClick={create}>
      <CalendarPlus size={16} aria-hidden="true" />
      {t("alerts.sensorWaterTaskAction")}
    </Button>
  );
}
