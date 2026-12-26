import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus, Scissors, TriangleAlert } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { bedCellCm, defaultPerSquare, GRID_LIMITS, plantsInPlanting, plantsPerKey } from "@/lib/plantCounts";
import { densityIssue } from "@/lib/placementValidation";
import { Input } from "@/components/ui/Input";
import { IconButton } from "@/components/ui/IconButton";
import { Button } from "@/components/ui/Button";
import { LABEL_CLASS } from "@/components/ui/Field";
import { cn } from "@/lib/cn";

interface Props {
  gardenId: string;
  bed: Bed;
  planting: Planting;
  plant: Plant;
  /** The inspected square, for "This square only". */
  cellX: number;
  cellY: number;
  /** "This square only": the planner's, with an undo step; default: splitCell (no undo step: the planner always passes it). */
  onSplitSquare?: () => void;
  /** Writes the planting's plants (the planner's, with an undo step); default: updatePlanting (no undo step: the planner always passes it). */
  onCount?: (plants: number) => void;
}

/** A whole number ≥ 1 from the field, or null. */
function parseCount(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= 1 ? n : null;
}

/**
 * The plant count of a square-bed planting (design plant-counts §7.2):
 *  - a whole density (the default, and everything this field writes):
 *    "Plants per square" between − and +, the crop's default as the hint;
 *  - an uneven density (after a split, from a link or another device):
 *    "Plants in this planting" with the per-square value as a caption, and a
 *    "Per square" button that rounds it to a whole number.
 * Every change applies to the whole planting; "This square only" splits the
 * inspected square off first.
 */
export function PlantCountField({ gardenId, bed, planting, plant, cellX, cellY, onSplitSquare, onCount }: Props) {
  const { t } = useTranslation();
  const { formatNumber } = useFormat();
  const getPlantName = usePlantName();
  const { updatePlanting, splitCell, gridCellSizeCm } = useStore(useShallow((s) => ({
    updatePlanting: s.updatePlanting, splitCell: s.splitCell, gridCellSizeCm: s.gridCellSizeCm,
  })));
  const hintId = useId();
  const fieldId = useId();
  const errorId = useId();

  const keys = planting.cells.length;
  const perSquare = plantsPerKey(planting, plant, bed, gridCellSizeCm);
  const whole = Number.isInteger(perSquare) && perSquare >= 1;
  const total = plantsInPlanting(planting, plant, bed, gridCellSizeCm);
  const fallback = defaultPerSquare(plant, bedCellCm(bed, gridCellSizeCm));
  // The field shows plants per square (whole) or the planting's total (uneven); its unit is `step` plants.
  const value = whole ? perSquare : total;
  const step = whole ? keys : 1;
  // Per square: a sane ceiling; a total keeps the store's cap.
  const max = whole
    ? Math.max(1, Math.min(GRID_LIMITS.perSquareMax, Math.floor(GRID_LIMITS.countPlants / step)))
    : GRID_LIMITS.countPlants;

  // What was typed; re-read when the stored value changes from elsewhere (−/+, another square, sync).
  const [text, setText] = useState(String(value));
  const [seen, setSeen] = useState(value);
  // Left once: from then on an empty field counts as invalid too.
  const [blurred, setBlurred] = useState(false);
  if (seen !== value) {
    setSeen(value);
    setText(String(value));
    setBlurred(false);
  }

  const write = (n: number) => {
    const plants = Math.min(max, Math.max(1, n)) * step;
    if (onCount) onCount(plants);
    else updatePlanting(gardenId, bed.id, planting.id, { count: plants });
  };
  const onText = (next: string) => {
    setText(next);
    const n = parseCount(next);
    if (n !== null && n <= max && n !== value) write(n);
  };
  // A typed value that cannot be written stays visible with the range, never silently replaced.
  const typed = parseCount(text);
  // An empty field is someone typing, not yet an error; after leaving it, it is.
  const invalid = (text.trim() !== "" || blurred) && (typed === null || typed > max);
  const dense = densityIssue(planting, plant, bed, gridCellSizeCm);
  const name = getPlantName(plant.id);

  return (
    <div className="space-y-2">
      {/* The label spans the stepper, so − and + read as part of the field. */}
      <div>
        <label htmlFor={fieldId} className={LABEL_CLASS}>{whole ? t("planner.perSquareField") : t("planner.plantsInPlanting")}</label>
        <div className="flex items-center gap-2">
          <IconButton icon={Minus} label={t("planner.countLess")} onClick={() => write(value - 1)} disabled={value <= 1} className="border border-gray-200 dark:border-white/10" />
          <Input
            id={fieldId}
            wrapperClassName="min-w-0 flex-1"
            className={cn("text-center tabular-nums", invalid && "border-danger! focus:border-danger! focus:ring-danger/30!")}
            inputMode="numeric"
            value={text}
            onChange={(e) => onText(e.target.value)}
            onBlur={() => setBlurred(true)}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${errorId} ${hintId}` : hintId}
          />
          <IconButton icon={Plus} label={t("planner.countMore")} onClick={() => write(value + 1)} disabled={value >= max} className="border border-gray-200 dark:border-white/10" />
        </div>
        {invalid && (
          <p id={errorId} className="mt-1 text-xs font-medium text-danger">
            {t("planner.countRange", { max: formatNumber(max) })}
          </p>
        )}
      </div>
      <div id={hintId} className="space-y-1 text-xs text-gray-500 dark:text-gray-400">
        {!whole && <p>{t("planner.perSquareCaption", { perSquare: formatNumber(perSquare, { maximumFractionDigits: 1 }) })}</p>}
        <p>{t("planner.perSquareDefault", { plant: name, perSquare: formatNumber(fallback) })}</p>
        {keys > 1 && <p>{t("planner.countAppliesTo", { count: keys })}</p>}
      </div>
      {(!whole || keys > 1) && (
        <div className="flex flex-wrap gap-2">
          {!whole && (
            <Button size="sm" variant="secondary" onClick={() => write(Math.max(1, Math.round(perSquare)) * keys)}>
              {t("planner.perSquareButton")}
            </Button>
          )}
          {keys > 1 && (
            <Button size="sm" variant="ghost" onClick={() => (onSplitSquare ? onSplitSquare() : splitCell(gardenId, bed.id, cellX, cellY))}>
              <Scissors size={16} aria-hidden="true" />
              {t("planner.squareOnly")}
            </Button>
          )}
        </div>
      )}
      {dense && (
        <p role="note" className="flex gap-2 rounded-lg bg-warning/10 p-2.5 text-xs text-warning dark:bg-warning/15">
          <TriangleAlert size={14} aria-hidden="true" className="mt-px shrink-0" />
          {t(dense.messageKey, { plant: name, perSquare: formatNumber(dense.perSquare, { maximumFractionDigits: 1 }) })}
        </p>
      )}
    </div>
  );
}
