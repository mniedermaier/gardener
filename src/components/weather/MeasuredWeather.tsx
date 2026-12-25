import { memo, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { ChartLine, CloudRain, Gauge, Thermometer, Wind, type LucideIcon } from "lucide-react";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { useSensors } from "@/hooks/useSensors";
import { useSensorSeries } from "@/lib/sensors";
import { getMeasuredWeather, measuredSeriesIds, MEASURED_SERIES_DAYS, type MeasuredLevel, type MeasuredWeather } from "@/lib/measuredWeather";
import type { SeriesDto } from "@/types/sensor";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { SensorDetail, type SensorDetailTarget } from "@/components/sensors/SensorDetail";

const NO_IDS: readonly string[] = [];

/**
 * The whole-garden weather sensors of the configured backend (lib/measuredWeather):
 * with `series`, one request for their 7-day hourly series (24 h extremes, rain
 * over the week); without, the latest values only (Heute's weather card).
 * Without a backend URL nothing is asked and the list is empty.
 */
export function useMeasuredWeather(opts: { series: boolean }): { backendUrl: string | null; measured: MeasuredWeather[]; fetchedAt: number } {
  const { backendUrl, gardens } = useStore(useShallow((s) => ({ backendUrl: s.backendUrl, gardens: s.gardens })));
  const entry = useSensors(backendUrl);
  const sensors = entry.available ? entry.data?.sensors : undefined;
  const ids = useMemo(() => (opts.series && sensors ? measuredSeriesIds(sensors, gardens) : NO_IDS), [opts.series, sensors, gardens]);
  const seriesEntry = useSensorSeries(entry.available ? backendUrl : null, ids, MEASURED_SERIES_DAYS);
  const measured = useMemo(() => {
    if (!sensors) return [];
    const map = new Map<string, SeriesDto>((seriesEntry.series ?? []).map((s) => [s.id, s]));
    return getMeasuredWeather(sensors, gardens, map, entry.fetchedAt);
  }, [sensors, gardens, seriesEntry.series, entry.fetchedAt]);
  return { backendUrl, measured, fetchedAt: entry.fetchedAt };
}

interface Row {
  key: string;
  icon: LucideIcon;
  label: string;
  value: string;
  meta: ReactNode[];
  stale?: boolean;
  silent?: boolean;
  target: SensorDetailTarget;
}

/**
 * "Measured in the garden" on the weather page (docs/design/iot.md §9.3, PR 6):
 * air temperature and humidity now with their 24 h low and high, rain today
 * and over 7 days with the forecast's chance of rain for today beside it.
 * Each row opens the sensor's history. Measured values and the forecast are
 * labelled as such; the card is left out without whole-garden sensors.
 */
export const MeasuredWeatherCard = memo(function MeasuredWeatherCard({ rainChanceToday, className = "" }: { rainChanceToday?: number; className?: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const { backendUrl, measured, fetchedAt } = useMeasuredWeather({ series: true });
  const [detail, setDetail] = useState<SensorDetailTarget | null>(null);
  if (!backendUrl || measured.length === 0) return null;
  const now = new Date(fetchedAt);
  const age = (l: MeasuredLevel) => (l.now ? (l.now.retained ? t("sensors.lastReported") : f.formatAgo(l.now.at, now)) : null);
  const several = measured.length > 1;

  const rowsOf = (m: MeasuredWeather): Row[] => {
    const rows: Row[] = [];
    const levelRow = (key: string, icon: LucideIcon, label: string, l: MeasuredLevel, fmt: (v: number) => string) => rows.push({
      key,
      icon,
      label,
      value: l.now ? fmt(l.now.value) : t("sensors.noValue"),
      meta: [
        l.min24 !== undefined && l.max24 !== undefined ? t("weather.measured.range24h", { min: fmt(l.min24), max: fmt(l.max24) }) : null,
        age(l),
      ].filter(Boolean),
      stale: l.stale,
      silent: l.silent,
      target: { sensorIds: l.sensorIds, place: several ? m.garden : undefined },
    });
    if (m.temperature) levelRow("temperature", Thermometer, t("weather.measured.temperature"), m.temperature, f.formatTemperature);
    if (m.humidity) levelRow("humidity", Wind, t("weather.measured.humidity"), m.humidity, (v) => f.formatPercent(v / 100));
    if (m.rain) {
      rows.push({
        key: "rain",
        icon: CloudRain,
        label: t("weather.measured.rainToday"),
        value: f.formatRain(m.rain.today),
        meta: [
          t("weather.measured.rainWeek", { amount: f.formatRain(m.rain.week) }),
          rainChanceToday !== undefined ? t("weather.measured.forecastToday", { percent: f.formatPercent(rainChanceToday / 100) }) : null,
        ].filter(Boolean),
        stale: m.rain.stale,
        silent: m.rain.silent,
        target: { sensorIds: m.rain.sensorIds, place: several ? m.garden : undefined },
      });
    }
    return rows;
  };

  return (
    // min-w-0: a grid item on the weather page must not widen its column on a phone.
    <Card className={`min-w-0 ${className}`}>
      <CardHeader title={t("weather.measured.title")} description={t("weather.measured.desc")} />
      <div className="space-y-3">
        {measured.map((m) => (
          <div key={m.gardenId}>
            {several && <h3 className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">{m.garden}</h3>}
            <ul className="divide-y divide-gray-100 dark:divide-white/5" aria-label={several ? m.garden : t("weather.measured.title")}>
              {rowsOf(m).map((r) => {
                const Icon = r.icon;
                return (
                  <li key={r.key} className="flex items-center gap-3 py-2">
                    <span className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${r.stale ? "bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400" : "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300"}`}>
                      <Icon size={16} aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-gray-500 dark:text-gray-400">{r.label}</p>
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className={`text-base font-semibold tabular-nums ${r.stale ? "text-gray-500 dark:text-gray-400" : "text-gray-900 dark:text-gray-100"}`}>{r.value}</span>
                        {(r.stale || r.silent) && <Badge tone="neutral">{r.silent ? t("sensors.silent") : t("sensors.bed.stale")}</Badge>}
                      </p>
                      {r.meta.length > 0 && (
                        <p className="text-xs text-gray-500 tabular-nums dark:text-gray-400">
                          {r.meta.map((part, i) => <span key={i}>{i > 0 && " · "}{part}</span>)}
                        </p>
                      )}
                    </div>
                    <Button size="sm" variant="ghost" className="-mr-2 shrink-0" aria-label={t("sensors.chart.openNamed", { kind: r.label })} onClick={() => setDetail(r.target)}>
                      <ChartLine size={16} aria-hidden="true" />
                      <span className="hidden sm:inline">{t("sensors.chart.open")}</span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      <SensorDetail backendUrl={backendUrl} target={detail} onClose={() => setDetail(null)} />
    </Card>
  );
});

/**
 * Heute's weather card: "Im Garten gemessen: 12,4 °C · 64 % · vor 4 Min." under
 * the forecast's current weather, for the active garden's whole-garden air
 * temperature and humidity (rain today is in the sensor card, not repeated).
 * Nothing without fresh values.
 */
export function MeasuredNowLine({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const activeGardenId = useStore(useShallow((s) => s.activeGardenId));
  const { measured, fetchedAt } = useMeasuredWeather({ series: false });
  // The active garden's sensors only: another garden's air is not "in the garden" shown here.
  const m = measured.find((x) => x.gardenId === activeGardenId);
  const temp = m?.temperature?.now && !m.temperature.stale ? m.temperature.now : undefined;
  const hum = m?.humidity?.now && !m.humidity.stale ? m.humidity.now : undefined;
  if (!temp && !hum) return null;
  const at = [temp?.at, hum?.at].filter((x): x is string => !!x).sort().at(-1)!;
  const values = [
    temp ? `${t("weather.measured.temperatureShort")} ${f.formatTemperature(temp.value)}` : null,
    hum ? `${t("weather.measured.humidityShort")} ${f.formatPercent(hum.value / 100)}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <p className={`flex items-start gap-1.5 text-xs text-gray-600 dark:text-gray-400 ${className}`} data-measured-now>
      <Gauge size={14} aria-hidden="true" className="mt-px shrink-0 text-sky-700 dark:text-sky-300" />
      <span>
        <span className="font-medium text-gray-700 dark:text-gray-300">{t("weather.measured.inGarden")}</span>{" "}
        <span className="tabular-nums">{values}</span>
        {" · "}
        <time dateTime={at}>{f.formatAgo(at, new Date(fetchedAt))}</time>
      </span>
    </p>
  );
}
