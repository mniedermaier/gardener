import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Garden } from "@/types/garden";
import type { SiteBedStatus } from "@/lib/site";
import { useHarvestReady } from "@/hooks/useHarvestReady";
import { useWeatherGlance } from "@/hooks/useWeatherGlance";
import { useFrostRisk, useFrostSummary } from "@/components/weather/frost";
import { bedStatusMap } from "@/components/dashboard/mapPins";

/**
 * Per bed: what is ripe, how many tasks are due today or overdue, which
 * crops the next frost puts at risk — the dashboard map's three pins (§8),
 * read into the beds' accessible names. The forecast is the cached glance;
 * nothing is fetched for this.
 */
export function useSiteBedStatus(garden: Garden | undefined): Map<string, SiteBedStatus> {
  const [now] = useState(() => new Date());
  const harvestReady = useHarvestReady(now);
  const tasks = useStore(useShallow((s) => s.tasks));
  const glance = useWeatherGlance();
  const frost = useFrostSummary(glance.status === "ready" ? glance.data.days : undefined);
  const frostRisk = useFrostRisk(frost?.summary ?? null);
  // The beds, not the garden: a move on the map must not rebuild every label.
  const beds = garden?.beds;
  const built = useMemo(
    () => (beds ? bedStatusMap(beds, harvestReady, tasks, now, frostRisk.byBed) : new Map<string, SiteBedStatus>()),
    [beds, harvestReady, tasks, now, frostRisk],
  );
  // Harvest and frost follow every garden edit; the map keeps its identity while its content is
  // the same, so the canvas's labels (and with them the memoised nodes) stay as they are (§6.4).
  const key = useMemo(() => JSON.stringify([...built]), [built]);
  return useMemo(() => new Map<string, SiteBedStatus>(JSON.parse(key) as [string, SiteBedStatus][]), [key]);
}
