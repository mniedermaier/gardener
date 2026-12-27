/**
 * Generated lifecycle tasks of plantings (docs/design/seasonal-planning.md §6.2).
 *
 * planTasks() turns one planting into the tasks it wants (sow indoors, harden
 * off, transplant or sow outdoors, fertilize, harvest, clear); syncPlanTasks()
 * brings a task list in line with that wish without ever touching a task the
 * user completed or edited. Both are pure: `today` comes in from the caller.
 *
 * Decisions (documented here because the design leaves them open):
 *  - Desired tasks do not depend on `today`, only on the plan, so a task never
 *    disappears just because its day passed. `today` only gates *creating* a
 *    missing task (`addUntil`): a growing crop does not get last month's
 *    fertilizing, but a plan whose planting day passed still gets its
 *    transplant/sow task (overdue, like the plan itself), and a harvest is
 *    added as long as its window is open.
 *  - Growing crops get only what is still ahead of them: fertilize, harvest,
 *    clear. Their sowing and planting tasks are no longer wanted, so open,
 *    unedited ones are removed (marking a plan planted in the planner).
 *  - Perennials and crops without a harvest window get only their planting
 *    task: they stand for years, so there is no harvest or clear date.
 *  - Titles are plain text, like every other task: rendered at generation in
 *    the current language. Because the sync updates the title of unedited
 *    open tasks, a language change re-renders them; edited ones keep theirs.
 *  - Deleting a plan task records a tombstone on its planting
 *    (Planting.dismissedTasks, "<kind>:<n>"); planTasks skips those, so the
 *    task does not come back, and the tombstones go with the planting.
 *  - Task id = generatedKey = "<plantingId>:<kind>:<n>", so ical.ts (UID =
 *    task id) keeps the same UID while a plan's dates move.
 */
import { addDays, addWeeks, format, startOfDay } from "date-fns";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { Task } from "@/types/task";
import { familyOf } from "@/data/plantFamilies";
import { groupIndex, occupancy, type OccupancyCtx } from "@/lib/occupancy";
import { toDate } from "@/lib/format";
import { layeredPlantings } from "@/lib/layers";
import { isHarvested } from "@/lib/season";

export type PlanTaskKind = "sow_indoors" | "harden_off" | "transplant" | "sow_outdoors" | "fertilize" | "harvest" | "clear";

/** Days of hardening off before transplanting. */
export const HARDEN_OFF_DAYS = 7;
/** Heavy feeders get fertilized every four weeks (design: every 3–4 weeks), the first time four weeks after planting. */
export const FERTILIZE_EVERY_DAYS = 28;
/** No fertilizing in the last two weeks of the harvest. */
const FERTILIZE_STOP_DAYS = 14;
const FERTILIZE_MAX = 8;

/** Beds that need no hardening off: the seedlings stay under glass. */
const UNDER_GLASS = new Set<Bed["environmentType"]>(["greenhouse", "polytunnel", "windowsill"]);

export interface DesiredTask {
  /** generatedKey and task id: "<plantingId>:<kind>:<n>". */
  key: string;
  kind: PlanTaskKind;
  n: number;
  gardenId: string;
  bedId: string;
  plantingId: string;
  plantId: string;
  dueDate: string;
  /** Last day a missing task is still created (ISO); null = always (the planting task of a plan). */
  addUntil: string | null;
  title: string;
}

export type PlanTaskTitle = (kind: PlanTaskKind, planting: Planting) => string;

export interface PlanTaskCtx extends OccupancyCtx {
  gardenId: string;
  /** Renders a title in the current language; tests may leave it out. */
  title?: PlanTaskTitle;
}

const iso = (d: Date) => format(d, "yyyy-MM-dd");

export function planTaskKey(plantingId: string, kind: PlanTaskKind, n: number): string {
  return `${plantingId}:${kind}:${n}`;
}

/** "<kind>:<n>" of a generated key (the tombstone form), or null. */
export function planTaskSuffix(task: Pick<Task, "generatedKey" | "plantingId">): string | null {
  if (!task.generatedKey || !task.plantingId || !task.generatedKey.startsWith(`${task.plantingId}:`)) return null;
  return task.generatedKey.slice(task.plantingId.length + 1);
}

/** Direct or transplant: the planting's own method, else transplant when the crop has a transplant date. */
export function plantingMethod(p: Planting, plant: Plant): "direct" | "transplant" {
  return p.method ?? (plant.transplantWeeks !== null ? "transplant" : "direct");
}

/** Heavy feeders: rotation group 0 (nightshades, cucurbits). */
export function isHeavyFeeder(plant: Plant): boolean {
  return groupIndex(familyOf(plant.id, plant)) === 0;
}

/**
 * The tasks a planned or growing planting wants (cleared ones want none).
 * Sowing indoors: plannedDate − (transplantWeeks − sowIndoorsWeeks) weeks;
 * hardening off a week before transplanting (not into beds under glass);
 * transplant or sow outdoors on plannedDate; fertilizing every four weeks for
 * heavy feeders until two weeks before the harvest ends; harvest at the
 * start of the harvest window; clear at its end.
 */
export function planTasks(p: Planting, plant: Plant | undefined, bed: Bed, ctx: PlanTaskCtx): DesiredTask[] {
  if (!plant || p.status === "cleared") return [];
  const dismissed = new Set(p.dismissedTasks ?? []);
  const out: DesiredTask[] = [];
  const push = (kind: PlanTaskKind, n: number, date: Date, addUntil: Date | null) => {
    if (dismissed.has(`${kind}:${n}`)) return;
    out.push({
      key: planTaskKey(p.id, kind, n),
      kind,
      n,
      gardenId: ctx.gardenId,
      bedId: bed.id,
      plantingId: p.id,
      plantId: p.plantId,
      dueDate: iso(date),
      addUntil: addUntil ? iso(addUntil) : null,
      title: ctx.title ? ctx.title(kind, p) : kind,
    });
  };

  const anchorIso = p.status === "planned" ? p.plannedDate : (p.plantedDate ?? p.plannedDate);
  const parsed = anchorIso ? toDate(anchorIso) : null;
  const anchor = parsed ? startOfDay(parsed) : null;

  if (p.status === "planned") {
    if (!anchor) return [];
    if (plantingMethod(p, plant) === "transplant") {
      const { sowIndoorsWeeks: siw, transplantWeeks: tw } = plant;
      if (siw !== null && tw !== null && tw > siw) {
        const sow = addWeeks(anchor, -(tw - siw));
        push("sow_indoors", 0, sow, sow);
        // Hardening off needs seedlings that are a few weeks old, and a bed outside.
        if (tw - siw >= 3 && !UNDER_GLASS.has(bed.environmentType)) {
          const harden = addDays(anchor, -HARDEN_OFF_DAYS);
          push("harden_off", 0, harden, harden);
        }
      }
      push("transplant", 0, anchor, null);
    } else {
      push("sow_outdoors", 0, anchor, null);
    }
  }

  // Harvest, fertilize and clear follow the occupancy (the frost of the planting's own season).
  const harvest = occupancy(p, bed, ctx).harvest;
  if (!harvest) return out;
  if (anchor && isHeavyFeeder(plant)) {
    const stop = addDays(harvest.end, -FERTILIZE_STOP_DAYS);
    for (let n = 0; n < FERTILIZE_MAX; n++) {
      const due = addDays(anchor, FERTILIZE_EVERY_DAYS * (n + 1));
      if (due > stop) break;
      push("fertilize", n, due, due);
    }
  }
  // Bedding flowers bloom until they are cleared: nothing to harvest.
  if (isHarvested(plant)) push("harvest", 0, harvest.start, harvest.end);
  push("clear", 0, harvest.end, harvest.end);
  return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.key.localeCompare(b.key));
}

/**
 * The tasks every planned and growing planting of a garden wants, both layers
 * (design intercropping §4). Task ids are "<plantingId>:<kind>:<n>", so a
 * current planting whose id was already used (an older build's duplicate that the
 * load-time dedupeIds has not repaired yet) is skipped: its tasks would merge
 * with the first one's (§5.1, last-resort guard).
 */
export function gardenPlanTasks(garden: Garden, ctx: Omit<PlanTaskCtx, "gardenId" | "gardenCreatedAt">): DesiredTask[] {
  const full: PlanTaskCtx = { ...ctx, gardenId: garden.id, gardenCreatedAt: garden.createdAt };
  const out: DesiredTask[] = [];
  const seen = new Set<string>();
  for (const bed of garden.beds) {
    for (const { planting: p } of layeredPlantings(bed)) {
      if (p.status === "cleared" || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push(...planTasks(p, ctx.plantMap.get(p.plantId), bed, full));
    }
  }
  return out;
}

/** May a missing desired task still be created on `today`? */
export function isAddable(d: DesiredTask, today: string): boolean {
  return d.addUntil === null || d.addUntil >= today;
}

export function desiredToTask(d: DesiredTask): Task {
  return {
    id: d.key,
    generatedKey: d.key,
    source: "plan",
    gardenId: d.gardenId,
    bedId: d.bedId,
    plantId: d.plantId,
    plantingId: d.plantingId,
    type: d.kind,
    title: d.title,
    dueDate: d.dueDate,
  };
}

export interface SyncOptions {
  /** Only plan tasks of this garden are compared with `desired`. */
  gardenId: string;
  today: string;
  /** "Generate automatically": create missing tasks. "Suggest only" passes false. */
  add: boolean;
}

/**
 * Brings the plan tasks of one garden in line with `desired` (§6.2):
 *  - adds missing ones (when `add`, and only while isAddable);
 *  - updates due date and title of open, unedited ones;
 *  - deletes open, unedited ones whose planting or kind disappeared;
 *  - never touches completed or userEdited tasks, nor tasks that are not plan tasks.
 * Returns `tasks` itself when nothing changed.
 */
export function syncPlanTasks(tasks: Task[], desired: DesiredTask[], opts: SyncOptions): Task[] {
  const want = new Map(desired.map((d) => [d.key, d]));
  const ids = new Set(tasks.map((t) => t.id));
  let changed = false;
  const out: Task[] = [];
  for (const task of tasks) {
    if (task.source !== "plan" || task.gardenId !== opts.gardenId || !task.generatedKey || task.completedDate || task.userEdited) {
      out.push(task);
      continue;
    }
    const d = want.get(task.generatedKey);
    if (!d) {
      changed = true;
      continue;
    }
    if (task.dueDate !== d.dueDate || task.title !== d.title) {
      out.push({ ...task, dueDate: d.dueDate, title: d.title });
      changed = true;
    } else {
      out.push(task);
    }
  }
  if (opts.add) {
    for (const d of desired) {
      // A task with this id in any state (also completed or edited, or one an older build kept without its source) blocks it.
      if (ids.has(d.key) || !isAddable(d, opts.today)) continue;
      out.push(desiredToTask(d));
      ids.add(d.key);
      changed = true;
    }
  }
  return changed ? out : tasks;
}

/** Desired tasks that are missing and may still be created: the suggestions of "suggest only". */
export function missingPlanTasks(tasks: Task[], desired: DesiredTask[], today: string): DesiredTask[] {
  const ids = new Set(tasks.map((t) => t.id));
  return desired.filter((d) => !ids.has(d.key) && isAddable(d, today));
}

/** Open, unedited plan tasks of gardens that no longer exist are removed. */
export function prunePlanTasks(tasks: Task[], gardenIds: ReadonlySet<string>): Task[] {
  const out = tasks.filter((t) => !(t.source === "plan" && !t.completedDate && !t.userEdited && !gardenIds.has(t.gardenId)));
  return out.length === tasks.length ? tasks : out;
}

/** The plan task title in the style of the other generated tasks: "Transplant: Tomato · Matina". */
export function planTaskTitleRenderer(
  t: (key: string, opts?: Record<string, unknown>) => string,
  plantMap: Map<string, Plant>,
): PlanTaskTitle {
  return (kind, p) => {
    const plant = plantMap.get(p.plantId);
    const name = plant?.displayName ?? t(`plants.catalog.${p.plantId}.name`, { defaultValue: p.plantId });
    const variety = p.variety?.trim();
    return t("calendar.generatedTitle", { action: t(`calendar.taskTypes.${kind}`), plant: variety ? `${name} · ${variety}` : name });
  };
}
