import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { usePlantMap } from "@/hooks/usePlants";
import { useToday } from "@/hooks/useToday";
import { gardenAnalytics, type GardenAnalytics } from "@/lib/analytics";
import { gardenSeasonsList } from "@/lib/lifecycle";
import type { Garden } from "@/types/garden";

/**
 * Season analytics of one garden (lib/analytics.ts), built once per change of
 * the garden, the harvests, the archives or the dates. The returned object
 * caches each season and the ranking on first use, so switching seasons back
 * and forth recomputes nothing.
 */
export function useGardenAnalytics(garden: Garden | undefined): GardenAnalytics | null {
  const today = useToday();
  const plantMap = usePlantMap();
  const { harvests, seasonArchives, gridCellSizeCm, lastFrostDate, locationLat } = useStore(
    useShallow((s) => ({ harvests: s.harvests, seasonArchives: s.seasonArchives, gridCellSizeCm: s.gridCellSizeCm, lastFrostDate: s.lastFrostDate, locationLat: s.locationLat })),
  );
  return useMemo(() => {
    if (!garden) return null;
    const ctx = { lastFrostDate, today, plantMap, locationLat, gridCellSizeCm, gardenCreatedAt: garden.createdAt };
    // The seasons list also knows seasons kept only in an older version's archive.
    const listed = gardenSeasonsList(garden, seasonArchives, ctx).map((e) => e.season);
    return gardenAnalytics(garden, harvests, ctx, listed);
  }, [garden, harvests, seasonArchives, gridCellSizeCm, lastFrostDate, locationLat, plantMap, today]);
}
