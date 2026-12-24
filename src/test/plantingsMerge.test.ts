/**
 * Per-planting merge for sync's both-changed path and merge import
 * (design docs/design/seasonal-planning.md §5.2–5.3, §7 PR 2).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { Bed, Garden, Planting, SeasonArchive } from "@/types/garden";
import * as plantingsModule from "@/lib/plantings";
import {
  EPOCH, hasNoDoubleClaims, keepIncomingHistory, mergeGarden, mergeGardenStates, mergePlantings, normalizeGardens, withPlantings,
} from "@/lib/plantings";
import { archiveGardenSeason, checkInvariants, clone, garden, v5Garden } from "./plantingsFixtures";
import { gardenSeasonsList } from "@/lib/lifecycle";

afterEach(() => vi.restoreAllMocks());

const T1 = "2026-06-01T08:00:00.000Z";
const T2 = "2026-06-02T08:00:00.000Z";

function p(id: string, plantId: string, cells: string[], extra: Partial<Planting> = {}): Planting {
  return { id, plantId, cells, status: "growing", updatedAt: EPOCH, ...extra };
}

function bed(id: string, plantings: Planting[], extra: Partial<Bed> = {}): Bed {
  const base = { id, name: `Bed ${id}`, x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [], ...extra } as Bed;
  return withPlantings(base, plantings);
}

const ids = (b: Bed) => b.plantings.map((x) => x.id);

describe("mergePlantings", () => {
  it("unions by id: local order first, remote-only rows appended", () => {
    const merged = mergePlantings([p("a", "carrot", ["0-0"]), p("b", "kale", ["1-0"])], [p("c", "leek", ["2-0"]), p("a", "carrot", ["0-0"])]);
    expect(merged.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("last write wins by updatedAt, the local copy on a tie", () => {
    const local = [p("a", "carrot", ["0-0"], { variety: "local", updatedAt: T1 }), p("b", "kale", ["1-0"], { variety: "local", updatedAt: T2 }), p("c", "leek", ["2-0"], { variety: "local", updatedAt: T1 })];
    const remote = [p("a", "carrot", ["0-0"], { variety: "remote", updatedAt: T2 }), p("b", "kale", ["1-0"], { variety: "remote", updatedAt: T1 }), p("c", "leek", ["2-0"], { variety: "remote", updatedAt: T1 })];
    expect(mergePlantings(local, remote).map((x) => [x.id, x.variety])).toEqual([["a", "remote"], ["b", "local"], ["c", "local"]]);
  });

  it("a real edit beats a generated (EPOCH) copy from a stale device or an old backup", () => {
    const merged = mergePlantings([p("a", "carrot", ["0-0"])], [p("a", "carrot", ["0-0"], { status: "cleared", plantedDate: "2026-04-01", clearedDate: "2026-07-01", updatedAt: T1 })]);
    expect(merged[0].status).toBe("cleared");
  });
});

describe("mergeGarden", () => {
  it("garden fields are local; beds are a union; bed fields of a bed on both sides are local", () => {
    const local = garden("g1", [bed("b1", [], { name: "Local name", width: 4 }), bed("b2", [])]);
    local.name = "Local garden";
    const remote = garden("g1", [bed("b3", []), bed("b1", [], { name: "Remote name", width: 6, environmentType: "greenhouse" })]);
    remote.name = "Remote garden";
    const merged = mergeGarden(local, remote);
    expect(merged.name).toBe("Local garden");
    expect(merged.beds.map((b) => b.id)).toEqual(["b1", "b2", "b3"]);
    expect(merged.beds[0]).toMatchObject({ name: "Local name", width: 4, environmentType: "outdoor_bed" });
  });

  it("the local (smaller) bed and its paths re-filter remote growing and planned keys; history keeps them", () => {
    const local = garden("g1", [bed("b1", [], { width: 2, height: 2, paths: ["1-1"] })]);
    const remote = garden("g1", [bed("b1", [
      p("plan", "lettuce", ["0-0", "1-1", "3-2"], { status: "planned", plannedDate: "2027-04-01", updatedAt: T1 }),
      p("gone", "kale", ["3-0"], { status: "planned", plannedDate: "2027-04-01", updatedAt: T1 }),
      p("grow", "leek", ["0-1", "3-1"], { updatedAt: T1 }),
      p("old", "carrot", ["3-2", "1-1"], { status: "cleared", plantedDate: "2026-04-01", clearedDate: "2026-07-01", updatedAt: T1 }),
    ], { width: 4, height: 3 })]);
    const b = mergeGarden(local, remote).beds[0];
    expect(b.plantings.map((x) => [x.id, x.cells])).toEqual([["plan", ["0-0"]], ["grow", ["0-1"]], ["old", ["3-2", "1-1"]]]);
    expect(b.cells.map((cl) => [cl.cellX, cl.cellY, cl.plantId])).toEqual([[0, 1, "leek"]]);
  });

  it("no double claims after a merge: among real edits the later start wins, the earlier crop is cleared at that start", () => {
    const local = garden("g1", [bed("b1", [p("loc", "lettuce", ["0-0", "1-0"], { plantedDate: "2026-05-01", plannedDate: "2026-05-01", updatedAt: T1 })])]);
    const remote = garden("g1", [bed("b1", [p("rem", "kale", ["1-0", "2-0"], { plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T1 })])]);
    const b = mergeGarden(local, remote).beds[0];
    expect(hasNoDoubleClaims(b.plantings)).toBe(true);
    const byId = new Map(b.plantings.map((x) => [x.id, x]));
    expect(byId.get("loc")!.cells).toEqual(["0-0"]);
    expect(byId.get("rem")!.cells).toEqual(["1-0", "2-0"]);
    const handed = b.plantings.find((x) => x.id.startsWith("loc~c-"))!;
    expect(handed).toMatchObject({ plantId: "lettuce", cells: ["1-0"], status: "cleared", clearedDate: "2026-06-01", updatedAt: T1 });
    checkInvariants([mergeGarden(local, remote)]);
  });

  it("among generated rows the local side wins (preferIds), even against a later remote start", () => {
    const local = garden("g1", [bed("b1", [p("pl-m-local", "lettuce", ["0-0"], { season: "2026" })])]);
    const remote = garden("g1", [bed("b1", [p("pl-m-backup", "kale", ["0-0"], { plantedDate: "2026-06-01", plannedDate: "2026-06-01" })])]);
    const b = mergeGarden(local, remote).beds[0];
    expect(b.cells.map((cl) => cl.plantId)).toEqual(["lettuce"]);
    // The losing remote row started later: dropped, no phantom history.
    expect(ids(b)).toEqual(["pl-m-local"]);
    // From the other side the other crop wins: preferIds is what decides.
    expect(mergeGarden(remote, local).beds[0].cells.map((cl) => cl.plantId)).toEqual(["kale"]);
  });

  it("deletions do not propagate (documented union): a deleted bed and a hard-deleted plan come back", () => {
    const plan = p("plan", "lettuce", ["0-0"], { status: "planned", plannedDate: "2027-04-01", updatedAt: T1 });
    const remote = garden("g1", [bed("b1", [plan]), bed("b2", [p("x", "kale", ["0-0"], { updatedAt: T1 })])]);
    const local = garden("g1", [bed("b1", [])]); // b2 deleted, the plan deleted
    const merged = mergeGarden(local, remote);
    expect(merged.beds.map((b) => b.id)).toEqual(["b1", "b2"]);
    expect(ids(merged.beds[0])).toEqual(["plan"]);
    // A skipped plan (a status change) merges to the right state instead.
    const skipped = { ...plan, status: "cleared" as const, clearedDate: "2027-03-20", updatedAt: T2 };
    expect(mergeGarden(garden("g1", [bed("b1", [skipped])]), remote).beds[0].plantings[0]).toEqual(skipped);
  });

  it("is deterministic: two devices merging the same states get deep-equal results and draw no random ids", () => {
    const spy = vi.spyOn(plantingsModule, "newPlantingId");
    const local = garden("g1", [bed("b1", [
      p("a", "lettuce", ["0-0", "1-0"], { plantedDate: "2026-05-01", plannedDate: "2026-05-01", updatedAt: T1 }),
      p("pl-m-x", "leek", ["2-0"], { season: "2026" }),
    ])]);
    const remote = garden("g1", [bed("b1", [
      p("b", "kale", ["1-0"], { plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T2 }),
      p("pl-m-y", "carrot", ["2-0", "3-0"], { plantedDate: "2026-04-01", plannedDate: "2026-04-01" }),
      p("a", "lettuce", ["0-0", "1-0"], { plantedDate: "2026-05-01", plannedDate: "2026-05-01", variety: "older", updatedAt: "2026-05-30T00:00:00.000Z" }),
    ]), bed("b2", [p("c", "pea", ["0-0"], { updatedAt: T1 })])]);
    const deviceA = mergeGarden(clone(local), clone(remote));
    const deviceB = mergeGarden(clone(local), clone(remote));
    expect(deviceA).toEqual(deviceB);
    expect(spy).not.toHaveBeenCalled();
    checkInvariants([deviceA]);
  });

  it("converges on the planting set when both devices merge each other's state (no ties)", () => {
    const a = garden("g1", [bed("b1", [p("x", "lettuce", ["0-0"], { variety: "A", updatedAt: T2 }), p("y", "kale", ["1-0"], { updatedAt: T1 })])]);
    const b = garden("g1", [bed("b1", [p("x", "lettuce", ["0-0"], { variety: "B", updatedAt: T1 }), p("z", "pea", ["2-0"], { status: "planned", plannedDate: "2027-04-01", updatedAt: T1 })])]);
    const sorted = (g: Garden) => [...g.beds[0].plantings].sort((m, n) => m.id.localeCompare(n.id));
    expect(sorted(mergeGarden(a, b))).toEqual(sorted(mergeGarden(b, a)));
  });
});

describe("mergeGardenStates", () => {
  it("history that exists only on the other side (an inHistory archive) ends up in local history", () => {
    const local = normalizeGardens([v5Garden()], []);
    // The other device ended the season with the new build: cleared rows + an archive in history.
    const archived = archiveGardenSeason(clone(local.gardens[0]), new Date(2026, 9, 1, 12));
    expect(archived.archive.inHistory).toBe(true);
    const merged = mergeGardenStates(local, { gardens: [archived.garden], archives: [archived.archive] });
    checkInvariants(merged.gardens);
    expect(merged.archives).toEqual([{ ...archived.archive, beds: [] }]);
    const b1 = merged.gardens[0].beds[0];
    expect(b1.plantings.length).toBeGreaterThan(0);
    expect(b1.plantings.every((x) => x.status === "cleared" && x.clearedDate === "2026-10-01")).toBe(true);
    expect(b1.cells).toEqual([]);
    // Local garden fields still win.
    expect(merged.gardens[0].season).toBe(local.gardens[0].season);
  });

  it("an inHistory archive whose bed was deleted on the other side is converted from its cells into the local bed", () => {
    const local = normalizeGardens([v5Garden()], []);
    const archived = archiveGardenSeason(clone(local.gardens[0]), new Date(2026, 9, 1, 12));
    const remoteGarden = { ...archived.garden, beds: archived.garden.beds.filter((b) => b.id !== "b2") };
    const kept = keepIncomingHistory([archived.archive], [remoteGarden], local);
    expect(kept[0].mappedBedIds).toEqual(["b1"]);
    expect(kept[0].inHistory).toBeUndefined();

    const merged = mergeGardenStates(local, { gardens: [remoteGarden], archives: [archived.archive] });
    checkInvariants(merged.gardens);
    expect(merged.archives[0]).toMatchObject({ inHistory: true, mappedBedIds: ["b1", "b2"] });
    const b2 = merged.gardens[0].beds.find((b) => b.id === "b2")!;
    expect(b2.plantings.some((x) => x.status === "cleared" && x.origin === "archive" && x.clearedDate === "2026-10-01")).toBe(true);
  });

  it("safety net: mappedBedIds unioned by the merge, the bed deleted on the other side → its archive copy is kept", () => {
    const base = normalizeGardens([v5Garden()], []).gardens[0];
    const b2Copy = { ...clone(base.beds[1]), plantings: undefined, cellsSig: undefined } as unknown as Bed;
    const onlyB1 = { ...clone(base), beds: [clone(base.beds[0])] };
    // Local: b2 was deleted before its archive was converted, so the copy is unmapped.
    const mine: SeasonArchive = { season: "2025", gardenId: "g1", gardenName: "G", beds: [b2Copy], archivedAt: "2025-10-01T10:00:00.000Z", mappedBedIds: ["b1"] };
    // Remote: converted b2 into history, then deleted b2 (and its history) as well.
    const theirs: SeasonArchive = { ...mine, mappedBedIds: ["b1", "b2"], inHistory: true };
    const merged = mergeGardenStates({ gardens: [onlyB1], archives: [mine] }, { gardens: [clone(onlyB1)], archives: [theirs] });
    expect(merged.archives).toHaveLength(1);
    expect(merged.archives[0].mappedBedIds).toEqual(["b1", "b2"]);
    // b2 is mapped now, but no bed carries its history: the copy is the only record and stays.
    expect(merged.archives[0].beds.map((b) => b.id)).toEqual(["b2"]);
    const ctx = { lastFrostDate: "2026-05-15", today: new Date(2026, 9, 1), plantMap: new Map(), locationLat: null, gardenCreatedAt: "2025-01-01T00:00:00.000Z" };
    const s2025 = gardenSeasonsList(merged.gardens[0], merged.archives, ctx).find((e) => e.season === 2025)!;
    expect(s2025.beds.find((b) => b.bedId === "b2")).toMatchObject({ fromArchive: true, live: false });
  });

  it("design edge case: a PR 4 device ended the season and deleted a bed; the stripped archive still brings that bed's history", () => {
    const local = normalizeGardens([v5Garden()], []);
    const archived = archiveGardenSeason(clone(local.gardens[0]), new Date(2026, 9, 1, 12));
    // The other device deletes b2 and normalises (as it does on every load): the b2 copy survives the strip.
    const remote = normalizeGardens([{ ...archived.garden, beds: archived.garden.beds.filter((b) => b.id !== "b2") }], [archived.archive]);
    expect(remote.archives[0].beds.map((b) => b.id)).toEqual(["b2"]);
    const merged = mergeGardenStates(local, { gardens: remote.gardens, archives: remote.archives });
    checkInvariants(merged.gardens);
    const b2 = merged.gardens[0].beds.find((b) => b.id === "b2")!;
    expect(b2.plantings.some((x) => x.status === "cleared" && x.origin === "archive" && x.clearedDate === "2026-10-01")).toBe(true);
    // Local b2 now carries the history, so the copy is stripped.
    expect(merged.archives[0]).toMatchObject({ inHistory: true, beds: [] });
  });

  it("an incoming archive the local side already has keeps the local copy", () => {
    const local = normalizeGardens([v5Garden()], []);
    const mine: SeasonArchive = { season: "2025", gardenId: "g1", gardenName: "local", beds: [], archivedAt: "2025-10-01T10:00:00.000Z", mappedBedIds: ["b1", "b2"], inHistory: true };
    const theirs: SeasonArchive = { ...mine, gardenName: "remote" };
    expect(keepIncomingHistory([theirs], [], { gardens: local.gardens, archives: [mine] })).toEqual([theirs]);
    const merged = mergeGardenStates({ gardens: local.gardens, archives: [mine] }, { gardens: [], archives: [theirs] });
    expect(merged.archives).toEqual([mine]);
  });

  it("without incoming gardens the gardens are left alone", () => {
    const local = normalizeGardens([v5Garden()], []);
    expect(mergeGardenStates(local, { archives: [] }).gardens).toEqual(local.gardens);
  });

  it("an older build that archived on the other side: its cleared crops win over the local growing rows", () => {
    const local = normalizeGardens([v5Garden()], []);
    const remote = clone(local.gardens[0]);
    const archive: SeasonArchive = { season: remote.season, gardenId: remote.id, gardenName: remote.name, beds: clone(remote.beds), archivedAt: "2026-10-01T10:00:00.000Z" };
    const emptied = { ...remote, season: "2027", beds: remote.beds.map((b) => ({ ...b, cells: [] })) };
    const merged = mergeGardenStates(local, { gardens: [emptied], archives: [archive] });
    checkInvariants(merged.gardens);
    for (const b of merged.gardens[0].beds) expect(b.plantings.filter((x) => x.status === "growing")).toEqual([]);
    expect(merged.archives[0].inHistory).toBe(true);
  });
});
