import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, CalendarDays, Layers, Sprout, TriangleAlert } from "lucide-react";
import type { Bed, Planting } from "@/types/garden";
import { actsWhole, occupantsOf } from "@/lib/lifecycle";
import { isIsoDay } from "@/lib/plantings";
import { findPlanting } from "@/lib/layers";
import { intercropLayerFull } from "@/lib/intercropMarks";
import { bedLayout } from "@/lib/plantCounts";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { DatePicker } from "@/components/ui/DatePicker";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LABEL_CLASS } from "@/components/ui/Field";

/** "intercrop": the day a new intercrop on `planting` went in, or is planned for (design intercropping §8.1). */
export type PlantingDateMode = "promote" | "clear" | "intercrop";

interface Props {
  mode: PlantingDateMode;
  /** The plan to mark planted, the growing crop to clear, or (intercrop) the main planting the intercrop goes on. */
  planting: Planting;
  /** Intercrop mode: the crop being added. */
  intercropPlantId?: string;
  /** Intercrop mode: start as a plan on this day (a month view, a planned main crop); absent = in the ground today. */
  planFrom?: string;
  /** The stored bed the planting belongs to. */
  bed: Bed;
  /** The inspected cell: offers "only this cell" when the block has more. */
  cellKey: string;
  /** Today as an ISO day (useToday): the default and the latest allowed day. */
  todayIso: string;
  /** `planned`: intercrop mode only, the new intercrop is a plan for `date`. */
  onConfirm: (date: string, keys: string[] | undefined, planned?: boolean) => void;
  onClose: () => void;
}

/**
 * The day a plan went into the bed ("Mark planted") or a crop left it
 * ("Clear"), design §4.4: the date defaults to today and cannot lie after
 * it; a block can be handled whole or only the inspected cell. Marking
 * planted on cells where a crop still grows names that crop, and the
 * confirm button says it is cleared on the same day.
 *
 * Intercrop mode (design intercropping §8.1): the day a new intercrop on the
 * main planting went in (up to today) or is planned for (from today), on the
 * whole main planting or only the inspected cell (free beds: always the whole
 * planting, §8.2); a growing intercrop on a cell that already holds three is
 * refused with the reason, a plan is not capped.
 */
export function PlantingDateDialog({ mode, planting, bed, cellKey, todayIso, onConfirm, onClose, intercropPlantId, planFrom }: Props) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const intercrop = mode === "intercrop";
  const [planned, setPlanned] = useState(intercrop && planFrom !== undefined);
  const [date, setDate] = useState(intercrop && planFrom !== undefined && planFrom > todayIso ? planFrom : todayIso);
  const [onlyCell, setOnlyCell] = useState(false);
  // Free beds act on whole plantings: an intercrop goes over the main planting's rectangle, never on one 10 cm cell
  // (design intercropping §8.2). One plant across squares is promoted and cleared whole (plant-counts §7.2); an
  // intercrop may still go on one of its squares.
  const block = planting.cells.length > 1 && planting.cells.includes(cellKey) && !(intercrop && bedLayout(bed) === "free")
    && !(!intercrop && actsWhole(bed, planting));
  const keys = block && onlyCell ? [cellKey] : undefined;
  // A crop cannot leave the bed before it went in; a plan cannot lie in the past.
  const minDate = mode === "clear" ? (planting.plantedDate ?? planting.plannedDate) : intercrop && planned ? todayIso : undefined;
  const maxDate = intercrop && planned ? undefined : todayIso;
  // At most LIMITS.intercropsPerKey growing intercrops on a key (design intercropping §10); plans are not capped.
  const layerFull = intercrop && !planned && intercropLayerFull(bed, keys ?? planting.cells);

  // An intercrop shares its keys on purpose: promoting it clears nothing (design intercropping §4).
  const occupants = mode === "promote" && findPlanting(bed, planting.id)?.layer !== "intercrop" ? occupantsOf(bed.plantings, keys ?? planting.cells, planting.id, bed) : [];
  const crops = occupants.map((o) => t("planner.life.cropCells", { crop: getPlantName(o.planting.plantId), count: o.keys.length })).join(", ");

  const error = !isIsoDay(date)
    ? t("planner.life.dateRequired")
    : maxDate && date > maxDate
      ? t("planner.life.dateFuture")
      : minDate && date < minDate
        ? t(intercrop ? "planner.intercrop.datePast" : "planner.life.dateBeforePlanted")
        : null;

  const name = cropLabel(getPlantName(planting.plantId), planting.variety);
  const squares = bedLayout(bed) === "squares";
  const confirmLabel = intercrop
    ? t("planner.intercrop.add")
    : mode === "clear"
      ? t("planner.life.clear")
      : occupants.length > 0 ? t("planner.life.clearAndPlant") : t("planner.life.promote");
  const title = intercrop ? t("planner.intercrop.addTitle", { plant: getPlantName(planting.plantId) }) : mode === "promote" ? t("planner.life.promote") : t("planner.life.clear");
  const description = intercrop && intercropPlantId ? `${getPlantName(intercropPlantId)} · ${bed.name}` : `${name} · ${bed.name}`;

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!!error || layerFull} onClick={() => onConfirm(date, keys, intercrop ? planned : undefined)}>
            {intercrop ? <Layers size={16} aria-hidden="true" /> : mode === "promote" ? <Sprout size={16} aria-hidden="true" /> : <Archive size={16} aria-hidden="true" />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {mode === "clear" && <p className="text-sm text-gray-600 dark:text-gray-300">{t("planner.life.clearExplain")}</p>}
        {intercrop && (
          <div>
            <p aria-hidden="true" className={LABEL_CLASS}>{t("planner.intercrop.when")}</p>
            <SegmentedControl
              label={t("planner.intercrop.when")}
              fullWidth
              autofocusField
              value={planned ? "planned" : "growing"}
              onChange={(v) => {
                const plan = v === "planned";
                setPlanned(plan);
                // Keep a valid day: back to today when the chosen one no longer fits.
                if (plan ? date < todayIso : date > todayIso) setDate(todayIso);
              }}
              options={[
                { value: "growing", label: t("planner.intercrop.growingNow"), icon: Sprout },
                { value: "planned", label: t("planner.intercrop.planLater"), icon: CalendarDays },
              ]}
            />
          </div>
        )}
        <DatePicker
          label={intercrop ? t(planned ? "planner.intercrop.plannedFor" : "planner.life.plantedOn") : mode === "promote" ? t("planner.life.plantedOn") : t("planner.life.clearedOn")}
          value={date}
          max={maxDate}
          min={minDate}
          onChange={(e) => setDate(e.target.value)}
          error={error}
        />
        {block && (
          <Checkbox
            label={t(intercrop ? (squares ? "planner.intercrop.onlyThisSquare" : "planner.intercrop.onlyThisCell") : "planner.plan.onlyThisCell")}
            description={intercrop
              ? t(squares ? "planner.intercrop.wholePlantingSquares" : "planner.intercrop.wholePlanting", { count: planting.cells.length, plant: getPlantName(planting.plantId) })
              : t("planner.plan.wholeBlock", { count: planting.cells.length })}
            checked={onlyCell}
            onChange={(e) => setOnlyCell(e.target.checked)}
          />
        )}
        {layerFull && (
          <div role="note" className="flex gap-2 rounded-lg bg-warning/10 p-3 text-sm text-warning dark:bg-warning/15">
            <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
            <p>{t(block && !onlyCell ? "planner.intercrop.layerFullBlock" : "planner.intercrop.layerFull")}</p>
          </div>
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
