import { useStore } from "@/store";
import { useAnalysisPrefs } from "@/store/analysisPrefs";
import { getCosts } from "@/lib/metrics";
import type { Currency } from "@/lib/units";
import type { Garden, SeasonArchive } from "@/types/garden";
import { stripArchive } from "@/lib/plantings";
import type { Task } from "@/types/task";
import type { HarvestEntry } from "@/types/harvest";
import type { JournalEntry } from "@/types/journal";
import type { Expense } from "@/types/expense";
import type { Plant } from "@/types/plant";
import type { AlertConfig } from "@/store/settingsSlice";
import type { WeatherHistoryEntry } from "@/store/weatherSlice";
import type { Animal, AnimalProduct, FeedEntry, HealthEvent, ProductType } from "@/types/animal";
import type { SeedItem } from "@/types/seed";
import type { SoilTest, Amendment } from "@/types/soil";
import type { PestEntry } from "@/types/pest";
import type { WaterEntry } from "@/types/water";
import type { PantryItem } from "@/types/pantry";
import type { SiteImageMime } from "@/types/site";
import { siteImageRefs } from "@/lib/site";
import { getPhoto } from "@/lib/photoStore";
import { bytesToBase64, HEAD_BYTES, readBlobBytes, sniffBytes } from "@/lib/image";

/**
 * Backup format. v2 (persist v6): gardens carry `plantings` and `cellsSig`
 * besides the derived `cells`, so older app versions still restore the current
 * crops. Archives are exported in full. v1 backups import normalised.
 */
export const EXPORT_VERSION = 2;

/**
 * A stored site image or thumbnail in a backup (docs/design/property-map.md
 * §14): the re-encoded, metadata-free blob as base64. Optional and additive,
 * so EXPORT_VERSION stays 2 and older builds ignore it.
 */
export interface ExportMediaItem {
  /** "photo:site-<h>" or "photo:site-<h>-t" (thumbnail). */
  ref: string;
  mime: SiteImageMime;
  data: string;
}

export interface GardenerExport {
  version: 1 | 2;
  exportedAt: string;
  app: "gardener";
  data: {
    gardens: Garden[];
    tasks: Task[];
    harvests: HarvestEntry[];
    journalEntries: JournalEntry[];
    expenses: Expense[];
    customPlants: Plant[];
    seasonArchives: SeasonArchive[];
    animals: Animal[];
    animalProducts: AnimalProduct[];
    feedEntries: FeedEntry[];
    healthEvents: HealthEvent[];
    seeds: SeedItem[];
    soilTests: SoilTest[];
    amendments: Amendment[];
    pests: PestEntry[];
    waterEntries: WaterEntry[];
    pantryItems: PantryItem[];
    settings: {
      locale: string;
      lastFrostDate: string;
      gridCellSizeCm: number;
      /** Missing in backups made before it existed; values stay metric either way. */
      unitSystem?: string;
      /** ISO 4217. Missing in backups made before it existed. */
      currency?: string;
      locationLat: number | null;
      locationLon: number | null;
      locationName: string;
      /** Missing in backups made before it existed. */
      locationRegion?: string;
      theme: string;
      alerts: AlertConfig;
      /** Plan tasks: auto | suggest | off. Missing in backups made before it existed. */
      planTaskMode?: string;
      /** "Show aerial image on Heute". Missing in backups made before it existed. */
      showSiteImageOnDashboard?: boolean;
    };
    weatherHistory: WeatherHistoryEntry[];
    /** Analysis preferences (separate persist store). Missing in backups made before it existed. */
    analysisPrefs?: {
      householdSize: number;
      productPrices: Partial<Record<ProductType, number>>;
    };
    /** Site images and thumbnails (§14). Missing in backups made before it existed. */
    media?: ExportMediaItem[];
  };
}

export function buildExportData(): GardenerExport {
  const state = useStore.getState();
  const prefs = useAnalysisPrefs.getState();
  return {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    app: "gardener",
    data: {
      gardens: state.gardens,
      tasks: state.tasks,
      harvests: state.harvests,
      journalEntries: state.journalEntries,
      expenses: state.expenses,
      customPlants: state.customPlants,
      // Bed copies whose history lives in a bed are dropped (§5.2); archives in history keep their header (beds: []).
      seasonArchives: state.seasonArchives.map((a) => stripArchive(a, state.gardens)),
      animals: state.animals,
      animalProducts: state.animalProducts,
      feedEntries: state.feedEntries,
      healthEvents: state.healthEvents,
      seeds: state.seeds,
      soilTests: state.soilTests,
      amendments: state.amendments,
      pests: state.pests,
      waterEntries: state.waterEntries,
      pantryItems: state.pantryItems,
      settings: {
        locale: state.locale,
        lastFrostDate: state.lastFrostDate,
        gridCellSizeCm: state.gridCellSizeCm,
        unitSystem: state.unitSystem,
        currency: state.currency,
        locationLat: state.locationLat,
        locationLon: state.locationLon,
        locationName: state.locationName,
        locationRegion: state.locationRegion,
        theme: state.theme,
        alerts: state.alerts,
        planTaskMode: state.planTaskMode,
        // siteHintDismissed stays on the device: a dismissed hint is not data.
        showSiteImageOnDashboard: state.showSiteImageOnDashboard,
      },
      weatherHistory: state.weatherHistory,
      analysisPrefs: { householdSize: prefs.householdSize, productPrices: { ...prefs.productPrices } },
    },
  };
}

export function downloadJson(data: GardenerExport): void {
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `gardener-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * The site images and thumbnails every garden refers to, read from IndexedDB
 * (§14). A blob that is missing on this device, or whose bytes are not a
 * JPEG/PNG/WebP, is skipped and counted.
 */
export async function collectMedia(gardens: Garden[]): Promise<{ media: ExportMediaItem[]; missing: number; bytes: number }> {
  const media: ExportMediaItem[] = [];
  let missing = 0;
  let bytes = 0;
  for (const ref of [...siteImageRefs(gardens)].sort()) {
    const blob = await getPhoto(ref).catch(() => null);
    if (!blob) {
      missing += 1;
      continue;
    }
    const data = await readBlobBytes(blob);
    const header = sniffBytes(data.subarray(0, HEAD_BYTES));
    if (typeof header === "string") {
      missing += 1;
      continue;
    }
    media.push({ ref, mime: header.mime, data: bytesToBase64(data) });
    bytes += data.length;
  }
  return { media, missing, bytes };
}

/**
 * The full backup with its site images, downloaded. Async because the blobs
 * are read from IndexedDB; `lastBackupDate` is set only after the download
 * started, so a failed export does not count as a backup. Rejects on error.
 */
export async function exportAllData(): Promise<{ media: number; missing: number }> {
  const data = buildExportData();
  const { media, missing } = await collectMedia(data.data.gardens);
  if (media.length > 0) data.data.media = media;
  downloadJson(data);
  useStore.getState().setLastBackupDate(new Date().toISOString());
  return { media: media.length, missing };
}

// --- CSV Exports ---

function escapeCsv(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function downloadCsv(content: string, filename: string): void {
  const bom = "\uFEFF"; // UTF-8 BOM for Excel
  const blob = new Blob([bom + content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportHarvestsCsv(): void {
  const { harvests, gardens } = useStore.getState();
  const header = "Datum,Pflanze,Garten,Beet,Gewicht (g),Stück,Qualität,Notizen";
  const rows = harvests.map((h) => {
    const garden = gardens.find((g) => g.id === h.gardenId);
    const bed = garden?.beds.find((b) => b.id === h.bedId);
    return [
      h.date,
      escapeCsv(h.plantId),
      escapeCsv(garden?.name ?? ""),
      escapeCsv(bed?.name ?? ""),
      h.weightGrams ?? "",
      h.count ?? "",
      h.quality ?? "",
      escapeCsv(h.notes ?? ""),
    ].join(",");
  });
  downloadCsv([header, ...rows].join("\n"), `gardener-harvests-${new Date().getFullYear()}.csv`);
}

/**
 * The cost list as the Kosten page shows it: manual expenses plus the feed and
 * health log costs that count (after de-duplication), with their source — so
 * the CSV total equals the page total.
 */
export function buildCostsCsv(input: { expenses: Expense[]; feedEntries: FeedEntry[]; healthEvents: HealthEvent[] }, currency: Currency = "EUR"): { csv: string; rows: number } {
  const costs = getCosts({ ...input, period: null });
  const header = `Datum,Kategorie,Beschreibung,Betrag (${currency}),Quelle`;
  const lines = [
    ...input.expenses.map((e) => ({
      date: e.date,
      line: [e.date, escapeCsv(e.category), escapeCsv(e.description), (e.amountCents / 100).toFixed(2), costs.matchedExpenses[e.id] ? `expense+${costs.matchedExpenses[e.id]}` : "expense"].join(","),
    })),
    ...costs.logEntries.map((l) => ({
      date: l.date,
      line: [l.date, l.source === "feed" ? "animal_feed" : "veterinary", escapeCsv(l.label), l.cost.toFixed(2), l.source].join(","),
    })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  return { csv: [header, ...lines.map((l) => l.line)].join("\n"), rows: lines.length };
}

export function exportExpensesCsv(): void {
  const { expenses, feedEntries, healthEvents, currency } = useStore.getState();
  downloadCsv(buildCostsCsv({ expenses, feedEntries, healthEvents }, currency).csv, `gardener-expenses-${new Date().getFullYear()}.csv`);
}
