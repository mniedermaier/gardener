import { memo, useId, useState, type ReactNode } from "react";
import { LIMITS } from "@/lib/plantings";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { Apple, Bug, ChevronDown, ChevronUp, NotebookPen, Plus, Trash2, X, TriangleAlert } from "lucide-react";
import type { Bed, CellPlanting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { OpenAddState } from "@/hooks/useOpenAddOnNavigate";
import { usePlantName } from "@/hooks/usePlantName";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { IconButton } from "@/components/ui/IconButton";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { DatePicker } from "@/components/ui/DatePicker";
import { Textarea } from "@/components/ui/Textarea";
import { PlantInfoPanel } from "./PlantInfoPanel";
import { PlantCountField } from "./PlantCountField";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { bedCellCm, bedLayout, isSquareFootprint, defaultPerSquare, plantsInPlanting } from "@/lib/plantCounts";
import { usePlantingSize } from "./usePlantingSize";
import { varietyPlaceholder } from "@/data/varietyExamples";
import { isHarvested } from "@/lib/season";

interface Props {
  gardenId: string;
  bed: Bed;
  /** Position of the inspected cell. */
  cellX: number;
  cellY: number;
  /** What the cell shows (growing now, or the planting of the viewed month); absent for an empty cell with plans. */
  cell?: CellPlanting;
  plant?: Plant;
  /** The shown crop is growing: harvest/problem/note links and the edit fields apply. */
  editable?: boolean;
  /** The cell's timeline (CellTimeline). */
  timeline?: ReactNode;
  frostProtectionWeeks: number;
  conflictPartners: string[];
  onClose: () => void;
  onPlantMore: (plant: Plant) => void;
  onRemove: (cell: CellPlanting) => void;
  onUpdate: (updates: Partial<CellPlanting>) => void;
  /** Square beds: the planting's plants and "This square only", written by the planner with an undo step. */
  onCount?: (plantingId: string, plants: number) => void;
  onSplitSquare?: () => void;
  /** "Count per square" on one plant across squares (design plant-counts §7.2), with an undo step; default: updatePlanting. */
  onCountPerSquare?: (plantingId: string) => void;
  /** In the mobile sheet the sheet header already names the plant. */
  hideHeader?: boolean;
  /** Mobile peek: only the actions, plus a button that expands the sheet. */
  compact?: boolean;
  onExpand?: () => void;
  /** "Intercrops here" (IntercropSection, design intercropping §8.1); renders nothing on a cell without intercrops and no add. */
  intercrops?: ReactNode;
  /** Free beds: position, size and plants of the inspected planting (FreePlantingEditor), when it can be edited. */
  freeEditor?: ReactNode;
}

/**
 * Inspect mode: what is planted in the selected cell, its notes, and the
 * things you do with a planting — log a harvest, report a problem, write a
 * journal note (deep links into those pages, pre-filled), plant more of it.
 */
export const CellInspector = memo(function CellInspector(props: Props) {
  const { cell, plant, editable = true } = props;
  // Keyed on the cell: a fresh inspector (and notes field) for every cell.
  if (cell && plant && editable) return <GrowingInspector key={`${props.bed.id}:${props.cellX}-${props.cellY}`} {...props} cell={cell} plant={plant} />;
  return <PlanInspector {...props} />;
});

/** The crop's default per square in a square bed (PlantInfoPanel's "Per square" fact), else undefined. */
function usePerSquareFact(bed: Bed, plant: Plant | undefined): number | undefined {
  const { gridCellSizeCm } = useStore(useShallow((s) => ({ gridCellSizeCm: s.gridCellSizeCm })));
  return plant && bedLayout(bed) === "squares" ? defaultPerSquare(plant, bedCellCm(bed, gridCellSizeCm)) : undefined;
}

/** A planned, past or empty cell: header, the timeline, the plant facts. */
function PlanInspector({ bed, cellX, cellY, cell, plant, timeline, frostProtectionWeeks, onClose, hideHeader = false, intercrops, freeEditor }: Props) {
  const { t } = useTranslation();
  const perSquare = usePerSquareFact(bed, plant);
  const getPlantName = usePlantName();
  const name = plant ? getPlantName(plant.id) : t("planner.plan.cellTitle");
  return (
    <section aria-label={t("planner.inspectorLabel", { name })} className="space-y-4">
      {!hideHeader && <div className="flex items-start gap-3">
        {plant && (
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl opacity-70" style={{ backgroundColor: plant.color + "22" }}>
            <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={28} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold text-gray-900 dark:text-gray-100">
            {name}
            {cell?.variety && <span className="font-normal text-gray-500 dark:text-gray-400"> · {cell.variety}</span>}
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {bedLayout(bed) === "free" ? bed.name : <>{bed.name} · {t(bedLayout(bed) === "squares" ? "planner.squarePosition" : "planner.cellPosition", { row: cellY + 1, col: cellX + 1 })}</>}
          </p>
        </div>
        <IconButton icon={X} label={t("planner.closeInspector")} onClick={onClose} className="-mt-1 -mr-1" />
      </div>}
      {intercrops}
      {freeEditor}
      {timeline}
      {plant && (
        <details className="group rounded-lg border border-gray-200 dark:border-white/10">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-gray-800 dark:text-gray-200">
            {t("planner.plantFacts")}
            <ChevronDown size={16} aria-hidden="true" className="text-gray-500 transition-transform group-open:rotate-180" />
          </summary>
          <div className="border-t border-gray-200 p-3 dark:border-white/10">
            <PlantInfoPanel plant={plant} frostProtectionWeeks={frostProtectionWeeks} perSquare={perSquare} />
          </div>
        </details>
      )}
    </section>
  );
}

function GrowingInspector({
  gardenId, bed, cell, plant, timeline, frostProtectionWeeks, conflictPartners, onClose, onPlantMore, onRemove, onUpdate, onCount, onSplitSquare, onCountPerSquare, hideHeader = false, compact = false, onExpand,
  intercrops, freeEditor,
}: Props & { cell: CellPlanting; plant: Plant }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const getPlantName = usePlantName();
  const name = getPlantName(plant.id);
  const squares = bedLayout(bed) === "squares";
  const free = bedLayout(bed) === "free";
  const planting = cell.plantingId !== undefined ? bed.plantings.find((p) => p.id === cell.plantingId && p.status === "growing") : undefined;
  const footprint = planting && isSquareFootprint(bed, planting) ? planting : undefined;
  const countPerSquareHintId = useId();
  const perSquare = usePerSquareFact(bed, plant);
  const plantingSize = usePlantingSize();
  const { gridCellSizeCm, updatePlanting } = useStore(useShallow((s) => ({ gridCellSizeCm: s.gridCellSizeCm, updatePlanting: s.updatePlanting })));
  // Free beds: the planting's size and plants (its count, else the stations at the crop's spacing, design §3.4).
  const freeLine = free && planting
    ? `${plantingSize(planting, bed)} · ${t("planner.cellPlants", { count: plantsInPlanting(planting, plant, bed, gridCellSizeCm) })}`
    : null;
  // Height of the notes field where field-sizing is not supported: fixed at mount, so the first keystroke does not make
  // the field jump from 2 to 5 rows.
  const [notesRows] = useState(() => (cell.notes ? 5 : 2));

  // Open the target page's add dialog pre-filled. One trigger only: the navigation state
  // (useOpenAddParamsOnNavigate), not also the ?plant=…&bed=… deep link, which the page's
  // useAddFromUrl would act on as well and open the dialog a second time. A harvest also
  // carries the planting, so season analytics credit it to this crop (design §6.3).
  const go = (to: string) => {
    const plantingId = to === "/harvest" ? cell.plantingId : undefined;
    navigate(to, { state: { openAdd: true, prefill: { plantId: plant.id, bedId: bed.id, gardenId, ...(plantingId ? { plantingId } : {}) } } satisfies OpenAddState });
  };

  return (
    <section aria-label={t("planner.inspectorLabel", { name })} className={compact ? "space-y-3" : "space-y-4"}>
      {!hideHeader && <div className="flex items-start gap-3">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-xl" style={{ backgroundColor: plant.color + "22" }}>
          <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={28} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold text-gray-900 dark:text-gray-100">
            {name}
            {cell.variety && <span className="font-normal text-gray-500 dark:text-gray-400"> · {cell.variety}</span>}
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {bed.name} · {freeLine ?? t(squares ? "planner.squarePosition" : "planner.cellPosition", { row: cell.cellY + 1, col: cell.cellX + 1 })}
          </p>
        </div>
        <IconButton icon={X} label={t("planner.closeInspector")} onClick={onClose} className="-mt-1 -mr-1" />
      </div>}

      {conflictPartners.length > 0 && (
        <div role="note" className="flex gap-2 rounded-lg bg-warning/10 p-3 text-sm text-warning dark:bg-warning/15">
          <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">{t("planner.conflictWith", { plants: conflictPartners.map(getPlantName).join(", ") })}</p>
            {!compact && <p className="mt-0.5 text-gray-700 dark:text-gray-300">{t("planner.conflictWhy")}</p>}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onPlantMore(plant)}
          className="flex min-h-12 items-center gap-2 rounded-lg bg-garden-600 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-garden-700"
        >
          <Plus size={18} aria-hidden="true" className="shrink-0" />
          {t("planner.plantMore")}
        </button>
        {[
          // Bedding flowers are never harvested (lib/season isHarvested): no harvest link.
          ...(isHarvested(plant) ? [{ icon: Apple, label: t("planner.actions.harvest"), to: "/harvest" }] : []),
          { icon: Bug, label: t("planner.actions.problem"), to: "/pests" },
          { icon: NotebookPen, label: t("planner.actions.note"), to: "/journal" },
        ].map(({ icon: Icon, label, to }) => (
          <button
            key={to}
            type="button"
            onClick={() => go(to)}
            className="flex min-h-12 items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-left text-sm font-medium text-gray-800 transition-colors hover:border-garden-400 hover:bg-garden-50 dark:border-white/10 dark:text-gray-200 dark:hover:border-garden-500/50 dark:hover:bg-garden-500/10"
          >
            <Icon size={18} aria-hidden="true" className="shrink-0 text-garden-700 dark:text-garden-300" />
            {label}
          </button>
        ))}
      </div>

      {intercrops}

      {compact ? (
        <button
          type="button"
          onClick={onExpand}
          className="flex min-h-11 w-full items-center justify-between rounded-lg px-1 text-sm font-medium text-garden-700 dark:text-garden-300"
        >
          {t("planner.sheetMore")}
          <ChevronUp size={18} aria-hidden="true" />
        </button>
      ) : <>
      <div className="space-y-3">
        {/* The sheet header names the plant only: the size and plants stay in view here. */}
        {freeLine && hideHeader && <p className="text-sm text-gray-700 dark:text-gray-300">{freeLine}</p>}
        {freeEditor}
        {footprint && (
          <div className="space-y-1">
            <p className="text-sm text-gray-700 dark:text-gray-300">{t("planner.footprint.occupied", { count: footprint.cells.length })}</p>
            <Button size="sm" variant="secondary" className="min-h-11" aria-describedby={countPerSquareHintId}
              onClick={() => (onCountPerSquare ? onCountPerSquare(footprint.id) : updatePlanting(gardenId, bed.id, footprint.id, { onePlant: null }))}>
              {t("planner.footprint.countPerSquare")}
            </Button>
            <p id={countPerSquareHintId} className="text-xs text-gray-500 dark:text-gray-400">{t("planner.footprint.countPerSquareHint")}</p>
          </div>
        )}
        {planting && squares && !footprint && <PlantCountField gardenId={gardenId} bed={bed} planting={planting} plant={plant} cellX={cell.cellX} cellY={cell.cellY} onCount={onCount && ((n) => onCount(planting.id, n))} onSplitSquare={onSplitSquare} />}
        <Input
          label={t("planner.variety")}
          value={cell.variety ?? ""}
          onChange={(e) => onUpdate({ variety: e.target.value || undefined })}
          placeholder={varietyPlaceholder(t, cell.plantId)}
          maxLength={LIMITS.variety}
        />
        <DatePicker
          label={t("planner.plantedDate")}
          value={cell.plantedDate ?? ""}
          onChange={(e) => onUpdate({ plantedDate: e.target.value || undefined })}
        />
        <Textarea label={t("harvest.notes")} optional placeholder={t("common.notesPlaceholder")} rows={notesRows} maxLength={LIMITS.notes} className="field-sizing-content min-h-[calc(2lh+1.5rem)] max-h-[calc(8lh+1.5rem)]" value={cell.notes ?? ""} onChange={(e) => onUpdate({ notes: e.target.value || undefined })} />
      </div>

      {timeline}

      <details className="group rounded-lg border border-gray-200 dark:border-white/10">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-3 text-sm font-medium text-gray-800 dark:text-gray-200">
          {t("planner.plantFacts")}
          <ChevronDown size={16} aria-hidden="true" className="text-gray-500 transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-gray-200 p-3 dark:border-white/10">
          <PlantInfoPanel plant={plant} frostProtectionWeeks={frostProtectionWeeks} perSquare={perSquare} />
        </div>
      </details>

      <div className="border-t border-gray-100 pt-3 dark:border-white/5">
        <Button variant="danger-ghost" size="sm" onClick={() => onRemove(cell)}>
          <Trash2 size={16} aria-hidden="true" />
          {t("planner.removePlant")}
        </Button>
      </div>
      </>}
    </section>
  );
}
