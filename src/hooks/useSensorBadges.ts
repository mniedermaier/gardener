import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { useSensors } from "@/hooks/useSensors";
import { useSensorAlerts } from "@/hooks/useGardenAlerts";
import { useAlertDismissal } from "@/components/weather/alerts";
import { groupAlerts } from "@/lib/weatherAlerts";
import { sensorBadges, type SensorBadge } from "@/lib/sensorBadges";

export interface SensorBadgeState {
  backendUrl: string | null;
  places: SensorBadge[];
  garden: SensorBadge[];
  /** When the list was fetched (ages as of then). */
  fetchedAt: number;
}

const NONE: SensorBadge[] = [];

/**
 * The sensor badges of one garden (lib/sensorBadges) for the configured
 * backend: the polled list and the same sensor alerts as Heute's sensor card,
 * without the ones hidden there by "Not today" (one card group = one
 * dismissal). A poll that changes nothing keeps the arrays, so the map's
 * badge layer does not re-render.
 */
export function useSensorBadges(gardenId: string | null): SensorBadgeState {
  const { backendUrl, gardens } = useStore(useShallow((s) => ({ backendUrl: s.backendUrl, gardens: s.gardens })));
  const entry = useSensors(backendUrl);
  const sensors = entry.available ? entry.data?.sensors : undefined;
  const { alerts } = useSensorAlerts();
  const { hidden } = useAlertDismissal();
  const open = useMemo(() => groupAlerts(alerts).filter((g) => !hidden(g.alerts)).flatMap((g) => g.alerts), [alerts, hidden]);
  return useMemo(() => {
    if (!sensors || !gardenId) return { backendUrl, places: NONE, garden: NONE, fetchedAt: entry.fetchedAt };
    const b = sensorBadges({ sensors, gardens, gardenId, alerts: open, nowMs: entry.fetchedAt });
    return { backendUrl, places: b.places, garden: b.garden, fetchedAt: entry.fetchedAt };
  }, [sensors, gardens, gardenId, open, entry.fetchedAt, backendUrl]);
}
