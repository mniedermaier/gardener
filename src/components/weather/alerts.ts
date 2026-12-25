import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { BatteryLow, CircleCheck, Droplet, Droplets, Snowflake, Sprout, Sun, Thermometer, ThermometerSnowflake, TriangleAlert, WifiOff, type LucideIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { usePlantMap } from "@/hooks/usePlants";
import { useFormat } from "@/hooks/useFormat";
import { useToday } from "@/hooks/useToday";
import { toDate, toISODate } from "@/lib/format";
import { alertMemberIds, getAllAlerts, isCardDismissed, groupAlerts, type AlertGroup, type WeatherAlert } from "@/lib/weatherAlerts";
import { useToast } from "@/components/ui/Toast";
import type { WeatherForecastItem } from "@/types/weather";
import type { Plant } from "@/types/plant";
import type { Tone } from "@/components/ui/tone";

export const ALERT_ICON: Record<WeatherAlert["type"], LucideIcon> = {
  frost: Snowflake,
  heat: Sun,
  greenhouse_hot: Thermometer,
  greenhouse_cold: Snowflake,
  watering: Droplets,
  weekly: Sprout,
  soil_dry: Droplet,
  greenhouse_frost_measured: ThermometerSnowflake,
  irrigation_done: CircleCheck,
  irrigation_failed: TriangleAlert,
  sensor_silent: WifiOff,
};

/** The icon of one alert: its type's, except a low battery (a `sensor_silent` with the battery text). */
export function alertIcon(alert: Pick<WeatherAlert, "type" | "titleKey">): LucideIcon {
  return alert.titleKey === "alerts.sensorBatteryTitle" ? BatteryLow : ALERT_ICON[alert.type];
}

export const SEVERITY_TONE: Record<WeatherAlert["severity"], Tone> = { danger: "danger", warning: "warning", info: "info" };

/**
 * The weather alerts of a forecast (today onwards) for all beds and crops of
 * all gardens, with the user's alert settings: the one source for the weather
 * page and the weather card on "Heute".
 */
export function useWeatherAlerts(forecast: WeatherForecastItem[] | undefined, measuredRainMm24h?: number): { alerts: WeatherAlert[]; groups: AlertGroup[] } {
  const { alertConfig, gardens } = useStore(useShallow((s) => ({ alertConfig: s.alerts, gardens: s.gardens })));
  const plantMap = usePlantMap();
  const today = toISODate(useToday());
  const beds = useMemo(() => gardens.flatMap((g) => g.beds), [gardens]);
  const plantedPlants = useMemo(() => {
    const ids = new Set<string>();
    for (const b of beds) for (const c of b.cells) ids.add(c.plantId);
    return Array.from(ids).map((id) => plantMap.get(id)).filter((p): p is Plant => !!p);
  }, [beds, plantMap]);
  return useMemo(() => {
    const alerts = forecast ? getAllAlerts(forecast.filter((d) => d.date >= today), beds, plantedPlants, alertConfig, { rainMm24h: measuredRainMm24h }) : [];
    return { alerts, groups: groupAlerts(alerts) };
  }, [forecast, today, beds, plantedPlants, alertConfig, measuredRainMm24h]);
}

/**
 * Title and text of an alert with its dates, temperatures and percentages
 * formatted ("Mittwoch, 7. Okt.", "−1 °C", "23 %", "42 l", "25 Min."). `measured` is the extra
 * line of a forecast alert that a measured greenhouse frost was merged into
 * ("Gemessen: 0,8 °C um 05:00", docs/design/iot.md §10.3); `irrigation` the
 * line of a dry bed that its valve is watering (§8).
 */
export function useAlertText(): (alert: WeatherAlert) => { title: string; description: string; measured?: string; irrigation?: string } {
  const { t } = useTranslation();
  const f = useFormat();
  const today = useToday();
  return useCallback((alert: WeatherAlert) => {
    // A time of the last day or so: "05:00" today, "gestern, 23:00", else "3. Okt., 23:00".
    const when = (iso: string) => {
      const d = toDate(iso);
      if (!d) return iso;
      const day = toISODate(d);
      if (day === toISODate(today)) return f.formatTime(d);
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      return `${day === toISODate(yesterday) ? f.formatDate(d, "relativeInline", today) : f.formatDate(d, "short", today)}, ${f.formatTime(d)}`;
    };
    const fmt = (p?: Record<string, string | number>): Record<string, string | number> => {
      if (!p) return {};
      const out: Record<string, string | number> = { ...p };
      if (typeof p.date === "string") {
        const d = toDate(p.date);
        out.date = d ? new Intl.DateTimeFormat(f.locale, { weekday: "long", day: "numeric", month: "short" }).format(d) : p.date;
      }
      for (const k of ["temp", "max", "min", "outside", "measured", "threshold"] as const) if (typeof p[k] === "number") out[k] = f.formatTemperature(p[k] as number);
      // The greenhouse buffer is a difference: 2 °C warmer is 4 °F warmer, not 36 °F.
      if (typeof p.buffer === "number") out.buffer = f.formatTemperatureDelta(p.buffer);
      for (const k of ["moisture", "dryBelow", "clearAt", "battery"] as const) if (typeof p[k] === "number") out[k] = f.formatPercent((p[k] as number) / 100);
      for (const k of ["measuredAt", "lastSeen", "started", "ended"] as const) if (typeof p[k] === "string") out[k] = when(p[k] as string);
      // Measured rain (PR 6): "7,5 mm".
      if (typeof p.rain === "number") out.rain = f.formatRain(p.rain);
      // Irrigation runs (§8): their water and how long the valve was open.
      if (typeof p.liters === "number") out.liters = f.formatVolume(p.liters);
      if (typeof p.durationS === "number") out.duration = f.formatDuration(p.durationS);
      if (typeof p.limitS === "number") out.limit = f.formatDuration(p.limitS);
      // An unnamed greenhouse or water source on the map is called by its kind.
      if (typeof p.siteKind === "string") {
        const kind = t(`site.kind.${p.siteKind}`);
        if (p.name === "") out.name = kind;
        if (p.place === "") out.place = kind;
      }
      return out;
    };
    const d = alert.descriptionParams;
    const measured = alert.type !== "greenhouse_frost_measured" && typeof d?.measured === "number" && typeof d.measuredAt === "string"
      ? t("alerts.measuredLine", { temp: f.formatTemperature(d.measured), time: when(d.measuredAt) })
      : undefined;
    // A dry bed that is being watered by its valve (§8): "Bewässerung läuft seit 06:10." / "Heute bewässert, 06:10–06:35, 42 l."
    const ir = alert.irrigation;
    const liters = ir?.liters !== undefined ? { liters: f.formatVolume(ir.liters) } : {};
    const irrigation = !ir ? undefined
      : ir.state === "running" ? t("alerts.irrigationRunningLine", { time: when(ir.started) })
        // A run of yesterday evening that still holds the task: "Zuletzt bewässert gestern, 23:55", never "Heute".
        : ir.state === "earlier" ? t(ir.liters !== undefined ? "alerts.irrigationLastLine" : "alerts.irrigationLastLineNoLiters", { time: when(ir.ended ?? ir.started), ...liters })
          : t(ir.liters !== undefined ? "alerts.irrigationDoneLine" : "alerts.irrigationDoneLineNoLiters", {
            started: f.formatTime(ir.started), ended: f.formatTime(ir.ended ?? ir.started), ...liters,
          });
    return { title: t(alert.titleKey, fmt(alert.titleParams)), description: t(alert.descriptionKey, fmt(alert.descriptionParams)), measured, irrigation };
  }, [t, f, today]);
}

/**
 * "Not today" (docs/design/iot.md §10.4), the same for weather and sensor
 * alerts: a card is hidden while **every** id it stands for (its members and
 * what was merged into them, `alertMemberIds`) was dismissed today, so a new
 * member shows it again. Dismissals are device-local (`alertsDismissed`).
 * `dismiss` confirms with a toast that can undo.
 */
type Members = readonly Pick<WeatherAlert, "id" | "mergedIds">[];

export function useAlertDismissal(): { hidden: (alerts: Members) => boolean; dismiss: (alerts: Members) => void } {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { dismissed, dismissAlerts } = useStore(useShallow((s) => ({ dismissed: s.alertsDismissed, dismissAlerts: s.dismissAlerts })));
  const today = toISODate(useToday());
  const hidden = useCallback((alerts: Members) => isCardDismissed(dismissed, today, alerts), [dismissed, today]);
  const dismiss = useCallback((alerts: Members) => {
    const ids = alertMemberIds(alerts);
    dismissAlerts(ids, today);
    toast(t("alerts.dismissed"), "success", { action: { label: t("common.undo"), onClick: () => dismissAlerts(ids, null) } });
  }, [dismissAlerts, today, toast, t]);
  return { hidden, dismiss };
}
