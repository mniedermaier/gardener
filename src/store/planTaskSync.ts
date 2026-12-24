/**
 * Keeps the plan tasks (lib/planTasks.ts) in step with the plantings, per
 * garden (design §6.2). A store subscription, so every way a planting
 * changes (planner, lifecycle actions, undo, import, sync) is covered.
 *
 * It reruns a garden only when its `beds` array changed (every planting edit
 * replaces it; writes to tasks, harvests and every other slice do not) or
 * when an input of the dates changed: last frost, latitude, mode, custom
 * plants, the language of the titles, the day. Its own write to `tasks`
 * changes none of these, so it cannot loop.
 */
import { format } from "date-fns";
import plantsData from "@/data/plants.json";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { gardenPlanTasks, planTaskTitleRenderer, prunePlanTasks, syncPlanTasks, type DesiredTask } from "@/lib/planTasks";
import { useStore, type AppStore } from "./index";

/** i18next's `t`: with i18next 27's strict interpolation checks it takes options or none, never `undefined`. */
type Translate = {
  (key: string): string;
  (key: string, opts: Record<string, unknown>): string;
};

export interface PlanTaskSyncOptions {
  t: Translate;
  /** Part of the signature: a language change re-renders the titles. */
  language: string;
  now?: () => Date;
  /** Tests: called for every garden that is recomputed. */
  onRun?: (gardenId: string) => void;
}

const builtinPlants = plantsData as Plant[];

/** Built-in plus custom plants (custom ones override), as usePlantMap. */
export function plantMapOf(customPlants: Plant[]): Map<string, Plant> {
  const map = new Map<string, Plant>();
  for (const p of builtinPlants) map.set(p.id, p);
  for (const p of customPlants) map.set(p.id, p);
  return map;
}

/** The desired plan tasks of every garden, for the suggestions of "suggest only". */
export function desiredPlanTasks(state: Pick<AppStore, "gardens" | "customPlants" | "lastFrostDate" | "locationLat">, t: Translate, today: Date): DesiredTask[] {
  const plantMap = plantMapOf(state.customPlants);
  const title = planTaskTitleRenderer(t, plantMap);
  return state.gardens.flatMap((g) => gardenPlanTasks(g, { lastFrostDate: state.lastFrostDate, locationLat: state.locationLat, plantMap, today, title }));
}

const settingsChanged = (a: AppStore, b: AppStore) =>
  a.gardens !== b.gardens || a.planTaskMode !== b.planTaskMode || a.lastFrostDate !== b.lastFrostDate
  || a.locationLat !== b.locationLat || a.customPlants !== b.customPlants;

/** Starts the sync (runs once right away); returns the unsubscribe. */
export function startPlanTaskSync(opts: PlanTaskSyncOptions): () => void {
  const now = opts.now ?? (() => new Date());
  const seen = new Map<string, { beds: Bed[]; sig: string }>();
  let plantCache: { custom: Plant[]; map: Map<string, Plant> } | null = null;
  let running = false;

  const run = (state: AppStore) => {
    if (running) return;
    running = true;
    try {
      if (state.planTaskMode === "off") {
        seen.clear();
        return;
      }
      const today = now();
      const todayIso = format(today, "yyyy-MM-dd");
      const sig = [state.planTaskMode, state.lastFrostDate, state.locationLat, opts.language, todayIso].join("|");
      if (plantCache?.custom !== state.customPlants) plantCache = { custom: state.customPlants, map: plantMapOf(state.customPlants) };
      const plantMap = plantCache.map;
      const title = planTaskTitleRenderer(opts.t, plantMap);
      let tasks = state.tasks;
      const gardenIds = new Set<string>();
      for (const g of state.gardens) {
        gardenIds.add(g.id);
        const before = seen.get(g.id);
        if (before && before.beds === g.beds && before.sig === sig) continue;
        seen.set(g.id, { beds: g.beds, sig });
        opts.onRun?.(g.id);
        const desired = gardenPlanTasks(g, { lastFrostDate: state.lastFrostDate, locationLat: state.locationLat, plantMap, today, title });
        tasks = syncPlanTasks(tasks, desired, { gardenId: g.id, today: todayIso, add: state.planTaskMode === "auto" });
      }
      for (const id of seen.keys()) if (!gardenIds.has(id)) seen.delete(id);
      tasks = prunePlanTasks(tasks, gardenIds);
      if (tasks !== state.tasks) useStore.setState({ tasks });
    } finally {
      running = false;
    }
  };

  // Before hydration the store holds the defaults (on native the first read
  // may be asynchronous, lib/nativeStorage.ts): nothing runs until it is done,
  // so a default mode never meets the stored plantings.
  const hydrated = () => useStore.persist?.hasHydrated?.() ?? true;
  // A custom plant changes dates of every garden: forget what was seen.
  const unsubscribe = useStore.subscribe((state, prev) => {
    if (!hydrated() || !settingsChanged(state, prev)) return;
    if (state.customPlants !== prev.customPlants) seen.clear();
    run(state);
  });
  const unsubscribeHydration = useStore.persist?.onFinishHydration?.(() => run(useStore.getState()));
  if (hydrated()) run(useStore.getState());
  return () => {
    unsubscribe();
    unsubscribeHydration?.();
  };
}
