import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Garden } from "@/types/garden";
import type { SiteBedStatus } from "@/lib/site";
import { taskGroup } from "@/lib/tasks";
import { useHarvestReady } from "@/hooks/useHarvestReady";
import { useWeatherGlance } from "@/hooks/useWeatherGlance";
import { useFrostRisk, useFrostSummary } from "@/components/weather/frost";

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
  return useMemo(() => {
    const map = new Map<string, SiteBedStatus>();
    if (!garden) return map;
    for (const bed of garden.beds) map.set(bed.id, { harvest: [], tasks: 0, frost: frostRisk.byBed.get(bed.id)?.plantIds ?? [] });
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
  }, [garden, harvestReady, tasks, now, frostRisk]);
}
