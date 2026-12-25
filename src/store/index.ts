import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { safeLocalStorage } from "@/lib/persistStorage";
import { withNativeRestore } from "@/lib/nativeStorage";
import { createSettingsSlice, DEFAULT_METRIC_GRID_CM, type SettingsSlice } from "./settingsSlice";
import { createGardenSlice, type GardenSlice } from "./gardenSlice";
import { createSiteSlice, type SiteSlice } from "./siteSlice";
import { createTaskSlice, type TaskSlice } from "./taskSlice";
import { createHarvestSlice, type HarvestSlice } from "./harvestSlice";
import { createJournalSlice, type JournalSlice } from "./journalSlice";
import { createWeatherSlice, type WeatherSlice } from "./weatherSlice";
import { createCustomPlantsSlice, type CustomPlantsSlice } from "./customPlantsSlice";
import { createExpenseSlice, type ExpenseSlice } from "./expenseSlice";
import { createSeedSlice, type SeedSlice } from "./seedSlice";
import { createSoilSlice, type SoilSlice } from "./soilSlice";
import { createPestSlice, type PestSlice } from "./pestSlice";
import { createWaterSlice, type WaterSlice } from "./waterSlice";
import { createLivestockSlice, type LivestockSlice } from "./livestockSlice";
import { createPantrySlice, type PantrySlice } from "./pantrySlice";
import type { Garden, SeasonArchive } from "@/types/garden";
import { normalizeGardens } from "@/lib/plantings";

/**
 * Persist version. v6: beds carry plantings (lib/plantings.ts), cells are
 * derived. v7: archives in history drop their bed copies (stripArchive).
 * v8: plan tasks (planTaskMode; existing users start with "suggest").
 */
export const STORE_VERSION = 8;

export type AppStore = SettingsSlice & GardenSlice & SiteSlice & TaskSlice & HarvestSlice & JournalSlice & WeatherSlice & CustomPlantsSlice & ExpenseSlice & SeedSlice & SoilSlice & PestSlice & WaterSlice & LivestockSlice & PantrySlice & {
  /**
   * Read only: archives written by older builds (before history lived in
   * bed.plantings). The normaliser converts them into history and keeps
   * only their headers and unmapped beds (Seasons list, lib/lifecycle.ts).
   * Ending a season (gardenSlice.endSeason) writes no archive.
   */
  seasonArchives: SeasonArchive[];
  /**
   * Not persisted: bumped whenever sync adopts or merges a remote snapshot
   * (useBackendSync.applySnapshot). Undo entries created before a bump are
   * stale (hooks/useUndo.ts guardUndo).
   */
  syncEpoch: number;
};

interface PersistedState {
  gardens?: Garden[];
  seasonArchives?: SeasonArchive[];
  unitSystem?: string;
  currency?: string;
  planTaskMode?: string;
}

const PERSISTED_KEYS = [
  // Sammlungen
  "gardens", "tasks", "harvests", "journalEntries", "expenses", "seeds",
  "soilTests", "amendments", "pests", "waterEntries", "animals",
  "animalProducts", "feedEntries", "healthEvents", "pantryItems",
  "customPlants", "seasonArchives", "weatherHistory", "activeGardenId",
  // Einstellungen
  "locale", "weatherApiKey", "locationLat", "locationLon", "locationName", "locationRegion",
  "lastFrostDate", "gridCellSizeCm", "unitSystem", "currency", "backendUrl", "theme", "alerts",
  "lastBackupDate", "lastSyncedAt", "planTaskMode", "showSiteImageOnDashboard", "siteHintDismissed",
  // Device-local, like siteHintDismissed: not in the sync's SETTINGS_KEYS, not exported (iot.md §10.4).
  "alertsDismissed",
] as const satisfies ReadonlyArray<keyof AppStore>;

/** Upgrades a persisted state of an older store version (exported for tests). */
export function migratePersistedState(persisted: unknown, version: number): AppStore {
  const state = persisted as PersistedState;
  if (version < 2 && state.gardens) {
    state.gardens = state.gardens.map((g) => ({
      ...g,
      beds: g.beds.map((b) => ({
        ...b,
        environmentType: b.environmentType ?? "outdoor_bed",
      })),
    }));
  }
  if (version < 3 && state.gardens) {
    const currentYear = String(new Date().getFullYear());
    state.gardens = state.gardens.map((g) => ({
      ...g,
      season: g.season ?? currentYear,
    }));
    if (!state.seasonArchives) {
      state.seasonArchives = [];
    }
  }
  // v4 moved journal photos to IndexedDB. The entries keep whatever they
  // hold; migrateLegacyPhotos() rewrites them in the background, so a
  // half-finished migration still renders.
  if (version < 5) {
    // Units and currency arrived in v5. Data stored before was entered in
    // metric and euros, so existing users keep exactly that; only a first
    // run takes the device region (settingsSlice).
    state.unitSystem ??= "metric";
    state.currency ??= "EUR";
  }
  if (version < 7) {
    // v6: plantings are the source of truth and cells their projection. This
    // also runs whenever an older build saved the state (it writes its own
    // version), so its cell edits and archives are reconciled here.
    // v7: archives already in history drop their bed copies (a v6 state
    // still carries them).
    const normalized = normalizeGardens(state.gardens ?? [], state.seasonArchives ?? []);
    state.gardens = normalized.gardens;
    state.seasonArchives = normalized.archives;
  }
  if (version < 8) {
    // Plan tasks arrived in v8. An existing garden full of crops would get a
    // wave of tasks at once; existing users see them as suggestions first and
    // switch to "generate automatically" in Settings when they like it.
    state.planTaskMode ??= "suggest";
  }
  return state as AppStore;
}

export const useStore = create<AppStore>()(
  persist(
    (...a) => ({
      ...createSettingsSlice(...a),
      ...createGardenSlice(...a),
      ...createSiteSlice(...a),
      ...createTaskSlice(...a),
      ...createHarvestSlice(...a),
      ...createJournalSlice(...a),
      ...createWeatherSlice(...a),
      ...createCustomPlantsSlice(...a),
      ...createExpenseSlice(...a),
      ...createSeedSlice(...a),
      ...createSoilSlice(...a),
      ...createPestSlice(...a),
      ...createWaterSlice(...a),
      ...createLivestockSlice(...a),
      ...createPantrySlice(...a),
      seasonArchives: [],
      syncEpoch: 0,
    }),
    {
      name: "gardener-storage",
      version: STORE_VERSION,
      // Synchronous in the browser; on native the first read may come from the file mirror.
      storage: createJSONStorage(() => withNativeRestore(safeLocalStorage)),
      // Only data is persisted — actions are functions and would be dropped by
      // JSON anyway, but listing the fields keeps derived/transient state out.
      partialize: (state) =>
        Object.fromEntries(
          PERSISTED_KEYS.map((key) => [key, state[key]]),
        ) as unknown as AppStore,
      migrate: migratePersistedState,
      // An older saved state without a grid size used the 30 cm default.
      merge: (persisted, current) => persisted
        ? { ...current, gridCellSizeCm: DEFAULT_METRIC_GRID_CM, ...persisted as Partial<AppStore> }
        : current,
    }
  )
);
