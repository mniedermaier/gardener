import type { StateCreator } from "zustand";
import { deviceLocale, type AppLocale } from "@/lib/deviceLocale";
import { toISODate } from "@/lib/format";
import { deviceCurrency, deviceUnitSystem, fromDisplay, type Currency, type UnitSystem } from "@/lib/units";
import { DEFAULT_METRIC_GRID_CM } from "@/lib/plantCounts";

export { DEFAULT_METRIC_GRID_CM };

export interface AlertConfig {
  frostAlertEnabled: boolean;
  frostThresholdC: number;
  wateringReminders: boolean;
  greenhouseAlerts: boolean;
  weeklyDigest: boolean;
  /**
   * Sensor alerts on Heute (docs/design/iot.md §10.2). Optional: data from
   * older builds lacks it, so it is read as `!== false` (on by default).
   */
  sensorAlerts?: boolean;
}

/**
 * Tasks from the bed plan (lib/planTasks.ts): created and kept in step
 * automatically, only suggested on the task page, or not at all.
 */
export type PlanTaskMode = "auto" | "suggest" | "off";
export const PLAN_TASK_MODES: readonly PlanTaskMode[] = ["auto", "suggest", "off"];
export function isPlanTaskMode(v: unknown): v is PlanTaskMode {
  return typeof v === "string" && (PLAN_TASK_MODES as readonly string[]).includes(v);
}

export interface SettingsSlice {
  locale: AppLocale;
  weatherApiKey: string;
  locationLat: number | null;
  locationLon: number | null;
  locationName: string;
  /** "Bayern, Deutschland" from the place search; empty for device position or typed coordinates. */
  locationRegion: string;
  lastFrostDate: string;
  gridCellSizeCm: number;
  /** How measured values are shown and typed; storage stays metric (lib/units.ts). */
  unitSystem: UnitSystem;
  /** ISO 4217 code all amounts are shown in; amounts are not converted. */
  currency: Currency;
  backendUrl: string | null;
  theme: "light" | "dark" | "system";
  alerts: AlertConfig;
  lastBackupDate: string | null;
  /** savedAt of the backend snapshot this device last agreed with. */
  lastSyncedAt: string | null;
  planTaskMode: PlanTaskMode;
  /** "Show aerial image on Heute": the dashboard's site plan draws the aerial image (synced, exported). */
  showSiteImageOnDashboard: boolean;
  /** The dashboard's "Create map" hint was dismissed on this device (not synced, not exported: a hint, not data). */
  siteHintDismissed: boolean;
  /**
   * "Not today": alert id → the local day it was dismissed (yyyy-MM-dd).
   * Device-local like siteHintDismissed (persisted, not synced, not
   * exported); pruned to 7 days on every write (docs/design/iot.md §10.4).
   */
  alertsDismissed: Record<string, string>;
  setLocale: (locale: AppLocale) => void;
  setWeatherApiKey: (key: string) => void;
  setLocation: (lat: number, lon: number, name: string, region?: string) => void;
  setLastFrostDate: (date: string) => void;
  setTheme: (theme: "light" | "dark" | "system") => void;
  setBackendUrl: (url: string | null) => void;
  setGridCellSizeCm: (size: number) => void;
  setUnitSystem: (unitSystem: UnitSystem) => void;
  setCurrency: (currency: Currency) => void;
  setAlerts: (alerts: Partial<AlertConfig>) => void;
  setLastBackupDate: (date: string) => void;
  setLastSyncedAt: (savedAt: string | null) => void;
  setPlanTaskMode: (mode: PlanTaskMode) => void;
  setShowSiteImageOnDashboard: (show: boolean) => void;
  setSiteHintDismissed: (dismissed: boolean) => void;
  /** Hides these alerts for the local day `today` (yyyy-MM-dd); `null` shows them again (undo). */
  dismissAlerts: (ids: readonly string[], today: string | null) => void;
}

/** Dismissals older than this are dropped on write. */
export const ALERT_DISMISS_KEEP_DAYS = 7;

/**
 * `dismissed` with `ids` set to `today` (or removed for `null`), without
 * entries older than ALERT_DISMISS_KEEP_DAYS before `dayISO`.
 */
export function nextAlertsDismissed(dismissed: Record<string, string> | undefined, ids: readonly string[], today: string | null, dayISO: string): Record<string, string> {
  const cutoff = new Date(`${dayISO}T00:00:00`);
  cutoff.setDate(cutoff.getDate() - ALERT_DISMISS_KEEP_DAYS);
  const min = toISODate(cutoff);
  const next: Record<string, string> = {};
  for (const [id, day] of Object.entries(dismissed ?? {})) if (typeof day === "string" && day >= min) next[id] = day;
  for (const id of ids) {
    if (today) next[id] = today;
    else delete next[id];
  }
  return next;
}

function firstRunRegion() {
  const unitSystem = deviceUnitSystem();
  return {
    unitSystem,
    currency: deviceCurrency(),
    gridCellSizeCm: unitSystem === "imperial" ? fromDisplay("cm", 12, "imperial") : DEFAULT_METRIC_GRID_CM,
  };
}

export const createSettingsSlice: StateCreator<SettingsSlice> = (set) => ({
  locale: deviceLocale(),
  weatherApiKey: "",
  locationLat: null,
  locationLon: null,
  locationName: "",
  locationRegion: "",
  lastFrostDate: "2026-05-15",
  ...firstRunRegion(),
  backendUrl: null,
  theme: "system",
  lastSyncedAt: null,
  // First run: generate. Users of older versions start with "suggest" (store migration v8).
  planTaskMode: "auto",
  alerts: {
    frostAlertEnabled: true,
    frostThresholdC: 2,
    wateringReminders: true,
    greenhouseAlerts: true,
    weeklyDigest: true,
  },
  lastBackupDate: null,
  showSiteImageOnDashboard: true,
  siteHintDismissed: false,
  alertsDismissed: {},
  setLocale: (locale) => set({ locale }),
  setWeatherApiKey: (weatherApiKey) => set({ weatherApiKey }),
  setLocation: (locationLat, locationLon, locationName, locationRegion = "") =>
    set({ locationLat, locationLon, locationName, locationRegion }),
  setLastFrostDate: (lastFrostDate) => set({ lastFrostDate }),
  setTheme: (theme) => set({ theme }),
  setBackendUrl: (backendUrl) => set({ backendUrl }),
  setGridCellSizeCm: (gridCellSizeCm) => set({ gridCellSizeCm }),
  setUnitSystem: (unitSystem) => set({ unitSystem }),
  setCurrency: (currency) => set({ currency }),
  setAlerts: (updates) =>
    set((state) => ({ alerts: { ...state.alerts, ...updates } })),
  setLastBackupDate: (lastBackupDate) => set({ lastBackupDate }),
  setLastSyncedAt: (lastSyncedAt) => set({ lastSyncedAt }),
  setPlanTaskMode: (planTaskMode) => set({ planTaskMode }),
  setShowSiteImageOnDashboard: (showSiteImageOnDashboard) => set({ showSiteImageOnDashboard }),
  setSiteHintDismissed: (siteHintDismissed) => set({ siteHintDismissed }),
  dismissAlerts: (ids, today) =>
    set((state) => ({ alertsDismissed: nextAlertsDismissed(state.alertsDismissed, ids, today, today ?? toISODate(new Date())) })),
});
