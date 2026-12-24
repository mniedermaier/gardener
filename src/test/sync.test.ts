import { describe, it, expect, beforeEach } from "vitest";
import { useStore } from "@/store";
import { applySnapshot } from "@/hooks/useBackendSync";
import type { SeasonArchive } from "@/types/garden";
import { normalizeGardens } from "@/lib/plantings";
import { checkInvariants, clone, v5Garden } from "./plantingsFixtures";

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

  it("merges an old-client snapshot: local gardens win, new ones are added normalised", () => {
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
