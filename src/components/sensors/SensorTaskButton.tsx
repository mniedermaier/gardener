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
import { useAlertText } from "@/components/weather/alerts";
import { useToast } from "@/components/ui/Toast";

/**
 * The task button of a sensor alert: "Gieß-Aufgabe hinzufügen" on a dry bed,
 * "Prüfaufgabe hinzufügen" on a failed irrigation run, nothing otherwise.
 *
 * "Gieß-Aufgabe hinzufügen" on a dry bed (docs/design/iot.md §10.5), modelled
 * on FrostTaskButton: a `water` task for the bed due today, with undo. When
 * an open `water` task for that bed is due today already (added here, on
 * another device or by hand), the button opens it instead ("Gießen geplant").
 * The alert closes when the moisture recovers, never by completing the task.
 * While the bed's valve waters it (and two hours after), no task is offered.
 */
export function SensorTaskButton({ alert, className }: { alert: WeatherAlert; className?: string }) {
  if (alert.type === "irrigation_failed") return <CheckIrrigationButton alert={alert} className={className} />;
  // The bed's valve is watering it, or did less than two hours ago: no water task meanwhile (§8, PR 5).
  if (alert.type !== "soil_dry" || !alert.target?.bedId || alert.irrigation?.holdsTask) return null;
  return <WaterTaskButton alert={alert} className={className} />;
}

function WaterTaskButton({ alert, className }: { alert: WeatherAlert; className?: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const navigate = useNavigate();
  const { toast } = useToast();
  const today = toISODate(useToday());
  const { tasks, addTask, deleteTask } = useStore(useShallow((s) => ({ tasks: s.tasks, addTask: s.addTask, deleteTask: s.deleteTask })));
  const target = alert.target!;
  const bedId = target.bedId!;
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

/**
 * "Prüfaufgabe hinzufügen" on a failed irrigation run (§10.5): a `custom` task
 * "Bewässerung prüfen · <place>" due today with the alert's text, with undo;
 * once such a task is open for today the button opens it ("Prüfung geplant").
 */
function CheckIrrigationButton({ alert, className }: { alert: WeatherAlert; className?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const alertText = useAlertText();
  const today = toISODate(useToday());
  const { tasks, addTask, deleteTask } = useStore(useShallow((s) => ({ tasks: s.tasks, addTask: s.addTask, deleteTask: s.deleteTask })));
  const target = alert.target;
  if (!target) return null;
  const text = alertText(alert);
  // The place as the alert names it (a bed, a map object, the garden; an unnamed map object by its kind).
  const p = alert.titleParams ?? {};
  const place = String(p.place ?? "") || (typeof p.siteKind === "string" ? t(`site.kind.${p.siteKind}`) : "");
  const title = t("alerts.irrigationCheckTask", { place });
  const existing = tasks.find((x) => !x.completedDate && x.type === "custom" && x.title === title && x.dueDate.slice(0, 10) === today);

  if (existing) {
    return (
      <Button variant="ghost" size="sm" className={className} aria-label={t("alerts.irrigationCheckPlannedNamed", { place })} onClick={() => navigate(`/tasks?task=${encodeURIComponent(existing.id)}`)}>
        <CalendarCheck size={16} aria-hidden="true" />
        {t("alerts.irrigationCheckPlanned")}
      </Button>
    );
  }

  const create = () => {
    addTask({ gardenId: target.gardenId, ...(target.bedId ? { bedId: target.bedId } : {}), type: "custom", title, dueDate: today, description: text.description });
    const added = useStore.getState().tasks.at(-1);
    toast(t("alerts.irrigationCheckTaskAdded", { place }), "success", {
      action: added ? { label: t("common.undo"), onClick: () => deleteTask(added.id) } : undefined,
    });
  };

  return (
    <Button variant="secondary" size="sm" className={className} aria-label={t("alerts.irrigationCheckTaskNamed", { place })} onClick={create}>
      <CalendarPlus size={16} aria-hidden="true" />
      {t("alerts.irrigationCheckTaskAction")}
    </Button>
  );
}
