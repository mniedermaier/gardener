import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useShallow } from "zustand/react/shallow";
import { BatteryLow, ChartLine, CircleHelp, Plus } from "lucide-react";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { useSensors } from "@/hooks/useSensors";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Meter, Sparkline } from "@/components/ui/charts";
import { KIND_ICON, useValueText } from "@/components/sensors/sensorDisplay";
import { BedAssignDialog } from "@/components/settings/SensorAssignDialog";
import { SensorDetail, type SensorDetailTarget } from "@/components/sensors/SensorDetail";
import {
  bedMoistureThreshold, groupBedSensors, hourlySlots, isFailedRun, isStale, minSlots, runSeconds, sensorsForBed, useIrrigationRuns, useSensorSeries, type BedSensorGroup,
} from "@/lib/sensors";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { IrrigationRunDto, SensorDto } from "@/types/sensor";

/** The sparkline covers this many days (§9.3). */
const TREND_DAYS = 7;
const TREND_HOURS = TREND_DAYS * 24;
/** A battery at or below this needs changing soon (§10.2). */
const LOW_BATTERY_PCT = 10;

interface Props {
  gardenId: string;
  bed: Bed;
  plantMap: Map<string, Plant>;
  /**
   * Overview card: one line of values, no trend, no actions (the card itself
   * opens the bed). Rendered only when the bed has sensors.
   */
  compact?: boolean;
}

/**
 * The bed's sensors (docs/design/iot.md §9.3): one chip per kind, moisture
 * as a meter against the dry threshold, every value with its age and greyed
 * once past `staleAfter`, a 7-day sparkline with gaps, a valve's latest
 * irrigation run (§8), and "Assign sensor".
 * Rendered only with a backend whose sensor list is available; without a
 * backend URL it sends no request and renders nothing.
 */
export const BedSensorStrip = memo(function BedSensorStrip({ gardenId, bed, plantMap, compact }: Props) {
  const backendUrl = useStore(useShallow((s) => s.backendUrl));
  const entry = useSensors(backendUrl);
  if (!backendUrl || !entry.available || !entry.data) return null;
  const Body = compact ? CompactStrip : FullStrip;
  return <Body backendUrl={backendUrl} sensors={entry.data.sensors} fetchedAt={entry.fetchedAt} gardenId={gardenId} bed={bed} plantMap={plantMap} />;
});

interface BodyProps {
  backendUrl: string;
  sensors: SensorDto[];
  /** When the list was fetched: ages are shown as of then, so rendering stays pure. */
  fetchedAt: number;
  gardenId: string;
  bed: Bed;
  plantMap: Map<string, Plant>;
}

/** The state of one group as of `nowMs` (moisture: the driest fresh sensor decides, §9.3). Primitives only, for the chip's memo. */
function groupFacts(g: BedSensorGroup, bed: Bed, plantMap: Map<string, Plant>, nowMs: number) {
  const stale = isStale(g.lead, nowMs);
  const threshold = g.kind === "soil_moisture" ? bedMoistureThreshold(bed, plantMap, g.sensors) : undefined;
  const value = g.lead.latest?.value;
  const dry = !stale && threshold !== undefined && value !== undefined && value < threshold;
  const lowBattery = g.sensors.map((s) => s.battery?.value).filter((v): v is number => v !== undefined && v <= LOW_BATTERY_PCT);
  return { stale, threshold, dry, lowBattery: lowBattery.length ? Math.min(...lowBattery) : undefined };
}

function kindLabel(g: BedSensorGroup, t: TFunction) {
  const kind = g.kind ? t(`sensors.kind.${g.kind}`) : t("sensors.kind.unknown");
  return g.kind === "temperature" && g.medium ? `${kind} (${t(`sensors.medium.${g.medium}`)})` : kind;
}

/**
 * The bed's groups, keeping their identity while their content is the same:
 * every poll brings new sensor objects, and without this each chip (and its
 * trend) would be rebuilt every minute for unchanged readings.
 */
function useStableGroups(sensors: readonly SensorDto[], gardenId: string, bedId: string, nowMs: number): BedSensorGroup[] {
  const signature = useMemo(() => JSON.stringify(groupBedSensors(sensorsForBed(sensors, gardenId, bedId), nowMs)), [sensors, gardenId, bedId, nowMs]);
  return useMemo(() => JSON.parse(signature) as BedSensorGroup[], [signature]);
}

/**
 * A valve's latest irrigation run as the chip shows it (§8): "Bewässerung läuft seit
 * 06:10 · 12 l" or "Letzte Bewässerung heute, 06:10 · 25 Min. · 42 l", and the
 * problem of a failed run. Primitives only.
 */
function useRunLine() {
  const { t } = useTranslation();
  const f = useFormat();
  return (runs: readonly IrrigationRunDto[] | null, valveId: string, nowMs: number): { label: string; text: string; problem?: string } | undefined => {
    const run = runs?.find((r) => r.sensorId === valveId);
    if (!run) return undefined;
    const liters = run.liters !== undefined ? f.formatVolume(run.liters) : null;
    const now = new Date(nowMs);
    const text = run.ended
      ? [`${f.formatDate(run.started, "relativeInline", now)}, ${f.formatTime(run.started)}`, run.endUnknown ? null : f.formatDuration(runSeconds(run, nowMs)), liters].filter(Boolean).join(" · ")
      : [t("sensors.run.since", { time: f.formatTime(run.started) }), liters].filter(Boolean).join(" · ");
    const label = run.ended ? t("sensors.run.last") : t("sensors.run.running");
    return isFailedRun(run) ? { label, text, problem: t(`sensors.run.outcome.${run.outcome}`) } : { label, text };
  };
}

function FullStrip({ backendUrl, sensors, fetchedAt, gardenId, bed, plantMap }: BodyProps) {
  const { t } = useTranslation();
  const { formatAgo } = useFormat();
  const runs = useIrrigationRuns(backendUrl, sensors).runs;
  const runLine = useRunLine();
  const [assignOpen, setAssignOpen] = useState(false);
  const [detail, setDetail] = useState<SensorDetailTarget | null>(null);
  const groups = useStableGroups(sensors, gardenId, bed.id, fetchedAt);
  // One request for every gauge of the bed (§9.4); counters and valves have no trend line here.
  const trendIds = useMemo(() => groups.flatMap((g) => g.sensors).filter((s) => s.valueMode === "gauge" && s.kind !== "valve").map((s) => s.id), [groups]);
  const series = useSensorSeries(backendUrl, trendIds, TREND_DAYS);
  const headingId = `bed-sensors-${bed.id}`;

  return (
    <section aria-labelledby={headingId} className="border-t border-gray-100 px-3 py-4 sm:px-4 dark:border-white/5">
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("sensors.bed.title")}</h3>
        <Button size="sm" variant="ghost" onClick={() => setAssignOpen(true)} className="-mr-2">
          <Plus size={16} aria-hidden="true" />
          {t("sensors.bed.assign")}
        </Button>
      </div>
      {groups.length === 0 ? (
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("sensors.bed.empty")}</p>
      ) : (
        <ul className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-2">
          {groups.map((g) => {
            const run = g.kind === "valve" ? runLine(runs, g.lead.id, fetchedAt) : undefined;
            return (
              <SensorChip
                key={g.key}
                group={g}
                bed={bed}
                {...groupFacts(g, bed, plantMap, fetchedAt)}
                runLabel={run?.label}
                runText={run?.text}
                runProblem={run?.problem}
                // Ages as of the list's fetch: rendering stays pure, and the chip changes only when the text does.
                age={g.lead.latest ? (g.lead.latest.retained ? t("sensors.lastReported") : formatAgo(g.lead.latest.at, new Date(fetchedAt))) : null}
                seriesFrom={series.fromMs}
                series={series.series}
                onHistory={setDetail}
              />
            );
          })}
        </ul>
      )}
      <BedAssignDialog
        backendUrl={backendUrl}
        sensors={sensors}
        gardenId={gardenId}
        bedId={bed.id}
        bedName={bed.name}
        open={assignOpen}
        onClose={() => setAssignOpen(false)}
      />
      <SensorDetail backendUrl={backendUrl} target={detail} onClose={() => setDetail(null)} />
    </section>
  );
}

const SensorChip = memo(function SensorChip({ group: g, bed, stale, threshold, dry, lowBattery, age, seriesFrom, series, runLabel, runText, runProblem, onHistory }: {
  group: BedSensorGroup;
  /** Opens the detail chart (SensorDetail) for the group's sensors. Stable (a state setter). */
  onHistory: (target: SensorDetailTarget) => void;
  /** A valve: its latest irrigation run ("Letzte Bewässerung" + when, how long, how much), and the problem of a failed one. */
  runLabel?: string;
  runText?: string;
  runProblem?: string;
  bed: Bed;
  stale: boolean;
  threshold: number | undefined;
  dry: boolean;
  lowBattery: number | undefined;
  age: string | null;
  seriesFrom: number;
  series: ReturnType<typeof useSensorSeries>["series"];
}) {
  const { t } = useTranslation();
  const { formatPercent } = useFormat();
  const valueText = useValueText();
  const label = kindLabel(g, t);
  const lead = g.lead;
  const value = lead.latest?.value;
  const Icon = g.kind ? KIND_ICON[g.kind] : CircleHelp;
  const shown = value !== undefined ? valueText(g.kind, value) : t("sensors.noValue");

  const trend = useMemo(() => {
    if (!series || g.kind === "valve") return null;
    const rows = g.sensors
      .filter((s) => s.valueMode === "gauge")
      .map((s) => hourlySlots(series.find((x) => x.id === s.id), seriesFrom, TREND_HOURS, s.assignment ? Date.parse(s.assignment.assignedAt) : undefined));
    if (!rows.length) return null;
    const values = rows.length > 1 ? minSlots(rows) : rows[0];
    const known = values.filter((v): v is number => v !== null);
    return known.length >= 2 ? { values, min: Math.min(...known), max: Math.max(...known) } : null;
  }, [series, seriesFrom, g]);

  const meterLabel = t(threshold !== undefined ? "sensors.bed.meterLabel" : "sensors.bed.meterLabelNoThreshold", {
    kind: label, bed: bed.name, value: shown, threshold: threshold !== undefined ? formatPercent(threshold / 100) : "", age: age ?? "",
  });

  return (
    <li className={`rounded-lg border px-3 py-2.5 ${stale ? "border-gray-200 bg-gray-50 dark:border-white/10 dark:bg-white/5" : "border-gray-200 dark:border-white/10"}`}>
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ${stale ? "bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400" : "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300"}`}>
          <Icon size={16} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-gray-600 dark:text-gray-400">
            {label}
            {g.sensors.length > 1 && <span className="whitespace-nowrap text-gray-500 dark:text-gray-400"> · {t("sensors.bed.sensorCount", { count: g.sensors.length })}</span>}
          </p>
          <div className="flex items-end justify-between gap-2">
            <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className={`text-base font-semibold tabular-nums ${stale ? "text-gray-500 dark:text-gray-400" : "text-gray-900 dark:text-gray-100"}`}>{shown}</span>
              {lead.latest && (lead.latest.retained
                ? <span className="text-xs text-gray-500 dark:text-gray-400">{age}</span>
                : <time dateTime={lead.latest.at} className="text-xs text-gray-500 dark:text-gray-400">{age}</time>)}
            </p>
            {trend && (
              <Sparkline
                values={trend.values}
                width={84}
                height={24}
                color={stale ? "muted" : "sky"}
                baseline="data"
                className="mb-0.5 shrink-0"
                label={t("sensors.bed.trend", { kind: label, min: valueText(g.kind, trend.min), max: valueText(g.kind, trend.max) })}
              />
            )}
          </div>
        </div>
      </div>
      {runText && (
        <p className="mt-1.5 text-xs text-gray-600 dark:text-gray-400">
          <span className="text-gray-500 dark:text-gray-400">{runLabel}</span>{" "}
          <span className="tabular-nums">{runText}</span>
        </p>
      )}
      {g.kind === "soil_moisture" && value !== undefined && (
        <div className="mt-2">
          <Meter actual={value} max={100} target={threshold} color={stale ? "muted" : "sky"} label={meterLabel} valueText={shown} />
          {threshold !== undefined && (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("sensors.bed.threshold", { value: formatPercent(threshold / 100) })}</p>
          )}
        </div>
      )}
      {(stale || dry || lowBattery !== undefined || lead.silent || runProblem) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {runProblem && <Badge tone="danger">{runProblem}</Badge>}
          {stale && <Badge tone="neutral">{lead.silent ? t("sensors.silent") : t("sensors.bed.stale")}</Badge>}
          {dry && <Badge tone="warning">{t("sensors.bed.dry")}</Badge>}
          {lowBattery !== undefined && <Badge tone="warning" icon={BatteryLow}>{t("sensors.battery", { value: formatPercent(lowBattery / 100) })}</Badge>}
        </div>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="mt-1.5 -mb-1 -ml-2"
        aria-label={t("sensors.chart.openNamed", { kind: label })}
        // The lead first: the chart opens on the sensor the chip shows.
        onClick={() => onHistory({ sensorIds: [lead.id, ...g.sensors.filter((s) => s.id !== lead.id).map((s) => s.id)], place: bed.name, threshold })}
      >
        <ChartLine size={16} aria-hidden="true" />
        {t("sensors.chart.open")}
      </Button>
    </li>
  );
});

/** Overview card: "Droplets 23 % · vor 3 Std." per group, nothing when the bed has no sensor. */
function CompactStrip({ sensors, fetchedAt, gardenId, bed, plantMap }: BodyProps) {
  const { t } = useTranslation();
  const { formatAgo } = useFormat();
  const valueText = useValueText();
  const groups = useMemo(() => groupBedSensors(sensorsForBed(sensors, gardenId, bed.id), fetchedAt), [sensors, gardenId, bed.id, fetchedAt]);
  if (!groups.length) return null;
  const now = new Date(fetchedAt);
  return (
    <ul aria-label={t("sensors.bed.title")} className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {groups.map((g) => {
        const { stale, dry } = groupFacts(g, bed, plantMap, fetchedAt);
        const lead = g.lead;
        const value = lead.latest?.value;
        const Icon = g.kind ? KIND_ICON[g.kind] : CircleHelp;
        return (
          <li key={g.key} className={`inline-flex items-center gap-1 ${stale ? "text-gray-500 dark:text-gray-400" : "text-gray-700 dark:text-gray-300"}`}>
            <Icon size={14} aria-hidden="true" className={stale ? "" : "text-sky-700 dark:text-sky-300"} />
            <span className="sr-only">{kindLabel(g, t)}:</span>
            <span className="font-medium tabular-nums">{value !== undefined ? valueText(g.kind, value) : t("sensors.noValue")}</span>
            {lead.latest && (lead.latest.retained ? <span>{t("sensors.lastReported")}</span> : <time dateTime={lead.latest.at}>{formatAgo(lead.latest.at, now)}</time>)}
            {stale && !lead.latest?.retained && <span>· {t("sensors.bed.stale")}</span>}
            {dry && <Badge tone="warning">{t("sensors.bed.dry")}</Badge>}
          </li>
        );
      })}
    </ul>
  );
}
