import { describe, it, expect, beforeEach } from "vitest";
import { buildExportData, type GardenerExport } from "@/lib/dataExport";
import { importAllData, validateExportFile } from "@/lib/dataImport";
import { useAnalysisPrefs } from "@/store/analysisPrefs";
import { useStore } from "@/store";
import type { Garden, SeasonArchive, SiteObject } from "@/types/garden";
import { EPOCH, hashCells, hasNoDoubleClaims, normalizeGardens } from "@/lib/plantings";
import { archiveGardenSeason, c, checkInvariants, clone, v5Garden } from "./plantingsFixtures";

/**
 * A backup file. v2 (current) gardens carry plantings + cellsSig + derived
 * cells; v1 gardens carry cells only (see v1Gardens / v2Gardens below).
 */
function makeExport(overrides: Partial<GardenerExport["data"]> = {}, version: 1 | 2 = 2): GardenerExport {
  return {
    version,
    exportedAt: new Date().toISOString(),
    app: "gardener",
    data: {
      gardens: [],
      tasks: [],
      harvests: [],
      journalEntries: [],
      expenses: [],
      customPlants: [],
      seasonArchives: [],
      animals: [],
      animalProducts: [],
      feedEntries: [],
      healthEvents: [],
      seeds: [],
      soilTests: [],
      amendments: [],
      pests: [],
      waterEntries: [],
      pantryItems: [],
      media: [],
      settings: {
        locale: "de",
        lastFrostDate: "2026-05-15",
        gridCellSizeCm: 30,
        unitSystem: "metric",
        currency: "EUR",
        locationLat: null,
        locationLon: null,
        locationName: "",
        theme: "system",
        alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
        planTaskMode: "auto",
      },
      weatherHistory: [],
      analysisPrefs: { householdSize: 2, productPrices: {} },
      ...overrides,
    },
  };
}

describe("Data export", () => {
  it("should build valid export data", () => {
    const data = buildExportData();
    expect(data.version).toBe(2);
    expect(data.app).toBe("gardener");
    expect(data.exportedAt).toBeTruthy();
    expect(Array.isArray(data.data.gardens)).toBe(true);
    expect(Array.isArray(data.data.tasks)).toBe(true);
    expect(Array.isArray(data.data.harvests)).toBe(true);
    expect(data.data.settings).toBeTruthy();
  });

  it("should include all data sections", () => {
    const data = buildExportData();
    expect(data.data).toHaveProperty("gardens");
    expect(data.data).toHaveProperty("tasks");
    expect(data.data).toHaveProperty("harvests");
    expect(data.data).toHaveProperty("journalEntries");
    expect(data.data).toHaveProperty("expenses");
    expect(data.data).toHaveProperty("customPlants");
    expect(data.data).toHaveProperty("seasonArchives");
    expect(data.data).toHaveProperty("weatherHistory");
    expect(data.data).toHaveProperty("settings");
    expect(data.data).toHaveProperty("analysisPrefs");
  });
});

describe("Analysis preferences in backups", () => {
  beforeEach(() => useAnalysisPrefs.setState({ householdSize: 2, productPrices: {} }));

  it("both import modes bump syncEpoch, so undo snapshots from before the import are refused", async () => {
    useStore.setState({ syncEpoch: 4 });
    await importAllData(makeExport(), "overwrite");
    expect(useStore.getState().syncEpoch).toBe(5);
    await importAllData(makeExport(), "merge");
    expect(useStore.getState().syncEpoch).toBe(6);
  });

  it("exports household size and price overrides", () => {
    useAnalysisPrefs.setState({ householdSize: 4, productPrices: { eggs: 0.5 } });
    expect(buildExportData().data.analysisPrefs).toEqual({ householdSize: 4, productPrices: { eggs: 0.5 } });
  });

  it("overwrite import replaces them", async () => {
    const result = await importAllData(makeExport({ analysisPrefs: { householdSize: 5, productPrices: { honey: 9 } } }), "overwrite");
    expect(result.stats.analysisPrefs).toBe(1);
    expect(useAnalysisPrefs.getState().householdSize).toBe(5);
    expect(useAnalysisPrefs.getState().productPrices).toEqual({ honey: 9 });
  });

  it("merge import keeps current values and adds missing prices", async () => {
    useAnalysisPrefs.setState({ householdSize: 3, productPrices: { eggs: 0.4 } });
    await importAllData(makeExport({ analysisPrefs: { householdSize: 6, productPrices: { eggs: 1, honey: 9 } } }), "merge");
    expect(useAnalysisPrefs.getState().householdSize).toBe(3);
    expect(useAnalysisPrefs.getState().productPrices).toEqual({ eggs: 0.4, honey: 9 });
  });

  it("old backups without the field still import and leave prefs untouched", async () => {
    useAnalysisPrefs.setState({ householdSize: 3, productPrices: { eggs: 0.4 } });
    const old = makeExport();
    delete old.data.analysisPrefs;
    const result = await importAllData(old, "overwrite");
    expect(result.success).toBe(true);
    expect(result.stats.analysisPrefs).toBe(0);
    expect(useAnalysisPrefs.getState().householdSize).toBe(3);
  });
});

describe("Data import validation", () => {
  it("should accept valid export file", () => {
    expect(validateExportFile(makeExport())).toBe(true);
  });

  it("should accept export with data", () => {
    const withData = makeExport({
      gardens: [{ id: "g1", name: "Test", beds: [], season: "2026", createdAt: "", updatedAt: "" }],
      harvests: [{ id: "h1", gardenId: "g1", bedId: "b1", plantId: "tomato", date: "2026-01-01", quality: 3 }],
    });
    expect(validateExportFile(withData)).toBe(true);
  });

  it("should reject null", () => {
    expect(validateExportFile(null)).toBe(false);
  });

  it("should reject empty object", () => {
    expect(validateExportFile({})).toBe(false);
  });

  it("should reject wrong app name", () => {
    expect(validateExportFile({ app: "other", version: 1, data: { gardens: [] } })).toBe(false);
  });

  it("should reject missing data", () => {
    expect(validateExportFile({ app: "gardener", version: 1 })).toBe(false);
  });

  it("should reject missing gardens array", () => {
    expect(validateExportFile({ app: "gardener", version: 1, data: {} })).toBe(false);
  });

  it("should reject string input", () => {
    expect(validateExportFile("string")).toBe(false);
  });

  it("should reject number input", () => {
    expect(validateExportFile(42)).toBe(false);
  });
});

describe("Imported language", () => {
  const withLocale = (locale: string) => {
    const file = makeExport();
    file.data.settings = { ...file.data.settings!, locale };
    return file;
  };

  it("takes a supported language from the backup, Swedish included", async () => {
    useStore.setState({ locale: "de" });
    await importAllData(withLocale("sv"), "overwrite");
    expect(useStore.getState().locale).toBe("sv");
  });

  it("keeps the current language when the backup names an unknown one", async () => {
    useStore.setState({ locale: "fr" });
    await importAllData(withLocale("xx"), "overwrite");
    expect(useStore.getState().locale).toBe("fr");
  });
});

describe("Water entries logged from irrigation runs", () => {
  const entry = { id: "w1", bedId: "b1", gardenId: "g1", date: "2027-06-01", liters: 42, method: "drip" as const, duration: 25, irrigationRunId: "ha-00000000000000a1@2027-06-01T04:00:00.000Z" };

  it("export carries the run id, and both import modes keep it", async () => {
    useStore.setState({ waterEntries: [entry] });
    expect(buildExportData().data.waterEntries).toEqual([entry]);
    useStore.setState({ waterEntries: [] });
    await importAllData(makeExport({ waterEntries: [entry] }), "overwrite");
    expect(useStore.getState().waterEntries).toEqual([entry]);
    useStore.setState({ waterEntries: [] });
    await importAllData(makeExport({ waterEntries: [entry] }), "merge");
    expect(useStore.getState().waterEntries).toEqual([entry]);
  });
});

describe("Merge import of irrigation run entries", () => {
  it("the same run in the backup and here is one entry (the older)", async () => {
    const run = "ha-00000000000000a1@2027-06-01T04:00:00.000Z";
    const mine = { id: "water-1700000000900", bedId: "b1", gardenId: "g1", date: "2027-06-01", liters: 42, method: "drip" as const, irrigationRunId: run };
    const theirs = { ...mine, id: "water-1700000000200", liters: 41 };
    useStore.setState({ waterEntries: [mine] });
    await importAllData(makeExport({ waterEntries: [theirs] }), "merge");
    expect(useStore.getState().waterEntries).toEqual([theirs]);
  });
});

describe("Imported units and currency", () => {
  const withSettings = (patch: Record<string, unknown>) => {
    const file = makeExport();
    file.data.settings = { ...file.data.settings!, ...patch };
    return file;
  };

  it("exports both settings", () => {
    useStore.setState({ unitSystem: "imperial", currency: "USD" });
    const { settings } = buildExportData().data;
    expect(settings.unitSystem).toBe("imperial");
    expect(settings.currency).toBe("USD");
  });

  it("takes valid values from the backup", async () => {
    useStore.setState({ unitSystem: "metric", currency: "EUR" });
    await importAllData(withSettings({ unitSystem: "imperial", currency: "GBP" }), "overwrite");
    expect(useStore.getState().unitSystem).toBe("imperial");
    expect(useStore.getState().currency).toBe("GBP");
  });

  it("keeps the current settings for unknown or missing values", async () => {
    useStore.setState({ unitSystem: "imperial", currency: "SEK" });
    await importAllData(withSettings({ unitSystem: "nautical", currency: "XYZ" }), "overwrite");
    expect(useStore.getState().unitSystem).toBe("imperial");
    expect(useStore.getState().currency).toBe("SEK");

    // A backup from before the setting existed.
    await importAllData(withSettings({ unitSystem: undefined, currency: undefined }), "overwrite");
    expect(useStore.getState().unitSystem).toBe("imperial");
    expect(useStore.getState().currency).toBe("SEK");
  });
});

describe("The dashboard map settings in backups", () => {
  it("exports and imports showSiteImageOnDashboard, never siteHintDismissed", async () => {
    useStore.setState({ showSiteImageOnDashboard: false, siteHintDismissed: true });
    const file = buildExportData();
    expect(file.data.settings.showSiteImageOnDashboard).toBe(false);
    expect(file.data.settings).not.toHaveProperty("siteHintDismissed");

    useStore.setState({ showSiteImageOnDashboard: true, siteHintDismissed: false });
    await importAllData(file, "overwrite");
    expect(useStore.getState().showSiteImageOnDashboard).toBe(false);
    // The device's own hint state stays as it was.
    expect(useStore.getState().siteHintDismissed).toBe(false);
  });

  it("keeps the current value for a backup from before the setting", async () => {
    useStore.setState({ showSiteImageOnDashboard: false });
    const file = makeExport();
    file.data.settings = { ...file.data.settings!, showSiteImageOnDashboard: undefined };
    await importAllData(file, "overwrite");
    expect(useStore.getState().showSiteImageOnDashboard).toBe(false);
  });
});

// --- plantings in backups (format v2) ----------------------------------------------------

/** v1 fixture: gardens as an app before plantings wrote them. */
const v1Gardens = (): Garden[] => [v5Garden()];
/** v2 fixture: the same gardens as the current app writes them. */
const v2Gardens = (): Garden[] => normalizeGardens(v1Gardens(), []).gardens;

describe("Backups with plantings", () => {
  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [], activeGardenId: null });
  });

  it("a v1 backup imports normalised: plantings grouped from cells, cells unchanged", async () => {
    const backup = makeExport({ gardens: v1Gardens() }, 1);
    expect((await importAllData(backup, "overwrite")).success).toBe(true);
    const { gardens } = useStore.getState();
    checkInvariants(gardens);
    gardens[0].beds.forEach((b, i) => {
      const inBounds = backup.data.gardens[0].beds[i].cells.filter((cl) => cl.cellX < b.width && cl.cellY < b.height);
      expect(hashCells(b.cells)).toBe(hashCells(inBounds));
      for (const p of b.plantings) expect(p.updatedAt).toBe(EPOCH);
    });
  });

  it("v2 round trip: export → overwrite import gives the same gardens, with plantings, cellsSig and cells", async () => {
    useStore.setState({ gardens: v2Gardens() });
    const s = useStore.getState();
    s.setCell("g1", "b1", { cellX: 3, cellY: 1, plantId: "radish" });
    const exported = clone(buildExportData());
    expect(exported.version).toBe(2);
    const g = exported.data.gardens[0];
    expect(g.beds[0].plantings.length).toBeGreaterThan(0);
    expect(g.beds[0].cellsSig).toBe(hashCells(g.beds[0].cells));
    const before = clone(useStore.getState().gardens);
    useStore.setState({ gardens: [] });
    await importAllData(exported, "overwrite");
    expect(useStore.getState().gardens).toEqual(before);
  });

  it("a v1 backup merged over a state with edits keeps the edits (backup rows are EPOCH)", async () => {
    useStore.setState({ gardens: v2Gardens() });
    const s = useStore.getState();
    s.updateCell("g1", "b1", 3, 0, { variety: "Genovese" }); // basil at 3-0 is its own block: edited in place
    s.setCell("g1", "b1", { cellX: 3, cellY: 1, plantId: "radish" });
    const edited = clone(useStore.getState().gardens);
    const editedBasil = edited[0].beds[0].plantings.find((p) => p.variety === "Genovese")!;
    expect(editedBasil.id).toMatch(/^pl-m-g1-b1-/); // the id survived the edit
    expect(editedBasil.updatedAt).not.toBe(EPOCH);

    const backup = makeExport({ gardens: v1Gardens() }, 1);
    // the backup normalises to the same pl-m ids, with EPOCH
    const backupNormalized = normalizeGardens(clone(backup.data.gardens), []).gardens;
    const backupBasil = backupNormalized[0].beds[0].plantings.find((p) => p.id === editedBasil.id)!;
    expect(backupBasil.updatedAt).toBe(EPOCH);
    expect(backupBasil.variety).toBeUndefined();

    await importAllData(backup, "merge");
    const after = useStore.getState().gardens;
    expect(after).toEqual(edited);
    checkInvariants(after);
  });

  it("a garden only in the backup is added normalised by merge", async () => {
    useStore.setState({ gardens: v2Gardens() });
    const other = { ...v5Garden(), id: "g7", beds: [{ ...v5Garden().beds[0], id: "b7" }] };
    await importAllData(makeExport({ gardens: [other] }, 1), "merge");
    const gardens = useStore.getState().gardens;
    expect(gardens.map((g) => g.id)).toEqual(["g1", "g7"]);
    checkInvariants(gardens);
  });

  it("export after PR 4: archives in history keep their headers with beds: [], partial ones their unmapped beds; restore keeps the list", async () => {
    // State an older (PR 1–3) build leaves behind: two seasons ended, both archives with full bed copies.
    const g0 = v2Gardens()[0];
    const first = archiveGardenSeason(g0, new Date(2025, 9, 1, 12));
    const second = archiveGardenSeason(first.garden, new Date(2026, 9, 1, 12));
    // A partially mapped archive: b2 was mapped, "gone" no longer exists.
    const partial: SeasonArchive = {
      season: "2023", gardenId: "g1", gardenName: "G", archivedAt: "2023-10-01T12:00:00.000Z", mappedBedIds: ["b2"],
      beds: [{ ...clone(g0.beds[1]), cells: [] }, { ...clone(g0.beds[0]), id: "gone", name: "Gone", cells: [c(0, 0, "onion")] }],
    };
    useStore.setState({ gardens: [second.garden], seasonArchives: [first.archive, second.archive, partial] });
    expect(first.archive.beds).toHaveLength(2);

    const exported = clone(buildExportData());
    const archives = exported.data.seasonArchives;
    expect(archives.map((a) => a.season)).toEqual([first.archive.season, second.archive.season, "2023"]);
    for (const [i, original] of [first.archive, second.archive].entries()) {
      const { beds: _beds, ...header } = original;
      void _beds;
      expect(archives[i]).toEqual({ ...header, beds: [] });
    }
    expect(archives[2].beds.map((b) => b.id)).toEqual(["gone"]);

    useStore.setState({ gardens: [], seasonArchives: [] });
    await importAllData(exported, "overwrite");
    expect(useStore.getState().seasonArchives).toEqual(archives);
  });

  it("an older build importing such an export does not throw", () => {
    const archived = archiveGardenSeason(v2Gardens()[0], new Date(2026, 9, 1, 12));
    useStore.setState({ gardens: [archived.garden], seasonArchives: [archived.archive] });
    const file: unknown = JSON.parse(JSON.stringify(buildExportData()));
    expect(validateExportFile(file)).toBe(true);
    const data = (file as GardenerExport).data;
    // Pre-v6 builds: the import assigns the arrays; the archive list counts beds and cells per archive.
    expect(() => data.seasonArchives.map((a) => [a.beds.length, a.beds.reduce((n, b) => n + b.cells.length, 0)])).not.toThrow();
    expect(data.seasonArchives.map((a) => a.beds.length)).toEqual([0]);
    // PR 1–3 builds: their normaliser keeps archive beds and skips archives in history, so nothing changes.
    const older = normalizeGardens(data.gardens, data.seasonArchives, { keepArchiveBeds: true });
    expect(older.gardens).toEqual(normalizeGardens(data.gardens, []).gardens);
    expect(older.archives).toEqual(data.seasonArchives);
  });

  it("a v1 backup with an archive: the archive is kept and converted into history", async () => {
    const g = v5Garden();
    const archive: SeasonArchive = { season: "2025", gardenId: "g1", gardenName: "G", beds: [{ ...clone(g.beds[0]), cells: [c(0, 0, "pea")] }], archivedAt: "2025-10-01T12:00:00.000Z" };
    await importAllData(makeExport({ gardens: [g], seasonArchives: [archive] }, 1), "overwrite");
    const st = useStore.getState();
    expect(st.seasonArchives).toHaveLength(1);
    expect(st.seasonArchives[0].mappedBedIds).toEqual(["b1"]);
    expect(st.gardens[0].beds[0].plantings.find((p) => p.plantId === "pea")).toMatchObject({ status: "cleared", clearedDate: "2025-10-01", origin: "archive" });
  });

  it("merge import keys archives by gardenId-season", async () => {
    const a = (season: string): SeasonArchive => ({ season, gardenId: "g1", gardenName: "G", beds: [], archivedAt: `${season}-10-01T00:00:00.000Z` });
    useStore.setState({ gardens: v2Gardens(), seasonArchives: [a("2024")] });
    const result = await importAllData(makeExport({ gardens: [], seasonArchives: [a("2024"), a("2023")] }), "merge");
    expect(useStore.getState().seasonArchives.map((x) => x.season)).toEqual(["2024", "2023"]);
    expect(result.stats.seasonArchives).toBe(1);
  });
});

describe("Merge import per planting (design PR 2)", () => {
  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [], activeGardenId: null });
  });

  const T = "2026-06-10T10:00:00.000Z";

  it("a garden on both sides merges per planting instead of keeping the local copy wholesale", async () => {
    useStore.setState({ gardens: v2Gardens() });
    useStore.getState().updateCell("g1", "b1", 3, 0, { variety: "Genovese" }); // local real edit
    const local = clone(useStore.getState().gardens);

    // The backup: another bed name, a newer edit of a shared planting, a plan and a new bed.
    const other = clone(v2Gardens());
    const b1 = other[0].beds[0];
    b1.name = "Backup name";
    const tomato = b1.plantings.find((p) => p.plantId === "tomato" && p.variety === "Matina")!;
    Object.assign(tomato, { notes: "staked", updatedAt: T });
    b1.plantings.push({ id: "pl-plan", plantId: "lettuce", cells: ["1-2"], status: "planned", plannedDate: "2027-04-01", updatedAt: T });
    other[0].beds.push({ ...clone(other[0].beds[1]), id: "b3", name: "Backup bed", plantings: [] });

    await importAllData(makeExport({ gardens: other }), "merge");
    const after = useStore.getState().gardens;
    checkInvariants(after);
    expect(after).toHaveLength(1);
    const merged = after[0].beds[0];
    expect(merged.name).toBe(local[0].beds[0].name); // local bed fields win
    expect(merged.plantings.find((p) => p.id === tomato.id)!.notes).toBe("staked"); // newer updatedAt wins
    expect(merged.plantings.find((p) => p.variety === "Genovese")).toBeDefined(); // the local edit stays
    expect(merged.plantings.find((p) => p.id === "pl-plan")).toMatchObject({ status: "planned" });
    expect(merged.cells.filter((cl) => cl.notes === "staked").length).toBeGreaterThan(0);
    expect(after[0].beds.map((b) => b.id)).toEqual(["b1", "b2", "b3"]);
  });

  it("a backup crop in a cell the local side also planted: no double claim, the later real planting wins", async () => {
    useStore.setState({ gardens: v2Gardens() });
    useStore.getState().setCell("g1", "b1", { cellX: 3, cellY: 1, plantId: "radish", plantedDate: "2026-05-01" });
    const other = clone(v2Gardens());
    other[0].beds[0].plantings.push({ id: "pl-kale", plantId: "kale", cells: ["3-1"], status: "growing", plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T });
    await importAllData(makeExport({ gardens: other }), "merge");
    const b = useStore.getState().gardens[0].beds[0];
    checkInvariants(useStore.getState().gardens);
    expect(hasNoDoubleClaims(b.plantings)).toBe(true);
    expect(b.cells.find((cl) => cl.cellX === 3 && cl.cellY === 1)!.plantId).toBe("kale");
    expect(b.plantings.find((p) => p.plantId === "radish")).toMatchObject({ status: "cleared", clearedDate: "2026-06-01" });
  });

  it("a backup made after ending the season brings its history and archive into the local garden", async () => {
    useStore.setState({ gardens: v2Gardens() });
    const archived = archiveGardenSeason(clone(v2Gardens()[0]), new Date(2026, 9, 1, 12));
    const result = await importAllData(makeExport({ gardens: [archived.garden], seasonArchives: [archived.archive] }), "merge");
    const st = useStore.getState();
    checkInvariants(st.gardens);
    expect(result.stats.seasonArchives).toBe(1);
    expect(st.seasonArchives[0]).toMatchObject({ inHistory: true, season: "2026" });
    expect(st.gardens[0].beds[0].plantings.every((p) => p.status === "cleared")).toBe(true);
  });
});


describe("Harvest links to plantings (design §6.3)", () => {
  const initial = useStore.getState();
  beforeEach(() => useStore.setState(initial, true));

  const linked = { id: "h-1", gardenId: "g", bedId: "b", plantId: "tomato", plantingId: "pl-1", date: "2026-08-01", weightGrams: 800 };
  const plain = { id: "h-2", gardenId: "g", bedId: "b", plantId: "tomato", date: "2026-08-02", weightGrams: 300 };

  it("export → overwrite import keeps plantingId (JSON round trip)", async () => {
    useStore.setState({ harvests: [linked, plain] });
    const file = JSON.parse(JSON.stringify(buildExportData())) as GardenerExport;
    expect(file.data.harvests[0].plantingId).toBe("pl-1");
    useStore.setState({ harvests: [] });
    expect((await importAllData(file, "overwrite")).success).toBe(true);
    expect(useStore.getState().harvests).toEqual([linked, plain]);
  });

  it("merge import keeps plantingId on new entries", async () => {
    useStore.setState({ harvests: [plain] });
    await importAllData(makeExport({ harvests: [linked, plain] }), "merge");
    expect(useStore.getState().harvests.find((h) => h.id === "h-1")?.plantingId).toBe("pl-1");
  });

  it("an over-long or non-string plantingId is dropped, the entry stays", async () => {
    const long = { ...linked, id: "h-3", plantingId: "x".repeat(129) };
    const numeric = { ...linked, id: "h-4", plantingId: 7 as unknown as string };
    await importAllData(makeExport({ harvests: [long, numeric, linked] }), "overwrite");
    const got = useStore.getState().harvests;
    expect(got).toHaveLength(3);
    expect(got.map((h) => "plantingId" in h)).toEqual([false, false, true]);
    expect(got[0]).toEqual({ id: "h-3", gardenId: "g", bedId: "b", plantId: "tomato", date: "2026-08-01", weightGrams: 800 });
  });
});

// --- property map in backups (docs/design/property-map.md §14) ----------------------------------

describe("Backups with a property map", () => {
  const T1 = "2026-06-01T10:00:00.000Z";
  const T2 = "2026-06-02T10:00:00.000Z";
  const pot = (id: string, x: number, updatedAt: string): SiteObject =>
    ({ id, kind: "pot", x, y: 0, rotationDeg: 0, z: 300, diameterCm: 40, updatedAt });
  const withSite = (objects: SiteObject[], extra: Partial<Garden> = {}): Garden => {
    const [g] = v2Gardens();
    const placement: SiteObject = { id: `so-bed-${g.beds[0].id}`, kind: "bed", bedId: g.beds[0].id, x: 0, y: 0, rotationDeg: 0, z: 200, updatedAt: T1 };
    return { ...g, site: { version: 1, objects: [placement, ...objects], northDeg: 10, snapStepCm: 50, snap: true, updatedAt: T1 }, ...extra };
  };

  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [], activeGardenId: null });
  });

  it("v2 round trip keeps site and siteRemovedAt", async () => {
    const garden = withSite([pot("p", 5, T1)], { siteRemovedAt: "2026-05-01T00:00:00.000Z" });
    useStore.setState({ gardens: [garden] });
    const file = JSON.parse(JSON.stringify(buildExportData())) as GardenerExport;
    expect(file.version).toBe(2);
    expect(file.data.gardens[0].site).toEqual(garden.site);
    useStore.setState({ gardens: [] });
    expect((await importAllData(file, "overwrite")).success).toBe(true);
    const [restored] = useStore.getState().gardens;
    expect(restored.site).toEqual(garden.site);
    expect(restored.siteRemovedAt).toBe("2026-05-01T00:00:00.000Z");
  });

  it("an imported site is sanitised: orphan placements, unknown kinds and fields go", async () => {
    const garden = withSite([pot("p", 5, T1), { ...pot("q", 1, T1), kind: "ufo" } as never]);
    (garden.site!.objects[1] as unknown as Record<string, unknown>).junk = "x";
    garden.site!.objects.push({ id: "so-bed-gone", kind: "bed", bedId: "gone", x: 0, y: 0, rotationDeg: 0, z: 200, updatedAt: T1 });
    await importAllData(makeExport({ gardens: [garden] }), "overwrite");
    const site = useStore.getState().gardens[0].site!;
    expect(site.objects.map((o) => o.id)).toEqual([garden.site!.objects[0].id, "p"]);
    expect(site.objects[1]).not.toHaveProperty("junk");
  });

  it("merge import merges sites per object", async () => {
    useStore.setState({ gardens: [withSite([pot("local", 1, T1), pot("both", 1, T2)])] });
    await importAllData(makeExport({ gardens: [withSite([pot("backup", 2, T1), pot("both", 2, T1)], {})] }), "merge");
    const site = useStore.getState().gardens[0].site!;
    expect(site.objects.map((o) => [o.id, o.x]).sort()).toEqual([["backup", 2], ["both", 1], ["local", 1], [site.objects[0].id, 0]].sort());
  });
});
