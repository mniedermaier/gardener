import { useMemo } from "react";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { usePlantMap } from "@/hooks/usePlants";
import { useToday } from "@/hooks/useToday";
import type { OccupancyCtx } from "@/lib/occupancy";

/** The occupancy context (lib/occupancy.ts) for a garden, with today from useToday(). */
export function useOccupancyCtx(gardenCreatedAt: string | undefined): OccupancyCtx {
  const { lastFrostDate, locationLat } = useStore(useShallow((s) => ({ lastFrostDate: s.lastFrostDate, locationLat: s.locationLat })));
  const plantMap = usePlantMap();
  const today = useToday();
  return useMemo(
    () => ({ lastFrostDate, locationLat, plantMap, today, gardenCreatedAt: gardenCreatedAt ?? today.toISOString() }),
    [lastFrostDate, locationLat, plantMap, today, gardenCreatedAt],
  );
}
