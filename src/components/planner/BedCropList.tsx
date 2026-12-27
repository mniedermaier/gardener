import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { useFormat } from "@/hooks/useFormat";
import { useToday } from "@/hooks/useToday";
import { getPhaseWindows, harvestStatus, isHarvested, plantedHarvestWindow, seasonFrost, type HarvestStatus } from "@/lib/season";
import { autumnPhaseWindows } from "@/lib/advisor";
import { bedCellCm, bedLayout, intercropPlants, plantsByCrop } from "@/lib/plantCounts";
import { parseKey } from "@/lib/plantings";
import type { IntercropMark } from "@/lib/intercropMarks";
import { freePlantingPlants, freePlantings, mergeRects } from "@/lib/freeBeds";
import { cn } from "@/lib/cn";
import { getFrostProtectionWeeks, type Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";

interface Props {
  bed: Bed;
  plantMap: Map<string, Plant>;
  getPlantName: (id: string) => string;
  /** Selects the first cell of that crop (free beds: of that planting) in the grid. */
  onSelectCell: (x: number, y: number) => void;
  /** Free beds: the inspected key, so the row of its planting shows as selected. */
  selectedKey?: string | null;
  /**
   * The intercrops as the viewed time shows them (design intercropping §8.1, free beds §8.2), listed under their own
   * subheading, one row per intercrop (free beds: with its size); cleared ones are left out like cleared main crops.
   */
  intercrops?: Map<string, IntercropMark[]>;
  /** Selects an intercrop at its first key. */
  onSelectIntercrop?: (id: string, x: number, y: number) => void;
  selectedIntercropId?: string | null;
}

const HARVEST_STATUS_KEY: Record<HarvestStatus, string> = {
  open: "planner.cropListHarvest",
  late: "planner.cropListHarvestLate",
  over: "planner.cropListHarvestOver",
};

/**
 * What stands in the bed, one row per crop: count and this season's harvest
 * window — from the cells' planting dates when set, else the same season
 * windows as the calendar (`getPhaseWindows` with the bed's frost protection). Fills the side pane next to a tall bed on wide
 * screens.
 *
 * Free beds (design plant-counts §7.3): one row per planting, with its size, under the canvas — the reliable way to
 * select a small planting there.
 */
export const BedCropList = memo(function BedCropList({ bed, plantMap, getPlantName, onSelectCell, selectedKey = null, intercrops, onSelectIntercrop, selectedIntercropId = null }: Props) {
  const { t } = useTranslation();
  const { formatArea, formatDate, formatPlantingSize } = useFormat();
  const free = bedLayout(bed) === "free";
  const { lastFrostDate, gridCellSizeCm } = useStore(useShallow((s) => ({ lastFrostDate: s.lastFrostDate, gridCellSizeCm: s.gridCellSizeCm })));
  const today = useToday();

  // The rows only depend on whether intercrops can be selected, not on the handler (a new one each render).
  const icSelectable = !!onSelectIntercrop;
  const rows = useMemo(() => {
    type Row = { id: string; plant: Plant; count: number; x: number; y: number; planted: string[]; variety?: string; size?: string; keys?: string[] };
    const byPlant = new Map<string, Row>();
    if (free) {
      // One row per planting, anchored at its first key; size from its rectangles.
      const cm = bedCellCm(bed, gridCellSizeCm);
      const plantedOf = new Map(bed.cells.map((c) => [`${c.cellX}-${c.cellY}`, c.plantedDate]));
      for (const g of freePlantings(bed.cells)) {
        const plant = plantMap.get(g.plantId);
        if (!plant) continue;
        const planted = plantedOf.get(g.keys[0]);
        byPlant.set(g.id, {
          id: g.id, plant, count: freePlantingPlants(g, bed, plantMap, gridCellSizeCm), x: g.anchor.x, y: g.anchor.y,
          planted: planted ? [planted] : [], variety: g.variety, keys: g.keys,
          size: g.rects.length === 1 ? formatPlantingSize(g.rects[0].w * cm, g.rects[0].h * cm) : formatArea((g.keys.length * cm * cm) / 10_000),
        });
      }
    } else {
      // Rows per crop, anchored at its first cell in bed.cells order; the count is its plants
      // (lib/plantCounts.ts: one per cell in classic beds, the planting's count where set).
      const plants = plantsByCrop(bed, bed.cells, plantMap, gridCellSizeCm);
      for (const cell of bed.cells) {
        const plant = plantMap.get(cell.plantId);
        if (!plant) continue;
        const row = byPlant.get(plant.id) ?? { id: plant.id, plant, count: plants.get(plant.id) ?? 0, x: cell.cellX, y: cell.cellY, planted: [] };
        if (cell.plantedDate) row.planted.push(cell.plantedDate);
        byPlant.set(plant.id, row);
      }
    }
    // Intercrops: one row per planting, anchored at its first key in row order (the grid's reading order).
    const icRows: Row[] = [];
    if (intercrops && icSelectable) {
      const cm = bedCellCm(bed, gridCellSizeCm);
      const seen = new Map<string, Row>();
      for (const [key, marks] of intercrops) {
        const [x, y] = parseKey(key);
        for (const { planting: p, status } of marks) {
          if (status === "cleared") continue;
          const plant = plantMap.get(p.plantId);
          if (!plant) continue;
          const row = seen.get(p.id);
          if (row) {
            if (y < row.y || (y === row.y && x < row.x)) { row.x = x; row.y = y; }
            continue;
          }
          const day = p.plantedDate ?? p.plannedDate;
          const next: Row = { id: p.id, plant, count: intercropPlants(p, plant, bed, gridCellSizeCm), x, y, planted: day ? [day] : [], variety: p.variety };
          if (free) {
            const rects = mergeRects(p.cells);
            next.size = rects.length === 1 ? formatPlantingSize(rects[0].w * cm, rects[0].h * cm) : formatArea((p.cells.length * cm * cm) / 10_000);
          }
          seen.set(p.id, next);
          icRows.push(next);
        }
      }
    }
    const frostProtectionWeeks = getFrostProtectionWeeks(bed);
    const frost = seasonFrost(lastFrostDate, today);
    const withWindows = (list: Row[]) => list
      .map((r) => {
        // Bedding flowers are never harvested: no harvest status, listed after the crops.
        if (!isHarvested(r.plant)) return { ...r, window: null };
        // Real planting dates win (the harvest log follows them, as does the
        // sufficiency forecast): earliest planting + min days … latest + max days.
        const planted = plantedHarvestWindow(r.plant, r.planted, { lastFrostDate, now: today, protectionWeeks: frostProtectionWeeks });
        if (planted) return { ...r, window: planted };
        // Spring harvest and, for autumn-sown crops, the autumn harvest: show the
        // one still ahead or running (lamb's lettuce in October → autumn/winter).
        const spring = getPhaseWindows(r.plant, frost, { frostProtectionWeeks }).find((w) => w.phase === "harvest") ?? null;
        const autumn = autumnPhaseWindows(r.plant.id, frost.getFullYear(), frostProtectionWeeks, bed.environmentType, r.plant).find((w) => w.phase === "harvest") ?? null;
        const window = autumn && (!spring || spring.end < today) ? autumn : spring;
        return { ...r, window };
      })
      // Crops without a seasonal window (perennials) go last.
      .sort((a, b) => (a.window?.start.getTime() ?? Infinity) - (b.window?.start.getTime() ?? Infinity));
    return { main: withWindows([...byPlant.values()]), intercrop: withWindows(icRows) };
  }, [bed, free, plantMap, gridCellSizeCm, lastFrostDate, today, formatArea, formatPlantingSize, intercrops, icSelectable]);

  // "Mai" for a single month, "Jun–Nov" otherwise (unspaced en dash, DESIGN_SYSTEM §13).
  const range = (start: Date, end: Date) => {
    const a = formatDate(start, "month");
    const b = formatDate(end, "month");
    return a === b ? a : `${a}–${b}`;
  };

  if (rows.main.length === 0 && rows.intercrop.length === 0) return null;

  const renderRow = ({ id, plant, count, x, y, window, variety, size, keys }: (typeof rows.main)[number], intercrop: boolean) => {
    // With an intercrop selected, its row is the selected one (the main planting under it is not).
    const selected = intercrop ? selectedIntercropId === id : !!keys && selectedKey !== null && keys.includes(selectedKey) && selectedIntercropId === null;
    return (
      <li key={id}>
        <button
          type="button"
          onClick={() => (intercrop ? onSelectIntercrop?.(id, x, y) : onSelectCell(x, y))}
          aria-pressed={free || intercrop ? selected : undefined}
          className={cn(
            "-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-gray-50 dark:hover:bg-white/5",
            selected && "bg-garden-50 ring-1 ring-garden-600 hover:bg-garden-50 dark:bg-garden-500/15 dark:ring-garden-400 dark:hover:bg-garden-500/15",
          )}
        >
          <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={24} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">
              {getPlantName(plant.id)}
              {variety && <span className="font-normal text-gray-500 dark:text-gray-400"> · {variety}</span>}
            </span>
            <span className="block text-xs text-gray-500 dark:text-gray-400">
              {t("planner.cropListCount", { count })}
              {size && <> · {size}</>}
              {/* Over (past the late grace): the cells are free to clear. Late: still listed on Heute and Kalender, the same "Zügig ernten". */}
              {window && <> · {t(HARVEST_STATUS_KEY[harvestStatus(window, today)], { range: range(window.start, window.end) })}</>}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <section className="border-t border-gray-100 px-3 py-4 sm:px-4 dark:border-white/5" aria-labelledby={`crops-${bed.id}`}>
      <h3 id={`crops-${bed.id}`} className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">{t("planner.cropListTitle")}</h3>
      {rows.main.length > 0 && <ul className="divide-y divide-gray-100 dark:divide-white/5">{rows.main.map((r) => renderRow(r, false))}</ul>}
      {rows.intercrop.length > 0 && <>
        <h4 id={`intercrops-${bed.id}`} className="mt-3 mb-1 text-xs font-semibold text-gray-600 dark:text-gray-300">{t("planner.intercrop.cropListTitle")}</h4>
        <ul aria-labelledby={`intercrops-${bed.id}`} className="divide-y divide-gray-100 dark:divide-white/5">{rows.intercrop.map((r) => renderRow(r, true))}</ul>
      </>}
    </section>
  );
});
