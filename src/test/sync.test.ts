import { describe, it, expect, beforeEach } from "vitest";
import { useStore } from "@/store";
import { applySnapshot, buildPayload } from "@/hooks/useBackendSync";
import { dedupeRunEntries } from "@/lib/waterEntries";
import type { Garden, SeasonArchive, SiteObject } from "@/types/garden";
import { hasNoDoubleClaims, normalizeGardens } from "@/lib/plantings";
import { archiveGardenSeason, checkInvariants, clone, v5Garden } from "./plantingsFixtures";

/**
 * Covers the snapshot semantics the sync relies on. The hook itself needs a
 * backend; what matters here is that the store can adopt a remote snapshot
 * (so deletions and edits arrive) and merge without dropping local records.
 */

const COLLECTION = "harvests" as const;

type Harvest = { id: string; plantId: string; date: string; weightGrams: number };

function harvest(id: string, weightGrams = 100): Harvest {
  return { id, plantId: "tomato", date: "2026-08-01", weightGrams };
}

function mergeById<T extends { id: string }>(local: T[], remote: T[]): T[] {
  const known = new Set(local.map((item) => item.id));
  return [...local, ...remote.filter((item) => !known.has(item.id))];
}

describe("Sync snapshot handling", () => {
  beforeEach(() => {
    useStore.setState({ [COLLECTION]: [] } as never);
  });

  it("adopting a snapshot removes records deleted elsewhere", () => {
    useStore.setState({ [COLLECTION]: [harvest("a"), harvest("b")] } as never);

    // Another device deleted "b" and pushed its snapshot.
    useStore.setState({ [COLLECTION]: [harvest("a")] } as never);

    const ids = useStore.getState()[COLLECTION].map((h) => h.id);
    expect(ids).toEqual(["a"]);
  });

  it("adopting a snapshot carries over edits made elsewhere", () => {
    useStore.setState({ [COLLECTION]: [harvest("a", 100)] } as never);
    useStore.setState({ [COLLECTION]: [harvest("a", 250)] } as never);

    expect(useStore.getState()[COLLECTION][0].weightGrams).toBe(250);
  });

  it("merging keeps local records the remote does not know", () => {
    const local = [harvest("local-only"), harvest("shared")];
    const remote = [harvest("shared"), harvest("remote-only")];

    const merged = mergeById(local, remote);

    expect(merged.map((h) => h.id).sort()).toEqual(["local-only", "remote-only", "shared"]);
  });

  it("merging prefers the local copy on conflict", () => {
    const merged = mergeById([harvest("shared", 100)], [harvest("shared", 999)]);

    expect(merged).toHaveLength(1);
    expect(merged[0].weightGrams).toBe(100);
  });

  it("tracks the snapshot the device last agreed with", () => {
    expect(useStore.getState().lastSyncedAt).toBeNull();
    useStore.getState().setLastSyncedAt("2026-08-23T10:00:00.000Z");
    expect(useStore.getState().lastSyncedAt).toBe("2026-08-23T10:00:00.000Z");
  });
});

// --- gardens and archives in snapshots (plantings, archive merge fix) --------------------


describe("Sync snapshots with plantings", () => {
  const archive = (gardenId: string, season: string): SeasonArchive => ({
    season, gardenId, gardenName: gardenId, beds: [], archivedAt: `${season}-10-01T00:00:00.000Z`,
  });

  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [] });
  });

  it("adopts an old-client snapshot (gardens without plantings) normalised", () => {
    applySnapshot({ gardens: [v5Garden()], seasonArchives: [] }, "adopt");
    const { gardens } = useStore.getState();
    checkInvariants(gardens);
    expect(gardens[0].beds[0].plantings.length).toBeGreaterThan(0);
    expect(gardens[0].beds[0].cells.map((c) => c.plantId).sort()).toEqual(v5Garden().beds[0].cells.map((c) => c.plantId).sort());
  });

  it("merges an old-client snapshot: an unchanged garden stays as it is locally, new ones are added normalised", () => {
    const local = normalizeGardens([v5Garden()], []).gardens;
    useStore.setState({ gardens: local });
    const remoteOld = { ...v5Garden(), id: "g9", beds: [{ ...v5Garden().beds[0], id: "b9" }] };
    applySnapshot({ gardens: [{ ...v5Garden(), name: "remote name" }, remoteOld], seasonArchives: [] }, "merge");
    const { gardens } = useStore.getState();
    checkInvariants(gardens);
    expect(gardens.map((g) => g.id)).toEqual(["g1", "g9"]);
    expect(gardens[0]).toEqual(local[0]);
  });

  it("archives merge by gardenId-season: one local + two other remote archives keeps all three", () => {
    useStore.setState({ seasonArchives: [archive("g1", "2024")] });
    applySnapshot({ seasonArchives: [archive("g1", "2023"), archive("g1", "2025")] }, "merge");
    expect(useStore.getState().seasonArchives.map((a) => a.season)).toEqual(["2024", "2023", "2025"]);
  });

  it("an archive on both sides keeps the local copy and unions mappedBedIds", () => {
    useStore.setState({ seasonArchives: [{ ...archive("g1", "2024"), gardenName: "local", mappedBedIds: ["b1"] }] });
    applySnapshot({ seasonArchives: [{ ...archive("g1", "2024"), gardenName: "remote", mappedBedIds: ["b2"] }] }, "merge");
    const [only, ...rest] = useStore.getState().seasonArchives;
    expect(rest).toEqual([]);
    expect(only.gardenName).toBe("local");
    expect(only.mappedBedIds).toEqual(["b1", "b2"]);
  });

  it("adopt replaces archives and maps them into the adopted gardens", () => {
    const g = v5Garden();
    const old = { ...archive("g1", "2025"), beds: clone(g.beds) };
    applySnapshot({ gardens: [g], seasonArchives: [old] }, "adopt");
    const st = useStore.getState();
    expect(st.seasonArchives).toHaveLength(1);
    expect(st.seasonArchives[0].inHistory).toBe(true);
    checkInvariants(st.gardens);
  });
});

describe("Sync merge per planting (design PR 2)", () => {
  const T = "2026-06-10T10:00:00.000Z";

  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [] });
  });

  it("both changed: plantings merge by updatedAt, beds union, local bed fields win", () => {
    useStore.setState({ gardens: normalizeGardens([v5Garden()], []).gardens });
    useStore.getState().updateCell("g1", "b1", 3, 0, { variety: "Genovese" });
    const remote = clone(normalizeGardens([v5Garden()], []).gardens);
    remote[0].name = "remote";
    remote[0].beds[0].width = 2;
    remote[0].beds[0].plantings.push({ id: "pl-plan", plantId: "lettuce", cells: ["1-2"], status: "planned", plannedDate: "2027-04-01", updatedAt: T });
    remote[0].beds.push({ ...clone(remote[0].beds[1]), id: "b5", plantings: [] });
    applySnapshot({ gardens: remote, seasonArchives: [] }, "merge");
    const { gardens } = useStore.getState();
    checkInvariants(gardens);
    expect(gardens[0].name).toBe("Garden g1");
    expect(gardens[0].beds[0].width).toBe(4);
    expect(gardens[0].beds.map((b) => b.id)).toEqual(["b1", "b2", "b5"]);
    const plantings = gardens[0].beds[0].plantings;
    expect(plantings.find((p) => p.variety === "Genovese")).toBeDefined();
    expect(plantings.find((p) => p.id === "pl-plan")).toMatchObject({ status: "planned", cells: ["1-2"] });
  });

  it("both changed: a crop planted on each device in the same cell is resolved, no double claim", () => {
    useStore.setState({ gardens: normalizeGardens([v5Garden()], []).gardens });
    useStore.getState().setCell("g1", "b1", { cellX: 3, cellY: 1, plantId: "radish", plantedDate: "2026-06-05" });
    const remote = clone(normalizeGardens([v5Garden()], []).gardens);
    remote[0].beds[0].plantings.push({ id: "pl-kale", plantId: "kale", cells: ["3-1"], status: "growing", plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T });
    applySnapshot({ gardens: remote }, "merge");
    const b = useStore.getState().gardens[0].beds[0];
    checkInvariants(useStore.getState().gardens);
    expect(hasNoDoubleClaims(b.plantings)).toBe(true);
    expect(b.cells.find((cl) => cl.cellX === 3 && cl.cellY === 1)!.plantId).toBe("radish");
    expect(b.plantings.find((p) => p.plantId === "kale")).toMatchObject({ status: "cleared", clearedDate: "2026-06-05" });
  });

  it("both changed: the season the other device ended arrives as history with its archive", () => {
    const local = normalizeGardens([v5Garden()], []).gardens;
    useStore.setState({ gardens: local, seasonArchives: [] });
    const archived = archiveGardenSeason(clone(local[0]), new Date(2026, 9, 1, 12));
    applySnapshot({ gardens: [archived.garden], seasonArchives: [archived.archive] }, "merge");
    const st = useStore.getState();
    checkInvariants(st.gardens);
    // The archive arrives as its header: its beds are in history (PR 4 strips the copies).
    expect(st.seasonArchives).toEqual([{ ...archived.archive, beds: [] }]);
    for (const b of st.gardens[0].beds) expect(b.plantings.every((p) => p.status === "cleared")).toBe(true);
  });

  it("merging the same snapshot on two devices with the same local state gives deep-equal gardens", () => {
    const local = normalizeGardens([v5Garden()], []).gardens;
    const remote = clone(local);
    remote[0].beds[0].plantings.push({ id: "pl-kale", plantId: "kale", cells: ["3-1"], status: "growing", plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T });
    useStore.setState({ gardens: clone(local), seasonArchives: [] });
    applySnapshot({ gardens: clone(remote), seasonArchives: [] }, "merge");
    const first = clone(useStore.getState().gardens);
    useStore.setState({ gardens: clone(local), seasonArchives: [] });
    applySnapshot({ gardens: clone(remote), seasonArchives: [] }, "merge");
    expect(useStore.getState().gardens).toEqual(first);
  });
});


// --- property map in snapshots (docs/design/property-map.md §15) ------------------------------

describe("Sync snapshots with a property map", () => {
  const T1 = "2026-06-01T10:00:00.000Z";
  const T2 = "2026-06-02T10:00:00.000Z";
  const T3 = "2026-06-03T10:00:00.000Z";
  const pot = (id: string, updatedAt: string): SiteObject =>
    ({ id, kind: "pot", x: 0, y: 0, rotationDeg: 0, z: 300, diameterCm: 40, updatedAt });
  const mapped = (objects: SiteObject[], extra: Partial<Garden> = {}): Garden => {
    const [g] = normalizeGardens([v5Garden()], []).gardens;
    return { ...g, site: { version: 1, objects, northDeg: 0, snapStepCm: 50, snap: true, updatedAt: T1 }, ...extra };
  };
  const ids = () => useStore.getState().gardens[0].site?.objects.map((o) => o.id).sort();

  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [] });
  });

  it("a both-changed merge keeps both sides' new objects", () => {
    useStore.setState({ gardens: [mapped([pot("shared", T1), pot("local-new", T2)])] });
    applySnapshot({ gardens: [mapped([pot("shared", T1), pot("remote-new", T2)])], seasonArchives: [] }, "merge");
    expect(ids()).toEqual(["local-new", "remote-new", "shared"]);
  });

  it("an older-client snapshot without a site keeps the local site", () => {
    const local = mapped([pot("a", T1)]);
    useStore.setState({ gardens: [local] });
    const { site: _s, ...older } = mapped([]);
    void _s;
    applySnapshot({ gardens: [older], seasonArchives: [] }, "merge");
    expect(useStore.getState().gardens[0].site).toEqual(local.site);
  });

  it("a snapshot whose siteRemovedAt is newer than the local site removes it", () => {
    useStore.setState({ gardens: [mapped([pot("a", T1)])] });
    const { site: _s, ...deleted } = mapped([]);
    void _s;
    applySnapshot({ gardens: [{ ...deleted, siteRemovedAt: T3 }], seasonArchives: [] }, "merge");
    const [g] = useStore.getState().gardens;
    expect(g).not.toHaveProperty("site");
    expect(g.siteRemovedAt).toBe(T3);
  });
});

// --- the dashboard map's settings (property-map.md §11, §18 PR 5) -----------------------

describe("Sync of the dashboard map settings", () => {
  beforeEach(() => {
    useStore.setState({ showSiteImageOnDashboard: true, siteHintDismissed: false });
  });

  it("pushes and applies showSiteImageOnDashboard; a value of the wrong type is ignored", () => {
    useStore.setState({ showSiteImageOnDashboard: false });
    expect((buildPayload().settings as Record<string, unknown>).showSiteImageOnDashboard).toBe(false);
    applySnapshot({ settings: { showSiteImageOnDashboard: true } }, "adopt");
    expect(useStore.getState().showSiteImageOnDashboard).toBe(true);
    applySnapshot({ settings: { showSiteImageOnDashboard: "no" } }, "adopt");
    expect(useStore.getState().showSiteImageOnDashboard).toBe(true);
  });

  it("keeps siteHintDismissed on the device: not pushed, not applied", () => {
    useStore.setState({ siteHintDismissed: true });
    expect(buildPayload().settings).not.toHaveProperty("siteHintDismissed");
    applySnapshot({ settings: { siteHintDismissed: false } }, "adopt");
    expect(useStore.getState().siteHintDismissed).toBe(true);
  });
});

describe("Water entries of irrigation runs in a sync merge", () => {
  const run = "ha-00000000000000a1@2027-06-01T04:00:00.000Z";
  const entry = (id: string, o: Record<string, unknown> = {}) => ({ id, bedId: "b1", gardenId: "g1", date: "2027-06-01", liters: 42, method: "drip" as const, ...o });

  it("the same run logged on two devices is one entry after the merge (the older stays); other entries are untouched", () => {
    useStore.setState({ waterEntries: [entry("water-1700000000500", { irrigationRunId: run }), entry("water-1700000000600")] });
    applySnapshot({ waterEntries: [entry("water-1700000000100", { irrigationRunId: run, liters: 40 }), entry("water-1700000000700")] }, "merge");
    expect(useStore.getState().waterEntries.map((e) => e.id)).toEqual(["water-1700000000600", "water-1700000000100", "water-1700000000700"]);
  });

  it("ties and ids without a counter: the smaller id stays whatever the list order, so every device keeps the same entry", () => {
    const a = entry("abc", { irrigationRunId: run });
    const b = entry("xyz", { irrigationRunId: run });
    expect(dedupeRunEntries([a, b]).map((e) => e.id)).toEqual(["abc"]);
    expect(dedupeRunEntries([b, a]).map((e) => e.id)).toEqual(["abc"]);
    const c = entry("water-5", { irrigationRunId: run });
    const d = entry("other-5", { irrigationRunId: run });
    expect(dedupeRunEntries([c, d]).map((e) => e.id)).toEqual(["other-5"]);
    expect(dedupeRunEntries([d, c]).map((e) => e.id)).toEqual(["other-5"]);
  });
});
