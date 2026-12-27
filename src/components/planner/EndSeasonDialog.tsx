import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CalendarCheck, CalendarPlus, Undo2 } from "lucide-react";
import { format, startOfDay } from "date-fns";
import type { Garden, Planting } from "@/types/garden";
import { defaultEndSeasonIds, endSeasonItems, type EndSeasonItem } from "@/lib/lifecycle";
import { seasonOf, type OccupancyCtx } from "@/lib/occupancy";
import { isHarvested } from "@/lib/season";
import { isIsoDay } from "@/lib/plantings";
import { useFormat } from "@/hooks/useFormat";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { DatePicker } from "@/components/ui/DatePicker";
import { usePlantingSize } from "./usePlantingSize";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";

interface Props {
  garden: Garden;
  ctx: OccupancyCtx;
  onClose: () => void;
  /** The growing plantings to clear and the day; the caller ends the season and offers undo. */
  onConfirm: (clearIds: string[], date: string) => void;
  /**
   * A crop entered with a future planting day back into a plan (it is never
   * cleared here). Returns the undo, which the dialog offers inline on the
   * row (a toast would be unreachable behind the modal); null if nothing changed.
   */
  onTurnIntoPlan: (bedId: string, planting: Planting) => (() => void) | null;
}

/** Crops the dialog never clears: perennials, and crops entered with a future planting day. */
const fixed = (item: EndSeasonItem) => item.kind === "perennial" || item.kind === "future";

/**
 * End of season (design §4.4), replacing "Archive season": every growing crop
 * of the garden, bed by bed, with what happens to it. Finished crops are
 * cleared into history (preselected), crops still being harvested stay
 * unless chosen, perennials always stay, and crops entered with a future
 * planting day stay too, with "Turn into plan" next to them. The summary
 * above the list says how many go and how many stay. The title names the
 * season of today (seasonOf), not the stored garden.season.
 */
export function EndSeasonDialog({ garden, ctx, onClose, onConfirm, onTurnIntoPlan }: Props) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const plantingSize = usePlantingSize();
  const todayIso = format(startOfDay(ctx.today), "yyyy-MM-dd");
  const items = useMemo(() => endSeasonItems(garden, ctx), [garden, ctx]);
  // Rows turned into a plan stay in place with an inline Undo until the dialog closes.
  const [turned, setTurned] = useState<Map<string, { item: EndSeasonItem; undo: () => void }>>(() => new Map());
  const [order] = useState(() => items.map((i) => i.planting.id));
  // After turning or undoing, focus stays on the row: its new action button (Undo, or Turn into plan again).
  const focusId = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusId.current) return;
    listRef.current?.querySelector<HTMLElement>(`[data-row-action="${CSS.escape(focusId.current)}"]`)?.focus();
    focusId.current = null;
  });
  const rows = useMemo(() => {
    const live = new Map(items.map((i) => [i.planting.id, i]));
    const out: Array<{ item: EndSeasonItem; turned: boolean }> = [];
    for (const id of order) {
      const done = turned.get(id);
      if (done && !live.has(id)) out.push({ item: done.item, turned: true });
      else if (live.has(id)) out.push({ item: live.get(id)!, turned: false });
    }
    for (const i of items) if (!order.includes(i.planting.id)) out.push({ item: i, turned: false });
    return out;
  }, [items, order, turned]);
  const turnIntoPlan = (item: EndSeasonItem) => {
    const undo = onTurnIntoPlan(item.bedId, item.planting);
    if (!undo) return;
    focusId.current = item.planting.id;
    setTurned((prev) => new Map(prev).set(item.planting.id, { item, undo }));
  };
  const undoTurn = (id: string) => {
    turned.get(id)?.undo();
    focusId.current = id;
    setTurned((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  };
  const [selected, setSelected] = useState<Set<string>>(() => new Set(defaultEndSeasonIds(items)));
  const [date, setDate] = useState(todayIso);
  const dateError = !isIsoDay(date) ? t("planner.life.dateRequired") : date > todayIso ? t("planner.life.dateFuture") : null;

  const byBed = useMemo(() => {
    const groups: Array<{ bedId: string; bedName: string; rows: typeof rows }> = [];
    for (const row of rows) {
      const group = groups.find((g) => g.bedId === row.item.bedId);
      if (group) group.rows.push(row);
      else groups.push({ bedId: row.item.bedId, bedName: row.item.bedName, rows: [row] });
    }
    return groups;
  }, [rows]);

  const clearIds = items.filter((i) => !fixed(i) && selected.has(i.planting.id)).map((i) => i.planting.id);
  const kept = items.length - clearIds.length;
  const toggle = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  const reason = (item: EndSeasonItem) => {
    const bed = garden.beds.find((b) => b.id === item.bedId);
    const cells = bed ? plantingSize(item.planting, bed) : t("season.cells", { count: item.planting.cells.length });
    if (item.kind === "perennial") return `${cells} · ${t("season.keepPerennial")}`;
    if (item.kind === "future") return `${cells} · ${t("season.keepFuture", { date: formatDate(item.planting.plantedDate!, "short") })}`;
    // Bedding flowers are never harvested (lib/season isHarvested): neutral wording.
    const plant = ctx.plantMap.get(item.planting.plantId);
    const harvested = !plant || isHarvested(plant);
    if (item.kind === "open" && item.harvestEnd) return `${cells} · ${t(harvested ? "season.harvestOpenUntil" : "season.inBedUntil", { date: formatDate(item.harvestEnd, "short") })}`;
    return `${cells} · ${t(harvested ? "season.harvestDone" : "season.seasonOver")}`;
  };

  return (
    <Modal
      open
      size="lg"
      onClose={onClose}
      title={t("season.endTitle", { year: seasonOf(ctx.today, ctx.locationLat) })}
      description={t("season.endDescription")}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!!dateError} onClick={() => onConfirm(clearIds, date)}>
            <CalendarCheck size={16} aria-hidden="true" />
            {t("season.endConfirm")}
          </Button>
        </>
      }
    >
      <div ref={listRef} className="space-y-4">
        <p aria-live="polite" className="text-sm font-medium text-gray-900 dark:text-gray-100" data-end-season-summary>
          {t("season.endSummaryClear", { count: clearIds.length })} · {t("season.endSummaryKeep", { count: kept })}
        </p>
        <DatePicker label={t("planner.life.clearedOn")} value={date} max={todayIso} onChange={(e) => setDate(e.target.value)} error={dateError} />
        {byBed.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">{t("season.endNothing")}</p>
        ) : (
          byBed.map((group) => (
            <fieldset key={group.bedId} className="rounded-lg border border-gray-200 px-3 pb-1 dark:border-white/10">
              <legend className="px-1 text-xs font-semibold text-gray-600 dark:text-gray-400">{group.bedName}</legend>
              {group.rows.map(({ item, turned: isTurned }) => {
                const crop = cropLabel(getPlantName(item.planting.plantId), item.planting.variety);
                if (isTurned) {
                  return (
                    <div key={item.planting.id} className="flex min-h-11 items-center gap-2" data-turned-row>
                      <span className="flex shrink-0" aria-hidden="true">
                        <PlantIconDisplay plantId={item.planting.plantId} emoji={ctx.plantMap.get(item.planting.plantId)?.icon ?? ""} size={20} />
                      </span>
                      <p role="status" className="min-w-0 flex-1 text-sm text-gray-700 dark:text-gray-300">
                        {t("planner.life.turnedIntoPlan", { plant: crop, date: formatDate(item.planting.plantedDate!, "short") })}
                      </p>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="shrink-0"
                        data-row-action={item.planting.id}
                        aria-label={`${t("common.undo")}: ${crop}`}
                        onClick={() => undoTurn(item.planting.id)}
                      >
                        <Undo2 size={16} aria-hidden="true" />
                        {t("common.undo")}
                      </Button>
                    </div>
                  );
                }
                return (
                <div key={item.planting.id} className="flex items-start gap-2">
                  <span className="mt-2 flex shrink-0" aria-hidden="true">
                    <PlantIconDisplay plantId={item.planting.plantId} emoji={ctx.plantMap.get(item.planting.plantId)?.icon ?? ""} size={20} />
                  </span>
                  <Checkbox
                    className="min-w-0 flex-1"
                    label={t("season.clearCrop", { crop })}
                    description={reason(item)}
                    checked={!fixed(item) && selected.has(item.planting.id)}
                    disabled={fixed(item)}
                    onChange={(e) => toggle(item.planting.id, e.target.checked)}
                  />
                  {item.kind === "future" && (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="mt-1 shrink-0"
                      data-row-action={item.planting.id}
                      aria-label={t("planner.life.turnIntoPlanFor", { crop })}
                      onClick={() => turnIntoPlan(item)}
                    >
                      <CalendarPlus size={16} aria-hidden="true" />
                      {t("planner.life.turnIntoPlan")}
                    </Button>
                  )}
                </div>
                );
              })}
            </fieldset>
          ))
        )}
      </div>
    </Modal>
  );
}
