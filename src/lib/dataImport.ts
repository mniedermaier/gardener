import { useStore } from "@/store";
import { clampHouseholdSize, useAnalysisPrefs } from "@/store/analysisPrefs";
import { DEFAULT_METRIC_GRID_CM, isPlanTaskMode } from "@/store/settingsSlice";
import type { ProductType } from "@/types/animal";
import { SUPPORTED_LOCALES, type AppLocale } from "./deviceLocale";
import { isCurrency, isUnitSystem } from "./units";
import type { GardenerExport } from "./dataExport";
import { LIMITS, mergeGardenStates, normalizeGardens } from "./plantings";
import { isCellSize } from "./plantCounts";
import { plantMapOf } from "./plantCatalog";
import type { HarvestEntry } from "@/types/harvest";
import type { SiteImageMime } from "@/types/site";
import { siteImageRefs } from "./site";
import { photoKeyOf, putPhotoWithId, SITE_PHOTO_REF_RE } from "./photoStore";
import { base64ToBytes, HEAD_BYTES, IMAGE_LIMITS, sniffBytes } from "./image";
import { mirrorSiteImage } from "./nativeMedia";
import { clearSyncToken } from "./syncToken";
import { dedupeRunEntries } from "./waterEntries";
import { markSiteImageWritten, notifySiteImageStored, requestPersistentStorage } from "./siteMedia";

export type ImportMode = "overwrite" | "merge";

export interface ImportResult {
  success: boolean;
  error?: string;
  stats: {
    gardens: number;
    tasks: number;
    harvests: number;
    journalEntries: number;
    expenses: number;
    customPlants: number;
    seasonArchives: number;
    animals: number;
    animalProducts: number;
    feedEntries: number;
    healthEvents: number;
    seeds: number;
    soilTests: number;
    amendments: number;
    pests: number;
    waterEntries: number;
    pantryItems: number;
    /** 1 when analysis preferences (household size, prices) were applied. */
    analysisPrefs: number;
    /** Site images and thumbnails written from the backup's media section (§14). */
    media: number;
    /** Media items whose ref already had a blob on this device (first write wins; not an error). */
    mediaExisting: number;
    /** Media items rejected (bad ref, type, size, header, unreferenced) or not storable. */
    mediaSkipped: number;
  };
}

const EMPTY_STATS: ImportResult["stats"] = {
  gardens: 0, tasks: 0, harvests: 0, journalEntries: 0, expenses: 0,
  customPlants: 0, seasonArchives: 0, animals: 0, animalProducts: 0,
  feedEntries: 0, healthEvents: 0, seeds: 0, soilTests: 0, amendments: 0, pests: 0, waterEntries: 0, pantryItems: 0, analysisPrefs: 0,
  media: 0, mediaExisting: 0, mediaSkipped: 0,
};

type PrefsData = NonNullable<GardenerExport["data"]["analysisPrefs"]>;

/** Keeps only valid, non-negative price overrides from an untrusted backup. */
function cleanPrices(prices: unknown): Partial<Record<ProductType, number>> {
  const out: Partial<Record<ProductType, number>> = {};
  if (!prices || typeof prices !== "object") return out;
  for (const [k, v] of Object.entries(prices as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k as ProductType] = v;
  }
  return out;
}

/** Overwrite: the backup's preferences replace the current ones. */
function importPrefsOverwrite(prefs: PrefsData | undefined): number {
  if (!prefs || typeof prefs !== "object") return 0;
  useAnalysisPrefs.setState({
    householdSize: clampHouseholdSize(Number(prefs.householdSize)),
    productPrices: cleanPrices(prefs.productPrices),
  });
  return 1;
}

/** Merge: keep the current household size and prices, add price overrides that are not set yet. */
function importPrefsMerge(prefs: PrefsData | undefined): number {
  if (!prefs || typeof prefs !== "object") return 0;
  const current = useAnalysisPrefs.getState().productPrices;
  const incoming = cleanPrices(prefs.productPrices);
  const added = Object.keys(incoming).filter((k) => current[k as ProductType] === undefined);
  if (added.length === 0) return 0;
  useAnalysisPrefs.setState({ productPrices: { ...incoming, ...current } });
  return 1;
}

export function validateExportFile(json: unknown): json is GardenerExport {
  if (!json || typeof json !== "object") return false;
  const obj = json as Record<string, unknown>;
  if (obj.app !== "gardener") return false;
  if (typeof obj.version !== "number") return false;
  if (!obj.data || typeof obj.data !== "object") return false;
  const data = obj.data as Record<string, unknown>;
  if (!Array.isArray(data.gardens)) return false;
  return true;
}

const MEDIA_MIMES: readonly SiteImageMime[] = ["image/jpeg", "image/png", "image/webp"];
/** Base64 length of `bytes` bytes. */
const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;
/**
 * Base64 length caps, checked before decoding: exactly what the encoder may
 * store (6 MiB for an image, 512 KiB for a thumbnail), so every image this
 * app exported comes back.
 */
export const MEDIA_DATA_MAX = { image: base64Length(IMAGE_LIMITS.storedBytes), thumb: base64Length(IMAGE_LIMITS.thumbBytes) } as const;
/** More items than this is not a backup of this app (two per mapped garden). */
const MEDIA_ITEMS_MAX = 2_000;

type MediaStats = Pick<ImportResult["stats"], "media" | "mediaExisting" | "mediaSkipped">;

/** Decodes an image header without drawing it (the last check, §14): false when the browser cannot. */
async function decodes(blob: Blob): Promise<boolean> {
  if (typeof createImageBitmap !== "function") return false;
  try {
    const bitmap = await createImageBitmap(blob);
    bitmap.close?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the backup's site images (§14) before the store changes, so the map
 * never renders a ref whose blob is still being written. Untrusted input:
 * each item needs a site-image ref that a garden of the same file refers to,
 * a known mime equal to the type its magic bytes say, base64 within the cap
 * (checked before decoding), header dimensions within 3072 px (768 for a
 * thumbnail) and a successful decode. Written first-write-wins: an existing
 * ref is counted, never replaced. Never throws.
 */
export async function importMedia(media: unknown, referenced: ReadonlySet<string>): Promise<MediaStats> {
  const stats: MediaStats = { media: 0, mediaExisting: 0, mediaSkipped: 0 };
  if (!Array.isArray(media)) return stats;
  const seen = new Set<string>();
  for (const [i, item] of media.entries()) {
    if (i >= MEDIA_ITEMS_MAX) {
      stats.mediaSkipped += media.length - i;
      break;
    }
    const ok = await importMediaItem(item, referenced, seen);
    stats[ok]++;
  }
  if (stats.media > 0) requestPersistentStorage();
  return stats;
}

async function importMediaItem(item: unknown, referenced: ReadonlySet<string>, seen: Set<string>): Promise<keyof MediaStats> {
  if (!item || typeof item !== "object") return "mediaSkipped";
  const { ref, mime, data } = item as Record<string, unknown>;
  if (typeof ref !== "string" || !SITE_PHOTO_REF_RE.test(ref) || !referenced.has(ref) || seen.has(ref)) return "mediaSkipped";
  seen.add(ref);
  if (typeof mime !== "string" || !MEDIA_MIMES.includes(mime as SiteImageMime)) return "mediaSkipped";
  const thumb = ref.endsWith("-t");
  if (typeof data !== "string" || data.length > (thumb ? MEDIA_DATA_MAX.thumb : MEDIA_DATA_MAX.image)) return "mediaSkipped";
  const bytes = base64ToBytes(data);
  if (!bytes || bytes.length > (thumb ? IMAGE_LIMITS.thumbBytes : IMAGE_LIMITS.storedBytes)) return "mediaSkipped";
  const header = sniffBytes(bytes.subarray(0, HEAD_BYTES));
  if (typeof header === "string" || header.mime !== mime) return "mediaSkipped";
  const edge = thumb ? IMAGE_LIMITS.thumbEdge : IMAGE_LIMITS.edge;
  if (Math.max(header.width, header.height) > edge) return "mediaSkipped";
  const blob = new Blob([bytes as BlobPart], { type: header.mime });
  if (!(await decodes(blob))) return "mediaSkipped";
  try {
    markSiteImageWritten(ref);
    const written = await putPhotoWithId(ref, blob);
    if (!written) return "mediaExisting";
    await mirrorSiteImage(photoKeyOf(ref), blob);
    notifySiteImageStored(thumb ? ref.slice(0, -2) : ref);
    return "media";
  } catch {
    return "mediaSkipped";
  }
}

/**
 * Restores a backup. Async because its site images go to IndexedDB first
 * (§14); resolves with the result (never rejects for bad data: `success`
 * false with the error).
 */
export async function importAllData(
  exported: GardenerExport,
  mode: ImportMode,
): Promise<ImportResult> {
  const { data } = exported;

  try {
    // Untrusted input: sanitised once here; the refs its gardens keep decide which media may be stored.
    const normalized = normalizeGardens(data.gardens ?? [], data.seasonArchives ?? []);
    const mediaStats = await importMedia(data.media, siteImageRefs(normalized.gardens));
    const result = mode === "overwrite" ? importOverwrite(data, normalized) : importMerge(data, useStore.getState());
    return { ...result, stats: { ...result.stats, ...mediaStats } };
  } catch (e) {
    return { success: false, error: String(e), stats: EMPTY_STATS };
  }
}

/**
 * Harvests from a file are untrusted: a `plantingId` (design §6.3) is kept only
 * when it is a string of at most LIMITS.id characters; otherwise the entry stays
 * and only the link is dropped (analytics then attribute it by bed, crop and day).
 */
export function sanitizeHarvestLinks(harvests: HarvestEntry[]): HarvestEntry[] {
  return harvests.map((h) => {
    if (!h || typeof h !== "object" || !("plantingId" in h)) return h;
    const id: unknown = h.plantingId;
    if (typeof id === "string" && id.length > 0 && id.length <= LIMITS.id) return h;
    const { plantingId: _drop, ...rest } = h;
    void _drop;
    return rest;
  });
}

function importOverwrite(data: GardenerExport["data"], normalized: ReturnType<typeof normalizeGardens>): ImportResult {
  const set = useStore.setState;
  // Untrusted input (normalised by the caller): plantings sanitised, v1 gardens grouped into plantings, archives mapped.

  // Settings first, collections and settings in one write: the plan task
  // subscription (store/planTaskSync.ts) must never see the imported plantings
  // with the device's old mode or frost date (a "suggest only" backup would
  // otherwise get its tasks created on an "auto" device).
  const current = useStore.getState();
  const s = data.settings;
  const settings = s ? {
    // An unknown locale (newer app version, hand-edited file) keeps the current one.
    locale: SUPPORTED_LOCALES.includes(s.locale as AppLocale) ? (s.locale as AppLocale) : current.locale,
    lastFrostDate: s.lastFrostDate ?? "2026-05-15",
    // Out of range (0, a string, a hand-edited file) would zero every forecast: keep the current value.
    gridCellSizeCm: s.gridCellSizeCm === undefined ? DEFAULT_METRIC_GRID_CM : isCellSize(s.gridCellSizeCm) ? s.gridCellSizeCm : current.gridCellSizeCm,
    // Unknown or missing values (older backup, newer app, hand-edited file) keep the current setting.
    unitSystem: isUnitSystem(s.unitSystem) ? s.unitSystem : current.unitSystem,
    currency: isCurrency(s.currency) ? s.currency : current.currency,
    locationLat: s.locationLat ?? null,
    locationLon: s.locationLon ?? null,
    locationName: s.locationName ?? "",
    locationRegion: s.locationRegion ?? "",
    theme: (s.theme as "light" | "dark" | "system") ?? "system",
    planTaskMode: isPlanTaskMode(s.planTaskMode) ? s.planTaskMode : current.planTaskMode,
    showSiteImageOnDashboard: typeof s.showSiteImageOnDashboard === "boolean" ? s.showSiteImageOnDashboard : current.showSiteImageOnDashboard,
    ...(s.alerts ? { alerts: { ...current.alerts, ...s.alerts } } : {}),
  } : {};

  set({
    ...settings,
    gardens: normalized.gardens,
    // Undo snapshots taken before the import would overwrite it (hooks/useUndo.ts guardUndo).
    syncEpoch: current.syncEpoch + 1,
    activeGardenId: normalized.gardens[0]?.id ?? null,
    tasks: data.tasks ?? [],
    harvests: sanitizeHarvestLinks(data.harvests ?? []),
    journalEntries: data.journalEntries ?? [],
    expenses: data.expenses ?? [],
    customPlants: data.customPlants ?? [],
    seasonArchives: normalized.archives,
    animals: data.animals ?? [],
    animalProducts: data.animalProducts ?? [],
    feedEntries: data.feedEntries ?? [],
    healthEvents: data.healthEvents ?? [],
    seeds: data.seeds ?? [],
    soilTests: data.soilTests ?? [],
    amendments: data.amendments ?? [],
    pests: data.pests ?? [],
    waterEntries: data.waterEntries ?? [],
    pantryItems: data.pantryItems ?? [],
    weatherHistory: data.weatherHistory ?? [],
  });

  return {
    success: true,
    stats: {
      gardens: normalized.gardens.length,
      tasks: data.tasks?.length ?? 0,
      harvests: data.harvests?.length ?? 0,
      journalEntries: data.journalEntries?.length ?? 0,
      expenses: data.expenses?.length ?? 0,
      customPlants: data.customPlants?.length ?? 0,
      seasonArchives: normalized.archives.length,
      animals: data.animals?.length ?? 0,
      animalProducts: data.animalProducts?.length ?? 0,
      feedEntries: data.feedEntries?.length ?? 0,
      healthEvents: data.healthEvents?.length ?? 0,
      seeds: data.seeds?.length ?? 0,
      soilTests: data.soilTests?.length ?? 0,
      amendments: data.amendments?.length ?? 0,
      pests: data.pests?.length ?? 0,
      waterEntries: data.waterEntries?.length ?? 0,
      pantryItems: data.pantryItems?.length ?? 0,
      analysisPrefs: importPrefsOverwrite(data.analysisPrefs),
      media: 0, mediaExisting: 0, mediaSkipped: 0,
    },
  };
}

function importMerge(
  data: GardenerExport["data"],
  current: ReturnType<typeof useStore.getState>,
): ImportResult {
  const set = useStore.setState;

  // Merge arrays by ID (keep existing, add new)
  const mergeById = <T extends { id: string }>(existing: T[], incoming: T[]): T[] => {
    const existingIds = new Set(existing.map((item) => item.id));
    const newItems = incoming.filter((item) => !existingIds.has(item.id));
    return [...existing, ...newItems];
  };

  const mergedTasks = mergeById(current.tasks, data.tasks ?? []);
  const mergedHarvests = mergeById(current.harvests, sanitizeHarvestLinks(data.harvests ?? []));
  const mergedJournal = mergeById(current.journalEntries, data.journalEntries ?? []);
  const mergedExpenses = mergeById(current.expenses, data.expenses ?? []);
  const mergedCustomPlants = mergeById(current.customPlants, data.customPlants ?? []);
  const mergedAnimals = mergeById(current.animals, data.animals ?? []);
  const mergedAnimalProducts = mergeById(current.animalProducts, data.animalProducts ?? []);
  const mergedFeedEntries = mergeById(current.feedEntries, data.feedEntries ?? []);
  const mergedHealthEvents = mergeById(current.healthEvents, data.healthEvents ?? []);
  const mergedSeeds = mergeById(current.seeds, data.seeds ?? []);
  const mergedSoilTests = mergeById(current.soilTests, data.soilTests ?? []);
  const mergedAmendments = mergeById(current.amendments, data.amendments ?? []);
  const mergedPests = mergeById(current.pests, data.pests ?? []);
  // One entry per irrigation run: the same run logged here and in the backup counts once (the older entry).
  const mergedWaterEntries = dedupeRunEntries(mergeById(current.waterEntries, data.waterEntries ?? []));
  const mergedPantryItems = mergeById(current.pantryItems, data.pantryItems ?? []);

  // Gardens and archives: incoming data is normalised; gardens on both sides
  // merge per planting (mergeGarden: bed union, local bed fields, newer
  // updatedAt wins per planting, double claims resolved), new ones are added.
  // Archives merge by gardenId+season (local wins, mapped bed ids unioned) and
  // are mapped into the merged gardens.
  // This device's cell size and plants, for the grid rule's size race (design plant-counts §6.3).
  const merged = mergeGardenStates(
    { gardens: current.gardens, archives: current.seasonArchives },
    { gardens: data.gardens ?? [], archives: data.seasonArchives ?? [] },
    Date.now(),
    current.gridCellSizeCm,
    plantMapOf(mergedCustomPlants),
  );
  const mergedGardens = merged.gardens;
  const mergedArchives = merged.archives;

  // Weather: merge by date
  const existingDates = new Set(current.weatherHistory.map((w) => w.date));
  const newWeather = (data.weatherHistory ?? []).filter((w) => !existingDates.has(w.date));
  const mergedWeather = [...current.weatherHistory, ...newWeather]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 365);

  set({
    gardens: mergedGardens,
    syncEpoch: current.syncEpoch + 1,
    tasks: mergedTasks,
    harvests: mergedHarvests,
    journalEntries: mergedJournal,
    expenses: mergedExpenses,
    customPlants: mergedCustomPlants,
    animals: mergedAnimals,
    animalProducts: mergedAnimalProducts,
    feedEntries: mergedFeedEntries,
    healthEvents: mergedHealthEvents,
    seeds: mergedSeeds,
    soilTests: mergedSoilTests,
    amendments: mergedAmendments,
    pests: mergedPests,
    waterEntries: mergedWaterEntries,
    pantryItems: mergedPantryItems,
    seasonArchives: mergedArchives,
    weatherHistory: mergedWeather,
  });

  return {
    success: true,
    stats: {
      gardens: mergedGardens.length - current.gardens.length,
      tasks: mergedTasks.length - current.tasks.length,
      harvests: mergedHarvests.length - current.harvests.length,
      journalEntries: mergedJournal.length - current.journalEntries.length,
      expenses: mergedExpenses.length - current.expenses.length,
      customPlants: mergedCustomPlants.length - current.customPlants.length,
      seasonArchives: mergedArchives.length - current.seasonArchives.length,
      animals: mergedAnimals.length - current.animals.length,
      animalProducts: mergedAnimalProducts.length - current.animalProducts.length,
      feedEntries: mergedFeedEntries.length - current.feedEntries.length,
      healthEvents: mergedHealthEvents.length - current.healthEvents.length,
      seeds: mergedSeeds.length - current.seeds.length,
      soilTests: mergedSoilTests.length - current.soilTests.length,
      amendments: mergedAmendments.length - current.amendments.length,
      pests: mergedPests.length - current.pests.length,
      waterEntries: mergedWaterEntries.length - current.waterEntries.length,
      pantryItems: mergedPantryItems.length - current.pantryItems.length,
      analysisPrefs: importPrefsMerge(data.analysisPrefs),
      media: 0, mediaExisting: 0, mediaSkipped: 0,
    },
  };
}

export function clearAllData(): void {
  localStorage.removeItem("gardener-storage");
  sessionStorage.removeItem("gardener-weather");
  // The sync token is a credential kept outside the store (lib/syncToken.ts): it goes too.
  clearSyncToken();
  window.location.reload();
}
