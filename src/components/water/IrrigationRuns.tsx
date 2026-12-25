import { memo, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { CircleCheck, Droplets, Plus, TriangleAlert } from "lucide-react";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { useSensors } from "@/hooks/useSensors";
import { toISODate } from "@/lib/format";
import { RUNS_DAYS, irrigationRunId, isFailedRun, runSeconds, useIrrigationRuns, valvesOf } from "@/lib/sensors";
import type { IrrigationRunDto, SensorDto } from "@/types/sensor";
import type { Garden } from "@/types/garden";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { List, ListRow } from "@/components/ui/List";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";

/** Rows shown at first, and added per "Show more". */
const FIRST_ROWS = 5;
const MORE_ROWS = 10;

/** What the water dialog is opened with when a run cannot be logged in one tap (no amount, no bed here). */
export interface RunLogDraft {
  bedId?: string;
  liters?: number;
  /** Minutes. */
  duration: number;
  /** ISO day of the run's start. */
  date: string;
  irrigationRunId: string;
}

interface Place {
  /** The bed the run watered, when it is a bed of this device. */
  bedId?: string;
  gardenId?: string;
  /** Bed, map object or garden as a person reads it. */
  label?: string;
}

/** Where a valve waters, from its assignment and the local gardens (a place this device does not have is none). */
function placeOf(valve: SensorDto | undefined, gardens: readonly Garden[], kindLabel: (kind: string) => string): Place {
  const a = valve?.assignment;
  const garden = a && gardens.find((g) => g.id === a.gardenId);
  if (!a || !garden) return {};
  const several = gardens.length > 1;
  if (a.bedId) {
    const bed = garden.beds.find((b) => b.id === a.bedId);
    return bed ? { bedId: bed.id, gardenId: garden.id, label: several ? `${garden.name} · ${bed.name}` : bed.name } : {};
  }
  if (a.siteObjectId) {
    const o = garden.site?.objects.find((x) => x.id === a.siteObjectId);
    return o ? { gardenId: garden.id, label: o.name || kindLabel(o.kind) } : {};
  }
  return { gardenId: garden.id, label: garden.name };
}

/**
 * "Automatische Bewässerung" on the water page (docs/design/iot.md §8, §9.3):
 * the runs of the valves in use over the last RUNS_DAYS days, newest first,
 * each with its place, time, duration, water and problem. A finished run is
 * a suggestion: "42 l erfassen" adds a drip `WaterEntry` with the run's
 * amount, duration and `irrigationRunId` in one tap (with undo); without an
 * amount or a bed here it opens the water dialog prefilled. Once an entry
 * has the run's id the row says "Erfasst". Rendered only with a backend that
 * has a valve in use; without one it sends nothing and renders nothing.
 */
export const IrrigationRuns = memo(function IrrigationRuns({ onLogWithDialog }: { onLogWithDialog: (draft: RunLogDraft) => void }) {
  const { t } = useTranslation();
  const f = useFormat();
  const { toast } = useToast();
  const headingId = useId();
  const { backendUrl, gardens, waterEntries, addWaterEntry, deleteWaterEntry } = useStore(useShallow((s) => ({
    backendUrl: s.backendUrl, gardens: s.gardens, waterEntries: s.waterEntries, addWaterEntry: s.addWaterEntry, deleteWaterEntry: s.deleteWaterEntry,
  })));
  const entry = useSensors(backendUrl);
  const sensors = entry.available ? entry.data?.sensors : undefined;
  const runsEntry = useIrrigationRuns(entry.available ? backendUrl : null, sensors);
  const [shown, setShown] = useState(FIRST_ROWS);
  const valves = useMemo(() => new Map(valvesOf(sensors ?? []).map((v) => [v.id, v])), [sensors]);
  const logged = useMemo(() => new Set(waterEntries.map((e) => e.irrigationRunId).filter(Boolean)), [waterEntries]);
  // Ages and running durations as of the list's fetch: rendering stays pure.
  const nowMs = entry.fetchedAt;
  if (!valves.size) return null;

  const runs = runsEntry.runs ?? [];
  const kindLabel = (kind: string) => t(`site.kind.${kind}`);

  const log = (run: IrrigationRunDto, place: Place) => {
    const id = irrigationRunId(run);
    const duration = Math.max(1, Math.round(runSeconds(run, nowMs) / 60));
    const date = toISODate(run.started);
    if (run.liters === undefined || run.liters <= 0 || !place.bedId || !place.gardenId) {
      onLogWithDialog({ ...(place.bedId ? { bedId: place.bedId } : {}), ...(run.liters ? { liters: run.liters } : {}), duration, date, irrigationRunId: id });
      return;
    }
    addWaterEntry({ bedId: place.bedId, gardenId: place.gardenId, date, liters: run.liters, method: "drip", duration, irrigationRunId: id });
    const added = useStore.getState().waterEntries.at(-1);
    toast(t("water.saved", { bed: place.label ?? "", amount: f.formatVolume(run.liters) }), "success", {
      action: added ? { label: t("common.undo"), onClick: () => deleteWaterEntry(added.id) } : undefined,
    });
  };

  return (
    <section aria-labelledby={headingId}>
      {/* Rows to the card's edges, as every list in a card (List bare). */}
      <Card padding="none">
        <div className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardHeader title={t("water.runs.title")} titleId={headingId} description={t("water.runs.desc", { count: RUNS_DAYS })} className="mb-3" />
        </div>
        {runsEntry.status === "idle" ? (
          <div className="space-y-2 px-4 pb-4 sm:px-6" aria-hidden="true">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : runs.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-gray-500 sm:px-6 dark:text-gray-400">{runsEntry.status === "error" ? t("water.runs.error") : t("water.runs.empty", { count: RUNS_DAYS })}</p>
        ) : (
          <>
            <List bare>
              {runs.slice(0, shown).map((run) => {
                const valve = valves.get(run.sensorId);
                const place = placeOf(valve, gardens, kindLabel);
                const failed = isFailedRun(run);
                const running = !run.ended;
                const Icon = failed ? TriangleAlert : running ? Droplets : CircleCheck;
                const tint = failed ? "bg-danger/10 text-danger" : "bg-info/10 text-info";
                const when = `${f.formatDate(run.started, "relative", new Date(nowMs))}, ${f.formatTime(run.started)}${run.ended ? `–${f.formatTime(run.ended)}` : ""}`;
                const id = irrigationRunId(run);
                const amount = run.liters !== undefined ? f.formatVolume(run.liters) : null;
                const name = place.label ?? valve?.name ?? t("water.runs.unknownValve");
                // A finished run that watered can be logged; one without water (no flow) cannot.
                const canLog = !running && run.outcome !== "no_flow";
                // With an action (log button, "Logged") the amount joins the meta line: a trailing value
                // would wrap onto a line of its own above the stacked action on phones.
                const hasAction = canLog || logged.has(id);
                return (
                  <ListRow
                    key={id}
                    leading={<span className={`inline-flex size-8 items-center justify-center rounded-lg ${tint}`}><Icon size={16} aria-hidden="true" /></span>}
                    title={name}
                    badges={running && !failed ? <Badge tone="info">{t("sensors.run.outcome.running")}</Badge>
                      : failed ? <Badge tone="danger">{t(`sensors.run.outcome.${run.outcome}`)}</Badge> : undefined}
                    meta={[
                      place.label && valve ? valve.name : null,
                      <time key="w" dateTime={run.started}>{when}</time>,
                      running ? t("water.runs.sofar", { duration: f.formatDuration(runSeconds(run, nowMs)) }) : f.formatDuration(runSeconds(run, nowMs)),
                      hasAction ? amount : null,
                    ]}
                    trailing={!hasAction && amount ? amount : undefined}
                    stackActions
                    actions={logged.has(id) ? (
                      <Badge tone="positive" icon={CircleCheck}>{t("water.runs.logged")}</Badge>
                    ) : canLog ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={amount ? t("water.runs.logNamed", { amount, place: name, when }) : t("water.runs.logOpenNamed", { place: name, when })}
                        onClick={() => log(run, place)}
                      >
                        <Plus size={16} aria-hidden="true" />
                        {amount && place.bedId ? t("water.runs.log", { amount }) : t("water.runs.logOpen")}
                      </Button>
                    ) : undefined}
                  />
                );
              })}
            </List>
            {runs.length > shown && (
              <div className="border-t border-gray-100 px-2 py-2 sm:px-4 dark:border-white/5">
                <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + MORE_ROWS)}>{t("water.runs.showMore")}</Button>
              </div>
            )}
          </>
        )}
      </Card>
    </section>
  );
});
