import { memo, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ArrowRight, CloudRain, Droplets, Thermometer, WifiOff, type LucideIcon } from "lucide-react";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { TONE_TEXT } from "@/components/ui/tone";
import { useFormat } from "@/hooks/useFormat";
import { useGardenAlerts } from "@/hooks/useGardenAlerts";
import type { GlanceState } from "@/hooks/useWeatherGlance";
import { groupAlerts, type AlertGroup } from "@/lib/weatherAlerts";
import { FROST_WINDOW_HOURS, type GardenSensorFacts, type MoistureGap } from "@/lib/sensorAlerts";
import { SEVERITY_TONE, alertIcon, useAlertDismissal, useAlertText } from "@/components/weather/alerts";
import { NotTodayButton, useFocusAfterDismiss } from "@/components/weather/NotTodayButton";
import { SensorTaskButton } from "@/components/sensors/SensorTaskButton";

const ALERT_SURFACE: Record<AlertGroup["severity"], string> = { danger: "bg-danger/10", warning: "bg-warning/10", info: "bg-info/10" };

/**
 * "Sensoren" on Heute (docs/design/iot.md §10.7): the forecast-independent
 * home of the sensor alerts (dry beds with their irrigation, irrigation runs
 * done or failed, silent sensors, low batteries, a measured greenhouse frost
 * that is not folded into the forecast card), then
 * "no data for N h" lines for beds whose moisture cannot be judged, then the
 * key values per garden. Rendered only when a sensor in use has a place
 * here; without a backend it sends nothing and renders nothing.
 *
 * Alerts are plain content, not a live region: the list is polled every
 * minute, and announcing each poll would drown a screen reader.
 */
export const SensorCard = memo(function SensorCard({ glance }: { glance: GlanceState }) {
  const { t } = useTranslation();
  // Merged into the forecast card only while that card renders (weather ready).
  const { sensor, sensorState } = useGardenAlerts(glance.status === "ready" ? glance.data.days : undefined);
  const { hidden } = useAlertDismissal();
  const alertText = useAlertText();
  const [cardRef, focusCard] = useFocusAfterDismiss<HTMLElement>();
  const groups = useMemo(() => groupAlerts(sensor).filter((g) => !hidden(g.alerts)), [sensor, hidden]);
  const headingId = useId();
  if (!sensorState.shown) return null;

  return (
    // The section takes the focus after "Nicht heute" (the button leaves with its alert).
    <section ref={cardRef} tabIndex={-1} aria-labelledby={headingId} className="rounded-xl">
      <Card padding="sm">
        <CardHeader title={t("sensors.card.title")} titleId={headingId} className="mb-3" />
        {groups.length > 0 && (
          <ul className="space-y-2" aria-label={t("sensors.card.alerts")}>
            {groups.map((g) => {
              const a = g.alerts[0];
              const { title, description, irrigation } = alertText(a);
              const tone = SEVERITY_TONE[g.severity];
              const Icon = alertIcon(a);
              return (
                <li key={g.id} className={`rounded-lg px-3 py-2.5 text-sm text-gray-800 dark:text-gray-200 ${ALERT_SURFACE[g.severity]}`}>
                  <p className="flex items-start gap-2">
                    <Icon size={16} aria-hidden="true" className={`mt-0.5 shrink-0 ${TONE_TEXT[tone]}`} />
                    <span className="min-w-0">
                      <span className="font-medium">{title}</span>{" "}
                      <Badge tone={tone} size="sm" className="align-text-bottom">{t(`alerts.severity.${g.severity}`)}</Badge>
                      <span className="mt-0.5 block text-gray-600 dark:text-gray-300">{description}</span>
                      {irrigation && (
                        <span className="mt-1 flex items-start gap-1.5 text-gray-600 dark:text-gray-300">
                          <Droplets size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-sky-700 dark:text-sky-300" />
                          {irrigation}
                        </span>
                      )}
                    </span>
                  </p>
                  <div className="mt-1 -mb-1 ml-6 flex flex-wrap gap-x-2 gap-y-1">
                    <SensorTaskButton alert={a} className="bg-white dark:bg-gray-900" />
                    <NotTodayButton alerts={g.alerts} title={title} onDismissed={focusCard} />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {sensorState.gaps.length > 0 && <GapLines gaps={sensorState.gaps} spaced={groups.length > 0} />}
        <Facts facts={sensorState.facts} fetchedAt={sensorState.fetchedAt} spaced={groups.length > 0 || sensorState.gaps.length > 0} />
      </Card>
    </section>
  );
});

/** "Hochbeet 2: keine Daten seit 26 Std." — info, not an alert, not dismissable (§10.7). */
function GapLines({ gaps, spaced }: { gaps: MoistureGap[]; spaced: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className={`space-y-1 ${spaced ? "mt-3" : ""}`}>
      {gaps.map((g) => (
        <li key={g.bedId}>
          <Link
            to={`/planner?bed=${encodeURIComponent(g.bedId)}`}
            className="flex min-h-11 items-center gap-2 rounded-md text-sm text-gray-600 hover:text-gray-900 pointer-fine:sm:min-h-8 dark:text-gray-400 dark:hover:text-gray-100"
          >
            <WifiOff size={16} aria-hidden="true" className="shrink-0 text-gray-500 dark:text-gray-400" />
            <span className="min-w-0">{g.hours !== undefined ? t("sensors.card.noData", { bed: g.bed, count: g.hours }) : t("sensors.card.noDataYet", { bed: g.bed })}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

interface FactRow {
  key: string;
  icon: LucideIcon;
  label: string;
  value: string;
  meta?: string;
  to: string;
}

/** Driest bed, greenhouse now and its 12 h low, rain today: per garden, each a link to the bed or the weather page. */
function Facts({ facts, fetchedAt, spaced }: { facts: GardenSensorFacts[]; fetchedAt: number; spaced: boolean }) {
  const { t } = useTranslation();
  const f = useFormat();
  const now = new Date(fetchedAt);
  const sections = facts.map((g) => {
    const rows: FactRow[] = [];
    if (g.driest) {
      rows.push({
        key: "driest",
        icon: Droplets,
        label: t("sensors.card.driest"),
        value: `${g.driest.bed} · ${f.formatPercent(g.driest.value / 100)}`,
        meta: f.formatAgo(g.driest.at, now),
        to: `/planner?bed=${encodeURIComponent(g.driest.bedId)}`,
      });
    }
    for (const gh of g.greenhouses) {
      if (!gh.now && gh.min12h === undefined) continue;
      rows.push({
        key: `gh-${gh.key}`,
        icon: Thermometer,
        label: gh.name || t("site.kind.greenhouse"),
        value: gh.now ? f.formatTemperature(gh.now.value) : t("sensors.noValue"),
        meta: [gh.now ? f.formatAgo(gh.now.at, now) : null, gh.min12h !== undefined ? t("sensors.card.lowInHours", { temp: f.formatTemperature(gh.min12h), hours: FROST_WINDOW_HOURS }) : null].filter(Boolean).join(" · "),
        to: gh.bedId ? `/planner?bed=${encodeURIComponent(gh.bedId)}` : "/weather",
      });
    }
    if (g.rainToday !== undefined) {
      rows.push({ key: "rain", icon: CloudRain, label: t("sensors.card.rainToday"), value: f.formatRain(g.rainToday), to: "/weather" });
    }
    return { g, rows };
  }).filter((s) => s.rows.length > 0);
  if (!sections.length) return null;
  const several = sections.length > 1;

  return (
    <div className={`space-y-3 ${spaced ? "mt-3 border-t border-gray-100 pt-3 dark:border-white/5" : ""}`}>
      {sections.map(({ g, rows }) => (
        <div key={g.gardenId}>
          {several && <h3 className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">{g.garden}</h3>}
          <ul className="divide-y divide-gray-100 dark:divide-white/5" aria-label={several ? g.garden : t("sensors.card.values")}>
            {rows.map((r) => {
              const Icon = r.icon;
              return (
                <li key={r.key}>
                  <Link to={r.to} className="group flex min-h-11 items-center gap-3 py-1.5 text-sm">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
                      <Icon size={16} aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs text-gray-500 dark:text-gray-400">{r.label}</span>
                      <span className="block font-medium text-gray-900 tabular-nums group-hover:underline dark:text-gray-100">{r.value}</span>
                    </span>
                    {r.meta && <span className="shrink-0 text-right text-xs text-gray-500 tabular-nums dark:text-gray-400">{r.meta}</span>}
                    <ArrowRight size={14} aria-hidden="true" className="shrink-0 text-gray-400" />
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
