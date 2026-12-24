import type { StateCreator } from "zustand";
import type { Task, TaskType } from "@/types/task";
import { planTaskSuffix } from "@/lib/planTasks";
import type { GardenSlice, PlanTaskTombstone } from "./gardenSlice";

export interface TaskSlice {
  tasks: Task[];
  addTask: (task: Omit<Task, "id">) => void;
  /**
   * Any real change to a plan task other than completing or reopening it
   * (title, date, notes, type, garden, bed, plant, recurrence) marks it
   * userEdited: generation leaves it alone from then on.
   */
  updateTask: (id: string, updates: Partial<Task>) => void;
  /** Deleting a plan task also records its tombstone on the planting, so it does not come back. */
  deleteTask: (id: string) => void;
  /** deleteTask for many: one write to tasks, one to gardens for all tombstones. */
  deleteTasks: (ids: string[]) => void;
  /** Puts tasks back with their ids (undo of a delete, adding plan suggestions); lifts plan task tombstones. Known ids are skipped. */
  restoreTasks: (tasks: Task[]) => void;
  completeTask: (id: string) => void;
  generateTasks: (gardenId: string, plantings: Array<{ plantId: string; bedId: string; type: TaskType; title: string; dueDate: string }>) => void;
}

const GENERATED_TYPES = new Set<TaskType>(["sow_indoors", "sow_outdoors", "transplant"]);
/** Fields whose change does not make a plan task the user's own. */
const NOT_EDITS = new Set<string>(["id", "completedDate", "userEdited"]);

/** "" and undefined are the same (cleared dialog fields); objects (recurring) by value. */
function same(a: unknown, b: unknown): boolean {
  const x = a === "" ? undefined : a;
  const y = b === "" ? undefined : b;
  if (x === y) return true;
  return typeof x === "object" && typeof y === "object" && JSON.stringify(x) === JSON.stringify(y);
}

let nextId = Date.now();
const genId = () => `task-${nextId++}`;

type SliceState = TaskSlice & Partial<Pick<GardenSlice, "setPlanTasksDismissed">>;

/** Tombstones of the plan tasks among `tasks`. */
function tombstones(tasks: Task[]): PlanTaskTombstone[] {
  const out: PlanTaskTombstone[] = [];
  for (const task of tasks) {
    const suffix = planTaskSuffix(task);
    if (task.source !== "plan" || !suffix || !task.bedId || !task.plantingId) continue;
    out.push({ gardenId: task.gardenId, bedId: task.bedId, plantingId: task.plantingId, suffix });
  }
  return out;
}

export const createTaskSlice: StateCreator<SliceState, [], [], TaskSlice> = (set, get) => ({
  tasks: [],

  addTask: (task) =>
    set((state) => ({
      tasks: [...state.tasks, { ...task, id: genId() }],
    })),

  updateTask: (id, updates) =>
    set((state) => ({
      tasks: state.tasks.map((t) => {
        if (t.id !== id) return t;
        const next = { ...t, ...updates };
        if (t.source === "plan" && !("userEdited" in updates)
          && (Object.keys(updates) as Array<keyof Task>).some((k) => !NOT_EDITS.has(k) && !same(updates[k], t[k]))) {
          next.userEdited = true;
        }
        return next;
      }),
    })),

  deleteTask: (id) => get().deleteTasks([id]),

  deleteTasks: (ids) => {
    const gone = new Set(ids);
    const removed = get().tasks.filter((t) => gone.has(t.id));
    if (removed.length === 0) return;
    set((state) => ({ tasks: state.tasks.filter((t) => !gone.has(t.id)) }));
    const marks = tombstones(removed);
    if (marks.length > 0) get().setPlanTasksDismissed?.(marks, true);
  },

  restoreTasks: (tasks) => {
    const known = new Set(get().tasks.map((t) => t.id));
    const back = tasks.filter((t) => !known.has(t.id));
    if (back.length === 0) return;
    set((state) => ({ tasks: [...state.tasks, ...back] }));
    const marks = tombstones(back);
    if (marks.length > 0) get().setPlanTasksDismissed?.(marks, false);
  },

  completeTask: (id) =>
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id ? { ...t, completedDate: new Date().toISOString() } : t
      ),
    })),

  // Regenerating replaces only the open, plan-derived tasks of that garden.
  // Custom, recurring and completed tasks survive (they used to be wiped),
  // and so do the tasks of the bed plan (source "plan", kept by lib/planTasks).
  generateTasks: (gardenId, plantings) =>
    set((state) => ({
      tasks: [
        ...state.tasks.filter((t) => !(t.gardenId === gardenId && !t.completedDate && t.bedId && t.plantId && t.source !== "plan" && GENERATED_TYPES.has(t.type))),
        ...plantings.map((p) => ({
          id: genId(),
          gardenId,
          plantId: p.plantId,
          bedId: p.bedId,
          type: p.type,
          title: p.title,
          dueDate: p.dueDate,
        })),
      ],
    })),
});
