import { useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Apple, ClipboardCheck, Snowflake, type LucideIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { taskGroup } from "@/lib/tasks";
import type { FrostSummary } from "@/lib/weatherAlerts";
import type { HarvestReadyItem } from "@/lib/season";
import type { SiteBedStatus } from "@/lib/site";
import type { Task } from "@/types/task";
import type { Bed, Garden } from "@/types/garden";
import { useFrostRisk } from "@/components/weather/frost";

/**
 * What both modes of the dashboard map share (docs/design/property-map.md §11
 * item 2): the per-bed status (ripe, tasks due, frost), the pins, the legend
 * and the beds' accessible names, so the packed plan and the site plan say
 * the same about a bed.
 */

export type PinKind = "harvest" | "task" | "frost";

// Solid discs in light mode; tinted with a tone ring in dark mode (no
// full-saturation fills on dark surfaces, DESIGN_SYSTEM).
const PIN: Record<PinKind, { icon: LucideIcon; className: string }> = {
  harvest: { icon: Apple, className: "bg-positive dark:bg-positive/25 dark:text-positive dark:ring-positive/50" },
  task: { icon: ClipboardCheck, className: "bg-warning dark:bg-warning/25 dark:text-warning dark:ring-warning/50" },
  frost: { icon: Snowflake, className: "bg-info dark:bg-info/25 dark:text-info dark:ring-info/50" },
};

/** Left to right above a bed, and in the legend. */
export const PIN_ORDER: PinKind[] = ["frost", "task", "harvest"];

export function Pin({ kind, count }: { kind: PinKind; count?: number }) {
  const { icon: Icon, className } = PIN[kind];
  return (
    <span className={`inline-flex h-6 min-w-6 items-center justify-center gap-0.5 rounded-full px-1 text-xs font-semibold text-white shadow-sm ring-2 ring-white dark:shadow-none dark:ring-1 dark:backdrop-blur-sm ${className}`}>
      <Icon size={13} strokeWidth={2.25} aria-hidden="true" />
      {count !== undefined && count > 1 && <span className="tabular-nums">{count}</span>}
    </span>
  );
}

/** The pins a bed gets, in PIN_ORDER. */
export function pinsOf(s: SiteBedStatus | undefined): PinKind[] {
  if (!s) return [];
  return PIN_ORDER.filter((k) => (k === "harvest" ? s.harvest.length > 0 : k === "task" ? s.tasks > 0 : s.frost.length > 0));
}

/**
 * Per bed: what is ripe, how many tasks are due today or overdue, which crops
 * the next frost puts at risk (pure; the hooks below and the map page feed it).
 */
export function bedStatusMap(
  beds: readonly Bed[], harvestReady: readonly HarvestReadyItem[], tasks: readonly Task[], now: Date,
  frostByBed: ReadonlyMap<string, { plantIds: string[] }>,
): Map<string, SiteBedStatus> {
  const map = new Map<string, SiteBedStatus>();
  for (const bed of beds) map.set(bed.id, { harvest: [], tasks: 0, frost: frostByBed.get(bed.id)?.plantIds ?? [] });
  for (const h of harvestReady) map.get(h.bedId)?.harvest.push(h.plantId);
  for (const task of tasks) {
    if (!task.bedId || task.completedDate) continue;
    const g = taskGroup(task, now);
    if (g === "overdue" || g === "today") {
      const s = map.get(task.bedId);
      if (s) s.tasks += 1;
    }
  }
  return map;
}

/** The dashboard's status per bed of `garden` (tasks from the store, frost as the frost warning has it). */
export function useBedStatus(garden: Garden, now: Date, harvestReady: HarvestReadyItem[], frost: FrostSummary | null): Map<string, SiteBedStatus> {
  const tasks = useStore(useShallow((s) => s.tasks));
  // Same beds and crops as the frost warning (lib/weatherAlerts frostRiskByBed).
  const frostRisk = useFrostRisk(frost);
  return useMemo(() => bedStatusMap(garden.beds, harvestReady, tasks, now, frostRisk.byBed), [garden.beds, harvestReady, tasks, now, frostRisk]);
}

/**
 * A bed's accessible name on the dashboard map: name · plants · ripe · tasks · frost (both modes).
 * `plants` is the bed's plant number (lib/plantCounts.ts plantsOnRows).
 */
export function bedMapLabel(bed: Bed, plants: number, s: SiteBedStatus | undefined, t: TFunction, plantName: (id: string) => string): string {
  return [
    bed.name,
    t("dashboard.mapPlants", { count: plants }),
    s?.harvest.length ? t("dashboard.mapRipe", { plants: [...new Set(s.harvest)].map(plantName).join(", ") }) : null,
    s?.tasks ? t("dashboard.mapTasks", { count: s.tasks }) : null,
    s?.frost.length ? t("dashboard.mapFrostPlants", { plants: s.frost.map(plantName).join(", ") }) : null,
  ].filter(Boolean).join(" · ");
}

/** The pins that occur among `beds`. */
export function presentPins(status: ReadonlyMap<string, SiteBedStatus>, beds?: readonly Bed[]): Set<PinKind> {
  const present = new Set<PinKind>();
  const list = beds ? beds.map((b) => status.get(b.id)) : [...status.values()];
  for (const s of list) for (const k of pinsOf(s)) present.add(k);
  return present;
}

/** The legend: only the pins that occur. */
export function MapLegend({ present }: { present: Set<PinKind> }) {
  const { t } = useTranslation();
  if (present.size === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1.5 px-4 pb-4 text-xs text-gray-600 sm:px-5 dark:text-gray-400" aria-label={t("dashboard.mapLegend")}>
      {PIN_ORDER.filter((k) => present.has(k)).map((k) => (
        <li key={k} className="inline-flex items-center gap-1.5">
          <Pin kind={k} />
          {t(`dashboard.mapPin.${k}`)}
        </li>
      ))}
    </ul>
  );
}
