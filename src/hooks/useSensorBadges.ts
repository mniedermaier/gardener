import { useMemo, useState } from "react";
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
 * dismissal). The badges are compared with the last ones by content: a
 * poll that changes nothing keeps the same arrays, so the map's badge layer
 * does not place them again. The ages in their names come from `fetchedAt`,
 * a separate value.
 */
export function useSensorBadges(gardenId: string | null): SensorBadgeState {
  const { backendUrl, gardens } = useStore(useShallow((s) => ({ backendUrl: s.backendUrl, gardens: s.gardens })));
  const entry = useSensors(backendUrl);
  const sensors = entry.available ? entry.data?.sensors : undefined;
  const { alerts } = useSensorAlerts();
  const { hidden } = useAlertDismissal();
  const open = useMemo(() => groupAlerts(alerts).filter((g) => !hidden(g.alerts)).flatMap((g) => g.alerts), [alerts, hidden]);
  const [kept, setKept] = useState<{ places: SensorBadge[]; garden: SensorBadge[]; sig: string }>({ places: NONE, garden: NONE, sig: "" });
  const badges = useMemo(() => {
    if (!sensors || !gardenId) return { places: NONE, garden: NONE };
    return sensorBadges({ sensors, gardens, gardenId, alerts: open, nowMs: entry.fetchedAt });
  }, [sensors, gardens, gardenId, open, entry.fetchedAt]);
  // Structural sharing by content (the alerts are rebuilt on every poll; their content rarely changes).
  // Derived state adjusted during render: no effect, no extra commit.
  const sig = useMemo(() => JSON.stringify(badges), [badges]);
  const current = sig === kept.sig ? kept : { places: badges.places, garden: badges.garden, sig };
  if (current !== kept) setKept(current);
  const { places, garden } = current;
  return useMemo(() => ({ backendUrl, places, garden, fetchedAt: entry.fetchedAt }), [backendUrl, places, garden, entry.fetchedAt]);
}
