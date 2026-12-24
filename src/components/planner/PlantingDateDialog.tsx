import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, Sprout, TriangleAlert } from "lucide-react";
import type { Bed, Planting } from "@/types/garden";
import { occupantsOf } from "@/lib/lifecycle";
import { isIsoDay } from "@/lib/plantings";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { DatePicker } from "@/components/ui/DatePicker";

export type PlantingDateMode = "promote" | "clear";

interface Props {
  mode: PlantingDateMode;
  /** The plan to mark planted, or the growing crop to clear. */
  planting: Planting;
  /** The stored bed the planting belongs to. */
  bed: Bed;
  /** The inspected cell: offers "only this cell" when the block has more. */
  cellKey: string;
  /** Today as an ISO day (useToday): the default and the latest allowed day. */
  todayIso: string;
  onConfirm: (date: string, keys: string[] | undefined) => void;
  onClose: () => void;
}

/**
 * The day a plan went into the bed ("Mark planted") or a crop left it
 * ("Clear"), design §4.4: the date defaults to today and cannot lie after
 * it; a block can be handled whole or only the inspected cell. Marking
 * planted on cells where a crop still grows names that crop, and the
 * confirm button says it is cleared on the same day.
 */
export function PlantingDateDialog({ mode, planting, bed, cellKey, todayIso, onConfirm, onClose }: Props) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const [date, setDate] = useState(todayIso);
  const [onlyCell, setOnlyCell] = useState(false);
  const block = planting.cells.length > 1 && planting.cells.includes(cellKey);
  const keys = block && onlyCell ? [cellKey] : undefined;
  // A crop cannot leave the bed before it went in.
  const minDate = mode === "clear" ? (planting.plantedDate ?? planting.plannedDate) : undefined;

  const occupants = mode === "promote" ? occupantsOf(bed.plantings, keys ?? planting.cells, planting.id) : [];
  const crops = occupants.map((o) => t("planner.life.cropCells", { crop: getPlantName(o.planting.plantId), count: o.keys.length })).join(", ");

  const error = !isIsoDay(date)
    ? t("planner.life.dateRequired")
    : date > todayIso
      ? t("planner.life.dateFuture")
      : minDate && date < minDate
        ? t("planner.life.dateBeforePlanted")
        : null;

  const name = cropLabel(getPlantName(planting.plantId), planting.variety);
  const confirmLabel = mode === "clear"
    ? t("planner.life.clear")
    : occupants.length > 0 ? t("planner.life.clearAndPlant") : t("planner.life.promote");

  return (
    <Modal
      open
      onClose={onClose}
      title={mode === "promote" ? t("planner.life.promote") : t("planner.life.clear")}
      description={`${name} · ${bed.name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!!error} onClick={() => onConfirm(date, keys)}>
            {mode === "promote" ? <Sprout size={16} aria-hidden="true" /> : <Archive size={16} aria-hidden="true" />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {mode === "clear" && <p className="text-sm text-gray-600 dark:text-gray-300">{t("planner.life.clearExplain")}</p>}
        <DatePicker
          label={mode === "promote" ? t("planner.life.plantedOn") : t("planner.life.clearedOn")}
          value={date}
          max={todayIso}
          min={minDate}
          onChange={(e) => setDate(e.target.value)}
          error={error}
        />
        {block && (
          <Checkbox
            label={t("planner.plan.onlyThisCell")}
            description={t("planner.plan.wholeBlock", { count: planting.cells.length })}
            checked={onlyCell}
            onChange={(e) => setOnlyCell(e.target.checked)}
          />
        )}
        {occupants.length > 0 && (
          <div role="note" className="flex gap-2 rounded-lg bg-warning/10 p-3 text-sm text-warning dark:bg-warning/15">
            <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
            <p>{t("planner.life.occupantsNotice", { crops })}</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
