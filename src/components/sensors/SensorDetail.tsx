import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CircleHelp, RefreshCw } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Select } from "@/components/ui/Select";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Skeleton } from "@/components/ui/Skeleton";
import { LABEL_CLASS } from "@/components/ui/Field";
import { LineChart } from "@/components/ui/charts";
import { useFormat } from "@/hooks/useFormat";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { usePlantMap } from "@/hooks/usePlants";
import { bedMoistureThreshold, useSensorEntry, useSensorChart, isStale } from "@/lib/sensors";
import {
  CHART_RANGES, chartWindow, gardenTimeZone, pointTimeLabel, shapeSeries, stalenessLimitS, summarizeSeries, timeTicks, type ChartGap, type ChartPoint, type ChartRange,
} from "@/lib/sensorSeries";
import type { Resolution, SensorDto } from "@/types/sensor";
import { KIND_ICON, useValueText } from "./sensorDisplay";

export interface SensorDetailTarget {
  /** The sensors of one chip or badge (several moisture sensors of a bed: a picker); the first is shown first. */
  sensorIds: string[];
  /** Where they measure ("Hochbeet 2"), for the title. */
  place?: string;
  /** A moisture sensor's dry threshold on its bed (§10.2): a dashed line. Derived from the bed when left out. */
  threshold?: number;
}

interface Props {
  backendUrl: string;
  target: SensorDetailTarget | null;
  onClose: () => void;
}

/** A kind as a person reads it: "Temperatur (Luft)". */
export function sensorKindLabel(s: Pick<SensorDto, "kind" | "medium">, t: TFunction): string {
  const kind = s.kind ? t(`sensors.kind.${s.kind}`) : t("sensors.kind.unknown");
  return s.kind === "temperature" && s.medium ? `${kind} (${t(`sensors.medium.${s.medium}`)})` : kind;
}

/**
 * A sensor's history (docs/design/iot.md §9.3, PR 6): a dialog with the
 * current value, a range switch (24 h · 7 days · 30 days · 1 year, the server
 * picks the resolution) and the LineChart with gaps, the min–max band and the
 * dry threshold; "Show as table" lists every value. Times are the garden's
 * local time. Opened from the bed's sensor chips, the property map's badges
 * and the weather page's measured values; Android back closes it (<dialog>).
 */
export function SensorDetail({ backendUrl, target, onClose }: Props) {
  const { t } = useTranslation();
  const entry = useSensorEntry(backendUrl);
  const all = entry.data?.sensors;
  const sensors = useMemo(() => (target && all ? target.sensorIds.map((id) => all.find((s) => s.id === id)).filter((s): s is SensorDto => !!s) : []), [target, all]);
  const title = sensors[0] ? [sensorKindLabel(sensors[0], t), target?.place].filter(Boolean).join(" · ") : t("sensors.chart.title");
  return (
    <Modal open={target !== null && sensors.length > 0} onClose={onClose} title={title} size="lg">
      {target && sensors.length > 0 && <DetailBody key={target.sensorIds.join(",")} backendUrl={backendUrl} sensors={sensors} all={all!} target={target} fetchedAt={entry.fetchedAt} />}
    </Modal>
  );
}

function DetailBody({ backendUrl, sensors, all, target, fetchedAt }: { backendUrl: string; sensors: SensorDto[]; all: readonly SensorDto[]; target: SensorDetailTarget; fetchedAt: number }) {
  const { t } = useTranslation();
  const gardens = useStore(useShallow((s) => s.gardens));
  const plantMap = usePlantMap();
  const f = useFormat();
  const valueText = useValueText();
  const [id, setId] = useState(sensors[0].id);
  const [range, setRange] = useState<ChartRange>("7d");
  const sensor = sensors.find((s) => s.id === id) ?? sensors[0];
  const tz = useMemo(() => gardenTimeZone(), []);
  const chart = useSensorChart(backendUrl, sensor.id, range, tz, sensor.valueMode);
  const kind = sensorKindLabel(sensor, t);
  const Icon = sensor.kind ? KIND_ICON[sensor.kind] : CircleHelp;
  const stale = isStale(sensor, fetchedAt);
  // The bed's dry threshold (its crops, or the assignment's override; §10.2), as on the bed's chip.
  const threshold = useMemo(() => {
    if (sensor.kind !== "soil_moisture") return undefined;
    if (target.threshold !== undefined) return target.threshold;
    const a = sensor.assignment;
    const bed = a?.bedId ? gardens.find((g) => g.id === a.gardenId)?.beds.find((b) => b.id === a.bedId) : undefined;
    if (!bed) return undefined;
    const here = all.filter((s) => s.kind === "soil_moisture" && s.assignment?.gardenId === a!.gardenId && s.assignment.bedId === bed.id);
    return bedMoistureThreshold(bed, plantMap, here);
  }, [sensor, target.threshold, gardens, plantMap, all]);

  // The window the answer was asked for; before it arrives, the one it will be asked for (as of the list's fetch).
  const { fromMs, toMs } = chart.status !== "idle" ? chart : chartWindow(range, fetchedAt, tz);
  const startMs = sensor.assignment ? Date.parse(sensor.assignment.assignedAt) : undefined;
  const limitS = stalenessLimitS(sensor);
  const staleAfterMs = sensor.staleAfter ? Date.parse(sensor.staleAfter) : undefined;
  const shaped = useMemo(
    () => shapeSeries(chart.series ?? undefined, { fromMs, toMs, nowMs: toMs, tz, limitS, staleAfterMs, startMs }),
    [chart.series, fromMs, toMs, tz, limitS, staleAfterMs, startMs],
  );
  const ticks = useMemo(() => timeTicks(range, { fromMs, toMs }, tz, f.locale), [range, fromMs, toMs, tz, f.locale]);
  const resolution: Resolution = shaped.resolution;

  // Valves: open/closed per value; a bucket's mean is the share of the time the valve was open.
  const formatValue = useMemo(() => (sensor.kind === "valve" && resolution !== "raw" ? (v: number) => f.formatPercent(v) : (v: number) => valueText(sensor.kind, v)), [sensor.kind, resolution, f, valueText]);
  // Stable props for the memoised chart: a poll re-renders this body (the ages), not the chart.
  const clamp = useMemo((): [number, number] | undefined => (sensor.kind === "valve" ? [0, 1] : sensor.kind === "soil_moisture" || sensor.kind === "humidity" || sensor.kind === "battery" ? [0, 100] : undefined), [sensor.kind]);
  // A valve's raw values are open or closed: two ticks, no "zu" at 0.25.
  const yTicks = useMemo(() => (sensor.kind === "valve" && resolution === "raw" ? [0, 1] : undefined), [sensor.kind, resolution]);
  const domain = useMemo((): [number, number] => [fromMs, toMs], [fromMs, toMs]);
  const formatTime = useMemo(() => (p: ChartPoint) => pointTimeLabel(p, resolution, tz, f.locale), [resolution, tz, f.locale]);
  const formatGap = useMemo(() => (g: ChartGap) => {
    const res: Resolution = resolution === "day" ? "day" : "raw";
    return `${pointTimeLabel({ t: g.from, end: g.from }, res, tz, f.locale)} – ${pointTimeLabel({ t: g.to, end: g.to }, res, tz, f.locale)}`;
  }, [resolution, tz, f.locale]);

  const summary = summarizeSeries(shaped);
  // "Latest" is the sensor's current value for a fresh level (an hourly mean lags behind it), worded as a
  // reading (a valve: open or closed, not a share of the time); otherwise the last bucket.
  const current = sensor.valueMode === "gauge" && sensor.latest && !stale ? sensor.latest.value : undefined;
  const latestText = current !== undefined ? valueText(sensor.kind, current) : summary ? formatValue(summary.last.v) : "";
  const thresholdLine = useMemo(
    () => (threshold !== undefined ? { value: threshold, label: t("sensors.bed.threshold", { value: f.formatPercent(threshold / 100) }) } : undefined),
    [threshold, t, f],
  );
  const rangeText = t(`sensors.chart.rangeText.${range}`);
  const caption = !summary
    ? t("sensors.chart.summaryEmpty", { kind, range: rangeText })
    : [
      summary.total !== undefined
        ? t("sensors.chart.summaryTotal", { kind, range: rangeText, total: formatValue(summary.total) })
        : t("sensors.chart.summary", { kind, range: rangeText, min: formatValue(summary.min.v), max: formatValue(summary.max.v), last: latestText }),
      summary.gapCount > 0 ? t("sensors.chart.gaps", { count: summary.gapCount }) : null,
      thresholdLine ? `${thresholdLine.label}.` : null,
    ].filter(Boolean).join(" ");

  const age = sensor.latest ? (sensor.latest.retained ? t("sensors.lastReported") : f.formatAgo(sensor.latest.at, new Date(fetchedAt))) : null;

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${stale ? "bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400" : "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300"}`}>
          <Icon size={18} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-xs text-gray-600 dark:text-gray-400">{sensor.name}</p>
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className={`text-2xl font-semibold tabular-nums ${stale ? "text-gray-500 dark:text-gray-400" : "text-gray-900 dark:text-gray-100"}`}>
              {sensor.latest ? valueText(sensor.kind, sensor.latest.value) : t("sensors.noValue")}
            </span>
            {sensor.latest && (sensor.latest.retained
              ? <span className="text-xs text-gray-500 dark:text-gray-400">{age}</span>
              : <time dateTime={sensor.latest.at} className="text-xs text-gray-500 dark:text-gray-400">{age}</time>)}
            {stale && <Badge tone="neutral">{sensor.silent ? t("sensors.silent") : t("sensors.bed.stale")}</Badge>}
          </p>
        </div>
      </div>

      {sensors.length > 1 && (
        <Select
          label={t("sensors.chart.sensor")}
          value={sensor.id}
          onChange={(e) => setId(e.target.value)}
          options={sensors.map((s) => ({ value: s.id, label: s.latest ? `${s.name} · ${valueText(s.kind, s.latest.value)}` : s.name }))}
        />
      )}

      <div>
        <p className={LABEL_CLASS} aria-hidden="true">{t("sensors.chart.range.label")}</p>
        <SegmentedControl
          label={t("sensors.chart.range.label")}
          value={range}
          onChange={setRange}
          options={CHART_RANGES.map((r) => ({ value: r, label: t(`sensors.chart.range.${r}`) }))}
          fullWidth="mobile"
        />
      </div>

      <div aria-busy={chart.status === "idle"} className="min-h-[200px]">
        {chart.status === "idle" ? (
          <Skeleton className="h-[200px] w-full rounded-lg" />
        ) : chart.status === "error" && !chart.series ? (
          <div className="flex h-[200px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-gray-200 text-sm text-gray-600 dark:border-white/10 dark:text-gray-300">
            <p>{t("sensors.chart.error")}</p>
            <Button variant="secondary" size="sm" onClick={chart.retry}><RefreshCw size={16} aria-hidden="true" />{t("sensors.chart.retry")}</Button>
          </div>
        ) : (
          <>
            <LineChart
              series={shaped}
              domain={domain}
              ticks={ticks}
              formatValue={formatValue}
              formatTime={formatTime}
              formatGap={formatGap}
              caption={caption}
              threshold={thresholdLine}
              clamp={clamp}
              yTicks={yTicks}
              color={sensor.kind === "rain" || sensor.kind === "rain_rate" ? "rain" : "sky"}
            />
            {/* The chart's accessible name says the same: hidden from screen readers here, not said twice. */}
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              <span aria-hidden="true">{caption}</span>
              {chart.status === "error" && <> {t("sensors.chart.asOf", { time: f.formatTime(chart.answeredAt) })}</>}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
