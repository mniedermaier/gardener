import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Archive, ArrowLeft, Eraser, Layers, Sprout, Trash2, X } from "lucide-react";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { IntercropMark } from "@/lib/intercropMarks";
import { LIMITS } from "@/lib/plantings";
import { bedLayout } from "@/lib/plantCounts";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { useFormat } from "@/hooks/useFormat";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Input } from "@/components/ui/Input";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { Textarea } from "@/components/ui/Textarea";
import { cn } from "@/lib/cn";
import { varietyPlaceholder } from "@/data/varietyExamples";
import { PLANTING_STATUS } from "./plantingStatus";
import { PlantCountField } from "./PlantCountField";
import { PlantingDateDialog, type PlantingDateMode } from "./PlantingDateDialog";
import { usePlantingSize } from "./usePlantingSize";

/** Focus goes to `el` when the element that had it went away with the previous inspector content (focus on body). */
function useFocusWhenOrphaned(ref: React.RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    if (!active) return;
    const current = document.activeElement;
    if (!current || current === document.body) ref.current?.focus();
  }, [ref, active]);
}

/** "since 1 May" for a growing intercrop, "from 20 May" for a plan, nothing else. */
function useDateText() {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  return (p: Planting, status: IntercropMark["status"]) =>
    status === "planned" || status === "overdue"
      ? (p.plannedDate ? t("planner.plan.from", { date: formatDate(p.plannedDate, "short") }) : null)
      : status === "growing" && p.plantedDate ? t("planner.plan.since", { date: formatDate(p.plantedDate, "short") }) : null;
}

interface SectionProps {
  /** The intercrops on the inspected key, as the viewed time shows them. */
  marks: IntercropMark[];
  plantMap: Map<string, Plant>;
  /** The main planting an intercrop can be added on (growing or planned, not in a past month); absent = no add button. */
  host?: Planting;
  /** The inspected key already holds LIMITS.intercropsPerKey growing intercrops. */
  layerFull: boolean;
  onSelect: (id: string) => void;
  onAdd?: () => void;
  /** Row to focus when the section mounts with focus lost (coming back from that intercrop, or after adding it). */
  focusId?: string | null;
  /** Mobile peek: the rows only, no add button (it is in the full sheet, as the edit fields are). */
  compact?: boolean;
}

/**
 * "Intercrops here" in the inspector of a cell (design intercropping §8.1): one
 * 44 px row per intercrop on the cell (icon, name, date, status) that selects
 * it, and "Add intercrop" on the cell's main crop, disabled with the reason when
 * the cell already holds three growing intercrops.
 */
export function IntercropSection({ marks, plantMap, host, layerFull, onSelect, onAdd, focusId = null, compact = false }: SectionProps) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const dateText = useDateText();
  const headingId = useId();
  const reasonId = useId();
  const focusRef = useRef<HTMLButtonElement>(null);
  useFocusWhenOrphaned(focusRef, !!focusId);
  const showAdd = !compact && !!host && !!onAdd;
  if (marks.length === 0 && !showAdd) return null;

  return (
    <section aria-labelledby={headingId} data-intercrops-here className="space-y-2">
      <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
        <Layers size={16} aria-hidden="true" className="text-gray-500 dark:text-gray-400" />
        {t("planner.intercrop.listTitle")}
      </h3>
      {marks.length > 0 && (
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-white/5 dark:border-white/10">
          {marks.map(({ planting: p, status }) => {
            const { tone, icon } = PLANTING_STATUS[status];
            const plant = plantMap.get(p.plantId);
            const date = dateText(p, status);
            return (
              <li key={p.id}>
                <button
                  ref={p.id === focusId ? focusRef : undefined}
                  type="button"
                  onClick={() => onSelect(p.id)}
                  className="flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-gray-50 dark:hover:bg-white/5"
                >
                  <span className={cn("flex", status !== "growing" && "opacity-60")}>
                    <PlantIconDisplay plantId={p.plantId} emoji={plant?.icon ?? ""} size={22} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-gray-900 dark:text-gray-100">{cropLabel(getPlantName(p.plantId), p.variety)}</span>
                    {date && <span className="block text-xs text-gray-500 dark:text-gray-400">{date}</span>}
                  </span>
                  <Badge tone={tone} icon={icon}>{t(`planner.plan.status.${status}`)}</Badge>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {showAdd && (
        <div>
          <Button variant="secondary" size="sm" className="w-full" onClick={onAdd} disabled={layerFull} aria-describedby={layerFull ? reasonId : undefined}>
            <Layers size={16} aria-hidden="true" />
            {t("planner.intercrop.add")}
          </Button>
          {layerFull && <p id={reasonId} className="mt-1 text-xs text-gray-600 dark:text-gray-300">{t("planner.intercrop.layerFull")}</p>}
        </div>
      )}
    </section>
  );
}

interface InspectorProps {
  gardenId: string;
  /** The stored bed. */
  bed: Bed;
  planting: Planting;
  plant?: Plant;
  /** The inspected cell (one of the intercrop's keys). */
  cellX: number;
  cellY: number;
  status: IntercropMark["status"];
  todayIso: string;
  /** A past month: history, no actions. */
  readOnly: boolean;
  onBack: () => void;
  onClose: () => void;
  onPromote: (planting: Planting, date: string, keys: string[] | undefined) => void;
  onClear: (planting: Planting, date: string, keys: string[] | undefined) => void;
  onRemoveFromCell: (planting: Planting) => void;
  onDelete: (planting: Planting) => void;
  onUpdate: (fields: { variety?: string; notes?: string }) => void;
  /** Square beds: "This square only" in the plant count splits the inspected square off the intercrop. */
  onSplitSquare: (planting: Planting) => void;
  /** Square beds: the intercrop's plants, written by the planner with an undo step. */
  onCount?: (plantingId: string, plants: number) => void;
  /** In the mobile sheet the sheet header already names the plant. */
  hideHeader?: boolean;
  /** Mobile peek: status, back and the actions only. */
  compact?: boolean;
  /**
   * Free beds (design intercropping §8.2): position, size and plants of the intercrop (FreePlantingEditor),
   * edited like any planting there; "Remove from this cell" is not offered (a cell is a few centimetres).
   */
  freeEditor?: ReactNode;
}

/**
 * The inspector of a selected intercrop (design intercropping §8.1): the same
 * inspector with an "Intercrop" label and "Back to main crop"; its cells carry
 * an inset sky ring in the grid. Mark planted / Clear go through the date
 * dialog, "Remove from this cell" splits the cell off and removes it, Delete
 * removes the intercrop (both undoable).
 */
export function IntercropInspector({
  gardenId, bed, planting, plant, cellX, cellY, status, todayIso, readOnly, onBack, onClose, onPromote, onClear, onRemoveFromCell, onDelete, onUpdate,
  onSplitSquare, onCount, hideHeader = false, compact = false, freeEditor,
}: InspectorProps) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const dateText = useDateText();
  const [dialog, setDialog] = useState<PlantingDateMode | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  useFocusWhenOrphaned(backRef);
  const name = getPlantName(planting.plantId);
  const plantingSize = usePlantingSize();
  const squares = bedLayout(bed) === "squares";
  const free = bedLayout(bed) === "free";
  // A free bed's planting is told by its size, a grid bed's by its cell.
  const position = free ? plantingSize(planting, bed) : t(squares ? "planner.squarePosition" : "planner.cellPosition", { row: cellY + 1, col: cellX + 1 });
  const { tone, icon } = PLANTING_STATUS[status];
  const date = dateText(planting, status);
  const live = !readOnly && (planting.status === "growing" || planting.status === "planned");
  const key = `${cellX}-${cellY}`;

  return (
    <section aria-label={t("planner.intercrop.inspectorLabel", { name })} data-intercrop-inspector className={compact ? "space-y-3" : "space-y-4"}>
      {!hideHeader && (
        <div className="flex items-start gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl" style={{ backgroundColor: (plant?.color ?? "#888888") + "22" }}>
            <PlantIconDisplay plantId={planting.plantId} emoji={plant?.icon ?? ""} size={28} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-gray-900 dark:text-gray-100">
              {name}
              {planting.variety && <span className="font-normal text-gray-500 dark:text-gray-400"> · {planting.variety}</span>}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">{bed.name} · {position}</p>
          </div>
          <IconButton icon={X} label={t("planner.closeInspector")} onClick={onClose} className="-mt-1 -mr-1" />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="info" icon={Layers}>{t("planner.intercrop.label")}</Badge>
        <Badge tone={tone} icon={icon}>{t(`planner.plan.status.${status}`)}</Badge>
        {date && <span className="text-xs text-gray-500 dark:text-gray-400">{date}</span>}
      </div>

      <button
        ref={backRef}
        type="button"
        onClick={onBack}
        className="-ml-1 flex min-h-11 items-center gap-2 rounded-lg px-1 text-sm font-medium text-garden-700 hover:underline focus-visible:outline-2 focus-visible:outline-focus dark:text-garden-300"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        {t("planner.intercrop.backToMain")}
      </button>

      {live && (
        <div className="grid grid-cols-2 gap-2">
          {planting.status === "planned" ? (
            <Button variant="secondary" size="sm" onClick={() => setDialog("promote")}>
              <Sprout size={16} className="shrink-0" aria-hidden="true" />
              {t("planner.life.promoteMore")}
            </Button>
          ) : (
            <Button variant="secondary" size="sm" onClick={() => setDialog("clear")}>
              <Archive size={16} className="shrink-0" aria-hidden="true" />
              {t("planner.life.clearMore")}
            </Button>
          )}
          {planting.cells.length > 1 && !free && (
            <Button variant="secondary" size="sm" onClick={() => onRemoveFromCell(planting)}>
              <Eraser size={16} className="shrink-0" aria-hidden="true" />
              {t(squares ? "planner.intercrop.removeFromSquare" : "planner.intercrop.removeFromCell")}
            </Button>
          )}
        </div>
      )}

      {live && !compact && (
        <div key={planting.id} className="space-y-3">
          {/* Each crop has its own number of plants (design intercropping §6): square beds count intercrops too. */}
          {squares && plant && (
            <PlantCountField gardenId={gardenId} bed={bed} planting={planting} plant={plant} cellX={cellX} cellY={cellY} onSplitSquare={() => onSplitSquare(planting)} onCount={onCount && ((n) => onCount(planting.id, n))} />
          )}
          {freeEditor}
          <Input
            label={t("planner.variety")}
            value={planting.variety ?? ""}
            onChange={(e) => onUpdate({ variety: e.target.value || undefined })}
            placeholder={varietyPlaceholder(t, planting.plantId)}
            maxLength={LIMITS.variety}
          />
          <Textarea
            label={t("harvest.notes")}
            optional
            placeholder={t("common.notesPlaceholder")}
            rows={planting.notes ? 5 : 2}
            maxLength={LIMITS.notes}
            className="field-sizing-content min-h-[calc(2lh+1.5rem)] max-h-[calc(8lh+1.5rem)]"
            value={planting.notes ?? ""}
            onChange={(e) => onUpdate({ notes: e.target.value || undefined })}
          />
        </div>
      )}

      {live && !compact && (
        <div className="border-t border-gray-100 pt-3 dark:border-white/5">
          <Button variant="danger-ghost" size="sm" onClick={() => onDelete(planting)}>
            <Trash2 size={16} className="shrink-0" aria-hidden="true" />
            {t("planner.intercrop.delete")}
          </Button>
        </div>
      )}

      {dialog && (
        <PlantingDateDialog
          mode={dialog}
          planting={planting}
          bed={bed}
          cellKey={key}
          todayIso={todayIso}
          onClose={() => setDialog(null)}
          onConfirm={(day, keys) => {
            setDialog(null);
            if (dialog === "promote") onPromote(planting, day, keys);
            else onClear(planting, day, keys);
          }}
        />
      )}
    </section>
  );
}

interface PaletteHeaderProps {
  /** The main crop the intercrop goes on. */
  hostPlantId: string;
  onCancel: () => void;
  /** Desktop pane: a heading with the hint; sheet: the sheet header names it, so only the cancel row. */
  variant: "desktop" | "sheet";
}

/** The palette's header in intercrop mode: "Intercrop on Corn", what to do, and Cancel back to the inspector. */
export function IntercropPaletteHeader({ hostPlantId, onCancel, variant }: PaletteHeaderProps) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useFocusWhenOrphaned(headingRef);
  return (
    <div data-intercrop-palette className={cn("mb-3 flex gap-2", variant === "desktop" ? "items-start" : "items-center")}>
      <div className="min-w-0 flex-1">
        {/* The sheet's handle row already shows this title: there the heading stays only as the focus target. */}
        <h2 ref={headingRef} tabIndex={-1} className={variant === "desktop" ? "text-base font-semibold text-gray-900 focus:outline-none dark:text-gray-100" : "sr-only"}>
          {t("planner.intercrop.addTitle", { plant: getPlantName(hostPlantId) })}
        </h2>
        <p className={cn("text-xs text-gray-500 dark:text-gray-400", variant === "desktop" && "mt-0.5")}>{t("planner.intercrop.pickHint")}</p>
      </div>
      <Button variant="ghost" size="sm" onClick={onCancel} className="shrink-0">
        {t("common.cancel")}
      </Button>
    </div>
  );
}
