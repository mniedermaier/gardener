import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { usePlantMap } from "@/hooks/usePlants";
import { useToday } from "@/hooks/useToday";
import { seasonOf } from "@/lib/occupancy";
import { plannedPlantingForecasts, summarizePlanned, type PlannedForecast, type PlantingForecast } from "@/lib/sufficiency";

export interface PlannedForecasts {
  /** Every planned planting's forecast (plannedPlantingForecasts): pass it to calculateSufficiency. */
  list: PlantingForecast[];
  /** This season's plans. */
  current: PlannedForecast;
  /** Next season's plans. */
  next: PlannedForecast;
}

/**
 * The forecasts of planned, not yet planted crops, computed once per change of
 * the gardens or the dates (not on pantry or animal writes), so the
 * self-sufficiency page and the food plan read the same figures.
 */
export function usePlannedForecasts(): PlannedForecasts {
  const today = useToday();
  const plantMap = usePlantMap();
  const { gardens, gridCellSizeCm, lastFrostDate, locationLat } = useStore(
    useShallow((s) => ({ gardens: s.gardens, gridCellSizeCm: s.gridCellSizeCm, lastFrostDate: s.lastFrostDate, locationLat: s.locationLat })),
  );
  return useMemo(() => {
    const list = plannedPlantingForecasts(gardens, { lastFrostDate, today, plantMap, locationLat, gridCellSizeCm });
    const season = seasonOf(today, locationLat);
    return { list, current: summarizePlanned(list, season), next: summarizePlanned(list, season + 1) };
  }, [gardens, gridCellSizeCm, lastFrostDate, locationLat, plantMap, today]);
}
