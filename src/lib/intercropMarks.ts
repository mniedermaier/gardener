/**
 * What the classic and square planner shows of the intercrop layer
 * (docs/design/intercropping.md §8.1): per key, the intercrops the chip and
 * the inspector's "Intercrops here" list name. Pure; main-layer readers stay
 * untouched (the layer is read through plantingsAt on a bed whose `plantings`
 * are its intercrops, so `plantingsAt`/`bedAt` themselves stay main-only).
 */
import { startOfDay } from "date-fns";
import type { Bed, Planting } from "@/types/garden";
import { isSkippedPlan, plantingsAt, usableCells, type CellStatus, type OccupancyCtx } from "./occupancy";
import { LIMITS } from "./plantings";
import { bedIntercrops, intercropSet } from "./layers";
import { toDate } from "./format";

export interface IntercropMark {
  planting: Planting;
  /** "overdue" for a plan whose day has passed, else the planting's status. */
  status: CellStatus;
}

const RANK: Record<CellStatus, number> = { growing: 0, overdue: 1, planned: 1, cleared: 2 };
const EMPTY = new Map<string, IntercropMark[]>();

function markOf(p: Planting, today: Date): IntercropMark {
  if (p.status !== "planned") return { planting: p, status: p.status };
  const day = toDate(p.plannedDate ?? "");
  return { planting: p, status: day && day < today ? "overdue" : "planned" };
}

/** Sort key of a mark's start: planted, else planned day (ISO strings sort by date). */
const startOf = (p: Planting) => p.plantedDate ?? p.plannedDate ?? "";

/**
 * Growing first, then plans, then cleared ones, each group by start day, then
 * in the layer's order (the order they were added: ids are random, so they
 * would shuffle intercrops added on the same day from one plan to the next).
 */
const byRank = (order: ReadonlyMap<Planting, number>) => (a: IntercropMark, b: IntercropMark) =>
  RANK[a.status] - RANK[b.status] || startOf(a.planting).localeCompare(startOf(b.planting))
  || (order.get(a.planting) ?? 0) - (order.get(b.planting) ?? 0) || a.planting.id.localeCompare(b.planting.id);

/** Per map intercropMarks built: each intercrop's place in the layer, so marksOver sorts as it did. */
const layerOrder = new WeakMap<ReadonlyMap<string, IntercropMark[]>, ReadonlyMap<Planting, number>>();

/**
 * The intercrops of each usable key, growing first, then plans, then cleared
 * ones, each group by start day, then in the layer's order:
 *  - Now (`range` null): growing intercrops and plans that are not skipped;
 *  - a month view: every intercrop that occupies the key in [from, to]
 *    (plantingsAt over the intercrop layer, so history shows in past months).
 * A bed without intercrops gives one shared empty map.
 */
export function intercropMarks(bed: Bed, range: [Date, Date] | null, ctx: OccupancyCtx): Map<string, IntercropMark[]> {
  if (bedIntercrops(bed).length === 0) return EMPTY;
  // The intercrops every other reader counts (layeredPlantings): a duplicate id is left out until load repairs it.
  const counted = intercropSet(bed);
  const layer = bedIntercrops(bed).filter((p) => counted.has(p));
  const today = startOfDay(ctx.today);
  const out = new Map<string, IntercropMark[]>();
  const push = (key: string, mark: IntercropMark) => {
    const list = out.get(key);
    if (!list) out.set(key, [mark]);
    else if (!list.some((m) => m.planting === mark.planting)) list.push(mark);
  };
  if (range) {
    for (const e of plantingsAt({ ...bed, plantings: layer }, range[0], range[1], ctx)) push(e.key, markOf(e.planting, today));
  } else {
    const usable = usableCells(bed).has;
    for (const p of layer) {
      if (p.status === "cleared" || isSkippedPlan(p)) continue;
      const mark = markOf(p, today);
      for (const key of p.cells) if (usable(key)) push(key, mark);
    }
  }
  const order = new Map(layer.map((p, i) => [p, i]));
  const cmp = byRank(order);
  for (const list of out.values()) list.sort(cmp);
  layerOrder.set(out, order);
  return out;
}

/**
 * The intercrops on any of `keys` (each once), in intercropMarks' order: what a free bed's
 * "Intercrops here" lists for a whole main planting (design intercropping §8.2).
 */
export function marksOver(marks: ReadonlyMap<string, IntercropMark[]>, keys: readonly string[]): IntercropMark[] {
  if (marks.size === 0) return [];
  const seen = new Set<Planting>();
  const out: IntercropMark[] = [];
  for (const k of keys) {
    for (const m of marks.get(k) ?? []) {
      if (seen.has(m.planting)) continue;
      seen.add(m.planting);
      out.push(m);
    }
  }
  return out.sort(byRank(layerOrder.get(marks) ?? new Map()));
}

/**
 * Growing intercrops per key of the stored bed (the per-key cap counts these only, §10). The whole raw layer,
 * as addIntercrop counts it, so the UI never offers what the store refuses.
 */
export function growingIntercropsPerKey(bed: Bed): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of bedIntercrops(bed)) if (p.status === "growing") for (const k of p.cells) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
}

/** Whether a new growing intercrop on these keys would exceed LIMITS.intercropsPerKey on any of them. */
export function intercropLayerFull(bed: Bed, keys: readonly string[]): boolean {
  const perKey = growingIntercropsPerKey(bed);
  return keys.some((k) => (perKey.get(k) ?? 0) >= LIMITS.intercropsPerKey);
}
