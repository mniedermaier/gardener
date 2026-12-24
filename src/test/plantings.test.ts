import { describe, it, expect, vi, afterEach } from "vitest";
import type { Bed, Garden, Planting } from "@/types/garden";
import {
  EPOCH, archiveToHistory, deriveCells, groupCellsToPlantings, handOverCells, hashCells, mergeArchives,
  normalizeGardens, reconcileBed, resolveDoubleClaims, sanitizePlantings, splitPlanting, withPlantings, newPlantingId,
  isIsoDay, canonicalKey, sanitizeCells, importedBedPlantings, LIMITS,
} from "@/lib/plantings";
import {
  allFixtures, c, checkInvariants, checkPlanting, clone, garden, oldArchiveSeason, oldBed, oldDuplicateBed,
  oldDuplicateGarden, oldRemoveCell, oldSetCell, rng, v5Garden,
} from "./plantingsFixtures";

const T1 = "2026-06-01T10:00:00.000Z";
const T2 = "2026-07-01T10:00:00.000Z";

function bedOf(gardens: Garden[], gid: string, bid: string): Bed {
  return gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;
}

function growing(id: string, plantId: string, cells: string[], extra: Partial<Planting> = {}): Planting {
  return { id, plantId, cells, status: "growing", updatedAt: EPOCH, ...extra };
}

describe("deriveCells / hashCells / withPlantings", () => {
  it("emits growing plantings in array and key order, skipping paths, out-of-bounds keys and later claims", () => {
    const bed = { width: 3, height: 2, paths: ["2-1"] };
    const ps: Planting[] = [
      growing("a", "tomato", ["1-0", "0-0", "5-5"], { variety: "Matina", plantedDate: "2026-05-01" }),
      { id: "p", plantId: "kale", cells: ["2-0"], status: "planned", plannedDate: "2026-08-01", updatedAt: EPOCH },
      { id: "x", plantId: "pea", cells: ["0-1"], status: "cleared", clearedDate: "2026-06-01", updatedAt: EPOCH },
      growing("b", "basil", ["2-1", "1-0", "1-1"]),
    ];
    expect(deriveCells(bed, ps)).toEqual([
      { cellX: 1, cellY: 0, plantId: "tomato", variety: "Matina", plantedDate: "2026-05-01", plantingId: "a" },
      { cellX: 0, cellY: 0, plantId: "tomato", variety: "Matina", plantedDate: "2026-05-01", plantingId: "a" },
      { cellX: 1, cellY: 1, plantId: "basil", plantingId: "b" },
    ]);
  });

  it("hashCells ignores row order and plantingId but sees every field", () => {
    const rows = [c(0, 0, "tomato", { variety: "A" }), c(1, 0, "basil", { notes: "n" })];
    const sig = hashCells(rows);
    expect(hashCells(rows.toReversed())).toBe(sig);
    expect(hashCells(rows.map((r) => ({ ...r, plantingId: "whatever" })))).toBe(sig);
    expect(hashCells([rows[0], { ...rows[1], notes: "m" }])).not.toBe(sig);
    expect(hashCells([rows[0], { ...rows[1], plantedDate: "2026-01-01" }])).not.toBe(sig);
    expect(sig.length).toBeLessThanOrEqual(16);
  });

  it("withPlantings writes derived cells and their signature", () => {
    const b = withPlantings(oldBed("b", []), [growing("a", "tomato", ["0-0"])]);
    expect(b.cells).toEqual([{ cellX: 0, cellY: 0, plantId: "tomato", plantingId: "a" }]);
    expect(b.cellsSig).toBe(hashCells(b.cells));
  });
});

describe("groupCellsToPlantings (migration)", () => {
  it("groups by (plantId, variety, plantedDate, notes), blocks in first-cell order, keys in original order", () => {
    const g = v5Garden();
    const ps = groupCellsToPlantings(g, g.beds[0]);
    expect(ps.map((p) => [p.plantId, p.cells])).toEqual([
      ["tomato", ["0-0", "2-0"]],
      ["basil", ["1-0"]],
      ["basil", ["3-0"]],
      ["tomato", ["0-1"]],
      ["lettuce", ["1-1", "2-1"]],
    ]);
    for (const p of ps) {
      checkPlanting(p);
      expect(p.id).toMatch(/^pl-m-g1-b1-[0-9a-z]+$/);
      expect(p.origin).toBe("migrated");
      expect(p.updatedAt).toBe(EPOCH);
      expect(p.status).toBe("growing");
    }
    expect(ps[0].plannedDate).toBe("2026-05-10");
    expect(ps[1].season).toBe("2026"); // undated rows carry the garden season
    expect(ps[0].season).toBeUndefined();
  });

  it("a permuted cells order produces the same ids", () => {
    const g = v5Garden();
    const ids = groupCellsToPlantings(g, g.beds[0]).map((p) => p.id).sort();
    const r = rng(7);
    for (let n = 0; n < 20; n++) {
      const cells = [...g.beds[0].cells];
      for (let i = cells.length - 1; i > 0; i--) {
        const j = r.int(i + 1);
        [cells[i], cells[j]] = [cells[j], cells[i]];
      }
      expect(groupCellsToPlantings(g, { ...g.beds[0], cells }).map((p) => p.id).sort()).toEqual(ids);
    }
  });

  it("future planting dates stay growing (no visible change)", () => {
    const g = garden("g", [oldBed("b", [c(0, 0, "bean", { plantedDate: "2099-05-01" })])]);
    expect(groupCellsToPlantings(g, g.beds[0])[0].status).toBe("growing");
  });
});

describe("reconcileBed decision table", () => {
  const g = v5Garden();
  const migrated = normalizeGardens([g], []).gardens[0];
  const bed = migrated.beds[0];
  const extra: Planting[] = [
    { id: "plan", plantId: "kale", cells: ["1-1"], status: "planned", plannedDate: "2026-09-01", updatedAt: T1 },
    { id: "old", plantId: "pea", cells: ["0-0"], status: "cleared", plantedDate: "2026-03-01", clearedDate: "2026-05-01", updatedAt: T1 },
  ];
  const withExtra = withPlantings(bed, [...bed.plantings, ...extra]);

  it("missing plantings → grouped from cells", () => {
    const r = reconcileBed(g, g.beds[0], EPOCH);
    expect(r.plantings).toEqual(groupCellsToPlantings(g, g.beds[0]));
  });

  it("matching cellsSig keeps plantings, including planned and cleared, untouched", () => {
    const r = reconcileBed(migrated, withExtra, EPOCH);
    expect(r.plantings).toEqual(withExtra.plantings);
    expect(r).toEqual(withExtra);
  });

  it("matching cellsSig repairs bounds/path drift in cells only", () => {
    const shrunk = { ...withExtra, width: 2 };
    const r = reconcileBed(migrated, shrunk, EPOCH);
    expect(r.plantings).toEqual(withExtra.plantings);
    expect(r.cells.every((cl) => cl.cellX < 2)).toBe(true);
  });

  it("a mismatch applies cells-wins; planned and cleared rows are never touched", () => {
    const edited = oldRemoveCell(oldSetCell({ ...migrated, beds: [withExtra] }, "b1", c(3, 1, "radish")), "b1", 1, 0).beds[0];
    const r = reconcileBed(migrated, edited, EPOCH);
    expect(r.plantings.filter((p) => p.status !== "growing")).toEqual(extra);
    expect(hashCells(r.cells)).toBe(hashCells(edited.cells));
    // basil at 1-0 was its block's only key → deleted
    expect(r.plantings.some((p) => p.plantId === "basil" && p.cells.includes("1-0"))).toBe(false);
    const radish = r.plantings.find((p) => p.plantId === "radish")!;
    expect(radish.id).toMatch(/^pl-r-g1-b1-/);
    expect(radish.origin).toBe("reconciled");
    expect(radish.updatedAt).toBe(EPOCH);
    expect(radish.season).toBe("2026");
  });

  it("a changed field at one key takes it out of its block", () => {
    const tomato = bed.plantings.find((p) => p.cells.includes("2-0"))!;
    const edited = oldSetCell(migrated, "b1", c(2, 0, "tomato", { plantedDate: "2026-05-10", variety: "Philovita" })).beds[0];
    const r = reconcileBed(migrated, edited, EPOCH);
    expect(r.plantings.find((p) => p.id === tomato.id)!.cells).toEqual(["0-0"]);
    const split = r.plantings.find((p) => p.variety === "Philovita")!;
    expect(split.cells).toEqual(["2-0"]);
    expect(split.id).toMatch(/^pl-r-/);
  });

  it("an older build's adjacent setCell joins the existing block", () => {
    const lettuce = bed.plantings.find((p) => p.plantId === "lettuce")!;
    const edited = oldSetCell(migrated, "b1", c(3, 1, "lettuce")).beds[0];
    const r = reconcileBed(migrated, edited, T1);
    const joined = r.plantings.find((p) => p.id === lettuce.id)!;
    expect(joined.cells).toEqual(["1-1", "2-1", "3-1"]);
    expect(joined.updatedAt).toBe(T1); // max(EPOCH, stamp)
    expect(r.plantings.filter((p) => p.plantId === "lettuce")).toHaveLength(1);
  });

  it("uncovered cells of one crop form one block, not one per cell", () => {
    let e: Garden = migrated;
    for (const x of [0, 1, 2]) e = oldSetCell(e, "b1", c(x, 2, "onion"));
    const r = reconcileBed(migrated, e.beds[0], EPOCH);
    const onions = r.plantings.filter((p) => p.plantId === "onion");
    expect(onions).toHaveLength(1);
    expect(onions[0].cells).toEqual(["0-2", "1-2", "2-2"]);
  });

  it("is idempotent", () => {
    const edited = oldSetCell(oldRemoveCell(migrated, "b1", 0, 0), "b1", c(3, 1, "radish")).beds[0];
    const once = reconcileBed(migrated, edited, EPOCH);
    expect(reconcileBed(migrated, once, EPOCH)).toEqual(once);
    expect(reconcileBed(migrated, reconcileBed(migrated, g.beds[0], EPOCH), EPOCH)).toEqual(reconcileBed(migrated, g.beds[0], EPOCH));
  });

  it("stamps: EPOCH from normalizeGardens, now from a hand-over (updateBed({cells}))", () => {
    const edited = oldSetCell(migrated, "b1", c(3, 1, "radish"));
    const viaNormalize = normalizeGardens([edited], []).gardens[0].beds[0];
    expect(viaNormalize.plantings.find((p) => p.plantId === "radish")!.updatedAt).toBe(EPOCH);
    const viaHandOver = handOverCells(migrated, bed, edited.beds[0].cells, T2);
    expect(viaHandOver.plantings.find((p) => p.plantId === "radish")!.updatedAt).toBe(T2);
  });

  it("Clear bed and its undo in PR 1: the crops come back as pl-r- rows with a real updatedAt", () => {
    const before = bed.cells;
    const cleared = handOverCells(migrated, bed, [], T1);
    expect(cleared.plantings).toEqual([]);
    const undone = handOverCells(migrated, cleared, before, T2);
    expect(hashCells(undone.cells)).toBe(hashCells(before));
    for (const p of undone.plantings) {
      expect(p.id).toMatch(/^pl-r-g1-b1-/);
      expect(p.updatedAt).toBe(T2);
    }
  });
});

describe("resolveDoubleClaims", () => {
  const dated = (id: string, start: string | undefined, updatedAt: string, cells = ["0-0"]) =>
    growing(id, id, cells, start ? { plantedDate: start, plannedDate: start, updatedAt } : { updatedAt });

  it("a real edit beats a generated row", () => {
    const r = resolveDoubleClaims([dated("gen", "2026-07-01", EPOCH), dated("real", "2026-05-01", T1)]);
    expect(r.find((p) => p.status === "growing")!.id).toBe("real");
    // the generated row started later, so the key is just removed (no phantom history)
    expect(r).toHaveLength(1);
  });

  it("among real edits: later start, then newer updatedAt", () => {
    expect(resolveDoubleClaims([dated("a", "2026-05-01", T2), dated("b", "2026-06-01", T1)]).find((p) => p.status === "growing")!.id).toBe("b");
    expect(resolveDoubleClaims([dated("a", "2026-05-01", T2), dated("b", "2026-05-01", T1)]).map((p) => p.id)).toEqual(["a"]);
  });

  it("among generated rows: the local side, then later start", () => {
    const local = dated("local", undefined, EPOCH);
    const remote = dated("remote", "2025-05-01", EPOCH);
    expect(resolveDoubleClaims([local, remote], ["local"]).find((p) => p.status === "growing")!.id).toBe("local");
    expect(resolveDoubleClaims([local, remote]).find((p) => p.status === "growing")!.id).toBe("remote");
  });

  it("finally the larger id", () => {
    expect(resolveDoubleClaims([dated("a", undefined, EPOCH), dated("b", undefined, EPOCH)]).map((p) => p.id)).toEqual(["b"]);
  });

  it("an earlier loser is cleared at the winner's start in one block per loser and winner; equal start is removed", () => {
    const loser = growing("loser", "kale", ["0-0", "1-0", "2-0"], { plantedDate: "2026-04-01", plannedDate: "2026-04-01", updatedAt: T1 });
    const winner = growing("winner", "leek", ["0-0", "1-0"], { plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: T2 });
    const r = resolveDoubleClaims([loser, winner]);
    expect(r.map((p) => p.id)).toEqual(["loser", expect.stringMatching(/^loser~c-[0-9a-z]+$/), "winner"]);
    expect(r[0].cells).toEqual(["2-0"]);
    expect(r[1]).toMatchObject({ status: "cleared", clearedDate: "2026-06-01", cells: ["0-0", "1-0"], updatedAt: T1, plantId: "kale" });
    checkPlanting(r[1]);
    const same = resolveDoubleClaims([growing("a", "x", ["0-0"], { plantedDate: "2026-06-01", updatedAt: T1 }), growing("b", "y", ["0-0"], { plantedDate: "2026-06-01", updatedAt: T2 })]);
    expect(same.map((p) => p.id)).toEqual(["b"]);
  });

  it("undated local crop + old dated backup row in the same cell (both generated) → local stays, backup row dropped", () => {
    const g = v5Garden();
    g.beds[0].cells = [c(0, 0, "lettuce")];
    const local = normalizeGardens([g], []).gardens[0];
    const backupG = v5Garden();
    backupG.beds[0].cells = [c(0, 0, "spinach", { plantedDate: "2025-04-01" })];
    const backup = normalizeGardens([backupG], []).gardens[0];
    const localIds = local.beds[0].plantings.map((p) => p.id);
    // a merge: union by id, then the ranking with the local ids preferred
    const union = [...local.beds[0].plantings, ...backup.beds[0].plantings.filter((p) => !localIds.includes(p.id))];
    const r = resolveDoubleClaims(union, localIds);
    expect(r.filter((p) => p.status === "growing").map((p) => p.plantId)).toEqual(["lettuce"]);
    // the local crop is undated (earliest), the backup row later: no history for it either
    expect(r.map((p) => p.plantId)).toEqual(["lettuce"]);
  });

  it("is a no-op without double claims", () => {
    const ps = [growing("a", "x", ["0-0"]), growing("b", "y", ["1-0"])];
    expect(resolveDoubleClaims(ps)).toBe(ps);
  });
});

describe("normalizeGardens", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps every invariant over all fixtures (incl. no double claims)", () => {
    for (const f of allFixtures()) {
      const r = normalizeGardens(clone(f.gardens), clone(f.archives));
      checkInvariants(r.gardens);
    }
  });

  it("normalize∘normalize deep-equals normalize over all fixtures", () => {
    for (const f of allFixtures()) {
      const once = normalizeGardens(clone(f.gardens), clone(f.archives));
      const twice = normalizeGardens(clone(once.gardens), clone(once.archives));
      expect(twice, f.name).toEqual(once);
    }
  });

  it("two simulated devices normalising the same state produce deep-equal results", () => {
    for (const f of allFixtures()) {
      const a = normalizeGardens(JSON.parse(JSON.stringify(f.gardens)), JSON.parse(JSON.stringify(f.archives)));
      const b = normalizeGardens(JSON.parse(JSON.stringify(f.gardens)), JSON.parse(JSON.stringify(f.archives)));
      expect(JSON.stringify(a), f.name).toBe(JSON.stringify(b));
    }
  });

  it("two devices merging the same states agree, including split-off history (~c- ids)", () => {
    const fx = allFixtures().find((f) => f.name === "double claims")!;
    const run = () => {
      const r = normalizeGardens(clone(fx.gardens), []);
      return r.gardens[0].beds[0].plantings;
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    const history = a.filter((p) => p.id.includes("~c-"));
    expect(history.length).toBeGreaterThan(0);
    for (const p of history) expect(p.status).toBe("cleared");
    // one block per (loser, winner)
    expect(new Set(history.map((p) => p.id)).size).toBe(history.length);
  });

  it("never draws random ids (no newPlantingId, crypto.randomUUID or Math.random)", () => {
    const uuid = vi.spyOn(crypto, "randomUUID");
    const random = vi.spyOn(Math, "random");
    for (const f of allFixtures()) normalizeGardens(clone(f.gardens), clone(f.archives));
    expect(uuid).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    // sanity: the spy does see newPlantingId
    newPlantingId();
    expect(uuid).toHaveBeenCalledTimes(1);
  });

  it("older build's duplicateBed/duplicateGarden on new data → ids re-assigned as ${id}~${bedId}, stable on a second run", () => {
    const migrated = normalizeGardens([v5Garden()], []).gardens[0];
    const dupBed = normalizeGardens([oldDuplicateBed(migrated, "b1", "b9")], []);
    const orig = bedOf(dupBed.gardens, "g1", "b1").plantings.map((p) => p.id);
    const copy = bedOf(dupBed.gardens, "g1", "b9").plantings.map((p) => p.id);
    expect(copy).toEqual(orig.map((id) => `${id}~b9`));
    checkInvariants(dupBed.gardens);
    expect(normalizeGardens(clone(dupBed.gardens), []).gardens).toEqual(dupBed.gardens);

    const dupGarden = normalizeGardens([migrated, oldDuplicateGarden(migrated, "g2", ["b21", "b22"])], []);
    expect(bedOf(dupGarden.gardens, "g2", "b21").plantings.map((p) => p.id)).toEqual(orig.map((id) => `${id}~b21`));
    checkInvariants(dupGarden.gardens);
    expect(normalizeGardens(clone(dupGarden.gardens), []).gardens).toEqual(dupGarden.gardens);
  });

  it("older build's archiveSeason on new data → cleared history with the original ids, nothing lost", () => {
    const migrated = normalizeGardens([v5Garden()], []).gardens[0];
    const growingIds = migrated.beds.flatMap((b) => b.plantings.map((p) => p.id));
    const { garden: g, archive } = oldArchiveSeason(migrated, "2026-10-01T10:00:00.000Z");
    // the older build plants something new before the new build loads again
    const after = oldSetCell(g, "b1", c(0, 0, "garlic", { plantedDate: "2026-10-05" }));
    const r = normalizeGardens([after], [archive]);
    checkInvariants(r.gardens);
    const all = r.gardens[0].beds.flatMap((b) => b.plantings);
    for (const id of growingIds) {
      const p = all.find((x) => x.id === id)!;
      expect(p.status).toBe("cleared");
      expect(p.clearedDate).toBe("2026-10-01");
      expect(p.updatedAt).toBe("2026-10-01T10:00:00.000Z");
    }
    expect(r.gardens[0].beds[0].cells.map((cl) => cl.plantId)).toEqual(["garlic"]);
    expect(r.archives[0].inHistory).toBe(true);
    expect(r.archives[0].mappedBedIds).toEqual(["b1", "b2"]);
    // PR 4: converted into history, so the archive keeps only its header.
    expect(r.archives[0].beds).toEqual([]);
    // mergeGardenStates' first pass keeps the copies (it may still unmap beds).
    expect(normalizeGardens([after], [archive], { keepArchiveBeds: true }).archives[0].beds).toEqual(archive.beds);
  });

  it("two seasons archived by older builds, stored out of order → converted by archivedAt, nothing cleared twice", () => {
    const migrated = normalizeGardens([v5Garden()], []).gardens[0];
    const a1 = oldArchiveSeason(migrated, "2025-10-01T10:00:00.000Z");
    const replanted = oldSetCell(a1.garden, "b1", c(0, 0, "garlic", { plantedDate: "2025-10-20" }));
    const a2 = oldArchiveSeason(replanted, "2026-08-01T10:00:00.000Z");
    const r = normalizeGardens([a2.garden], [a2.archive, a1.archive]);
    checkInvariants(r.gardens);
    const b1 = r.gardens[0].beds[0];
    for (const p of migrated.beds[0].plantings) {
      expect(b1.plantings.find((x) => x.id === p.id)).toMatchObject({ status: "cleared", clearedDate: "2025-10-01" });
    }
    const garlic = b1.plantings.filter((p) => p.plantId === "garlic");
    expect(garlic).toHaveLength(1);
    expect(garlic[0]).toMatchObject({ status: "cleared", clearedDate: "2026-08-01", origin: "archive" });
    expect(garlic[0].id).toMatch(/^pl-a-g1-b1-2027-/); // a2 archived the bumped season
    expect(b1.cells).toEqual([]);
    expect(r.archives.map((a) => a.season)).toEqual(["2027", "2026"]); // stored order is kept
    expect(r.archives.every((a) => a.inHistory)).toBe(true);
  });

  it("archiveDay is the local calendar day (TZ=Europe/Berlin, archive at 23:30 UTC)", () => {
    const old = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      const g = v5Garden();
      const { garden: after, archive } = oldArchiveSeason(g, "2026-10-10T23:30:00.000Z");
      const r = normalizeGardens([after], [archive]);
      const cleared = r.gardens[0].beds[0].plantings.filter((p) => p.status === "cleared");
      expect(cleared.length).toBeGreaterThan(0);
      for (const p of cleared) expect(p.clearedDate).toBe("2026-10-11");
    } finally {
      // assigning undefined would set the string "undefined"
      if (old === undefined) delete process.env.TZ;
      else process.env.TZ = old;
    }
  });

  it("partially mapped archive: the rest is mapped, inHistory unset; restoring the bed maps it", () => {
    const g = v5Garden();
    const { garden: after, archive } = oldArchiveSeason(g, "2026-09-01T10:00:00.000Z");
    const deletedBed = after.beds.find((b) => b.id === "b2")!;
    const r = normalizeGardens([{ ...after, beds: after.beds.filter((b) => b.id !== "b2") }], [archive]);
    expect(r.archives[0].mappedBedIds).toEqual(["b1"]);
    expect(r.archives[0].inHistory).toBeUndefined();
    const restored = normalizeGardens([{ ...r.gardens[0], beds: [...r.gardens[0].beds, deletedBed] }], r.archives);
    expect(restored.archives[0].mappedBedIds).toEqual(["b1", "b2"]);
    expect(restored.archives[0].inHistory).toBe(true);
    expect(bedOf(restored.gardens, "g1", "b2").plantings.every((p) => p.status === "cleared")).toBe(true);
    checkInvariants(restored.gardens);
  });

  it("archiveToHistory is idempotent per bed", () => {
    const g = normalizeGardens([v5Garden()], []).gardens[0];
    const { garden: after, archive } = oldArchiveSeason(g, "2026-09-01T10:00:00.000Z");
    const once = archiveToHistory(archive, after);
    expect(archiveToHistory(once.archive, once.garden)).toEqual(once);
  });

  it("sanitises hostile shapes without throwing", () => {
    const fx = allFixtures().find((f) => f.name === "hostile")!;
    const r = normalizeGardens(fx.gardens, fx.archives);
    checkInvariants(r.gardens);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const h1 = r.gardens.find((g) => g.id === "h1")!;
    expect(h1.beds.map((b) => b.id)).toEqual(["x1", "x2", "x3", "x5", "x4"]);
    // non-array plantings → grouped from cells
    expect(h1.beds[0].plantings.map((p) => p.plantId)).toEqual(["tomato"]);
    // x2 has no valid cellsSig, so cells (none) win for the growing layer; planned/cleared stay.
    expect(h1.beds[1].plantings.every((p) => p.status !== "growing")).toBe(true);
    // the sanitiser itself, on the same bed
    const rawX2 = (fx.gardens as Array<{ beds?: unknown[] } | null>)[3]!.beds![2] as Bed;
    const x2 = sanitizePlantings("h1", clone(rawX2)).plantings;
    const tomato = x2.find((p) => p.plantId === "tomato")!;
    expect(tomato.cells).toEqual(["0-0"]);
    expect(tomato.id).toMatch(/^pl-r-h1-x2-/);
    expect(tomato.updatedAt).toBe(EPOCH);
    expect(x2.find((p) => p.plantId === "carrot")!.cells.length).toBeLessThanOrEqual(9);
    expect(x2.find((p) => p.plantId === "carrot")!.plannedDate).toBeUndefined();
    expect(x2.find((p) => p.id === "contra")).toMatchObject({ status: "growing", plantedDate: "2026-04-01" });
    const skip = x2.find((p) => p.id === "skip")!;
    expect(skip).toMatchObject({ status: "cleared", clearedDate: "2026-06-01" });
    expect(skip.notes).toHaveLength(5000); // under the hard cap: kept, not dropped
    expect(skip.variety).toBeUndefined();
    expect(skip.season).toBeUndefined();
    expect(skip.origin).toBeUndefined();
    expect(skip.method).toBeUndefined();
    const radish = x2.find((p) => p.plantId === "radish")! as Planting & { futureField?: unknown };
    expect(radish.id.length).toBeLessThanOrEqual(128);
    expect(radish.futureField).toEqual({ keep: true });
    const pea = x2.find((p) => p.id === "pp")!;
    expect(Object.prototype.hasOwnProperty.call(pea, "__proto__")).toBe(false);
    expect(x2.some((p) => p.plantId === "" || p.plantId.length > 64)).toBe(false);
    for (const p of x2) checkPlanting(p);
    expect(h1.beds[2].plantings.length).toBeLessThanOrEqual(5000);
    expect(h1.beds[4].plantings).toEqual([]);
    expect(r.archives).toHaveLength(2);
  });

  it("sanitizePlantings drops an oversized cellsSig (cells-wins is the safe default)", () => {
    const b = sanitizePlantings("g", { ...oldBed("b", []), plantings: [], cellsSig: "x".repeat(17) });
    expect(b.cellsSig).toBeUndefined();
  });

  it("the 10k-plantings bed is capped, dropping the oldest history first", () => {
    const fx = allFixtures().find((f) => f.name === "hostile")!;
    const r = normalizeGardens(fx.gardens, []);
    const x3 = r.gardens.find((g) => g.id === "h1")!.beds[2].plantings;
    expect(x3).toHaveLength(5000);
    expect(x3.every((p) => p.clearedDate! >= "2017-01-01")).toBe(true);
  });
});

describe("mergeArchives (sync and merge import)", () => {
  it("keys by gardenId-season: one local archive and two other remote ones → three", () => {
    const a = (season: string, mapped?: string[]) => ({ season, gardenId: "g1", gardenName: "G", beds: [], archivedAt: `${season}-10-01T00:00:00.000Z`, ...(mapped ? { mappedBedIds: mapped } : {}) });
    const merged = mergeArchives([a("2024")], [a("2025"), a("2023")]);
    expect(merged.map((x) => x.season)).toEqual(["2024", "2025", "2023"]);
    const union = mergeArchives([a("2024", ["b1"])], [a("2024", ["b2", "b1"])]);
    expect(union).toHaveLength(1);
    expect(union[0].mappedBedIds).toEqual(["b1", "b2"]);
  });
});

describe("property tests (seeded)", () => {
  const PLANTS = ["tomato", "basil", "lettuce", "carrot"];
  const VARIETIES = [undefined, "A", "B"];

  function randomBed(r: ReturnType<typeof rng>, g: Garden): Bed {
    const width = 2 + r.int(5);
    const height = 2 + r.int(4);
    const cells = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (r.next() < 0.6) cells.push(c(x, y, r.pick(PLANTS), { variety: r.pick(VARIETIES) }));
    }
    const base = oldBed("b", cells.map((cl) => (cl.variety === undefined ? { cellX: cl.cellX, cellY: cl.cellY, plantId: cl.plantId } : cl)), { width, height });
    const bed = reconcileBed(g, base, EPOCH);
    const extra: Planting[] = [
      { id: "plan-1", plantId: "kale", cells: ["0-0", "1-0"], status: "planned", plannedDate: "2026-09-01", updatedAt: T1 },
      { id: "hist-1", plantId: "pea", cells: ["0-1"], status: "cleared", clearedDate: "2026-04-01", updatedAt: T1 },
    ];
    return withPlantings(bed, [...bed.plantings, ...extra]);
  }

  it("splitPlanting preserves the key multiset and the derived cells", () => {
    const r = rng(42);
    const g = garden("g", []);
    for (let n = 0; n < 200; n++) {
      const bed = randomBed(r, g);
      const target = bed.plantings.filter((p) => p.status === "growing")[0];
      if (!target) continue;
      const keys = target.cells.filter(() => r.next() < 0.5);
      const { kept, split } = splitPlanting(target, keys, `split-${n}`);
      const parts = [kept, split].filter((p): p is Planting => p !== null);
      expect(parts.flatMap((p) => p.cells).sort()).toEqual([...target.cells].sort());
      for (const p of parts) checkPlanting(p);
      const i = bed.plantings.indexOf(target);
      const next = [...bed.plantings.slice(0, i), ...parts, ...bed.plantings.slice(i + 1)];
      expect(hashCells(deriveCells(bed, next))).toBe(hashCells(bed.cells));
      if (split) expect(split.successionOf).toBe(target.successionOf);
    }
  });

  it("reconcileBed of random cell edits yields deriveCells(result) ≅ edited cells and keeps all invariants", () => {
    const r = rng(1234);
    const g = garden("g", []);
    for (let n = 0; n < 200; n++) {
      const bed = randomBed(r, g);
      let edited: Garden = { ...g, beds: [bed] };
      const edits = 1 + r.int(6);
      for (let e = 0; e < edits; e++) {
        const x = r.int(bed.width);
        const y = r.int(bed.height);
        if (r.next() < 0.35) edited = oldRemoveCell(edited, "b", x, y);
        else edited = oldSetCell(edited, "b", r.next() < 0.5 ? c(x, y, r.pick(PLANTS)) : c(x, y, r.pick(PLANTS), { variety: r.pick(["A", "B"]) }));
      }
      const result = reconcileBed(g, edited.beds[0], EPOCH);
      expect(hashCells(result.cells)).toBe(hashCells(edited.beds[0].cells));
      checkInvariants([{ ...g, beds: [result] }]);
      expect(result.plantings.filter((p) => p.status !== "growing")).toEqual(bed.plantings.filter((p) => p.status !== "growing"));
      expect(reconcileBed(g, result, EPOCH)).toEqual(result);
    }
  });
});

describe("review round 1: limits, dates, keys, planner import", () => {
  it("over-long strings are truncated at the hard caps, never dropped; legacy values up to them stay intact", () => {
    const [row] = sanitizeCells([c(0, 0, "tomato", { variety: "v".repeat(1500), notes: "n".repeat(25000) })]);
    expect(row.variety).toHaveLength(LIMITS.varietyMax);
    expect(row.notes).toHaveLength(LIMITS.notesMax);
    const b = sanitizePlantings("g", { ...oldBed("b", []), plantings: [growing("p", "kale", ["0-0"], { variety: "v".repeat(1500), notes: "n".repeat(25000) })] });
    expect(b.plantings[0].variety).toHaveLength(LIMITS.varietyMax);
    expect(b.plantings[0].notes).toHaveLength(LIMITS.notesMax);
  });

  it("isIsoDay accepts years below 100 and still rejects impossible days", () => {
    expect(isIsoDay("0002-05-01")).toBe(true);
    expect(isIsoDay("0099-12-31")).toBe(true);
    expect(isIsoDay("0002-02-30")).toBe(false);
    expect(isIsoDay("2024-02-29")).toBe(true);
    expect(isIsoDay("2025-02-29")).toBe(false);
  });

  it("cell keys are canonical: '01-1' and '1-1' are one key, no double row at (1,1)", () => {
    expect(canonicalKey("01-1")).toBe("1-1");
    expect(canonicalKey("1-1; drop")).toBeNull();
    const raw = { ...oldBed("b", []), plantings: [growing("a", "kale", ["01-1", "1-1", "0-00"])] };
    expect(sanitizePlantings("g", raw).plantings[0].cells).toEqual(["1-1", "0-0"]);
    const fx = allFixtures().find((f) => f.name === "hostile")!;
    const r = normalizeGardens(fx.gardens, fx.archives);
    checkInvariants(r.gardens);
    const x5 = r.gardens.find((g) => g.id === "h1")!.beds.find((b) => b.id === "x5")!;
    expect(x5.cells.filter((cl) => cl.cellX === 1 && cl.cellY === 1)).toHaveLength(1);
  });

  it("planner JSON import keeps history and plans under fresh ids", () => {
    const g = normalizeGardens([v5Garden()], []).gardens[0];
    const source = g.beds[0];
    const plan: Planting = { id: "plan", plantId: "kale", cells: ["3-1"], status: "planned", plannedDate: "2026-09-01", successionOf: "hist", updatedAt: T1 };
    const hist: Planting = { id: "hist", plantId: "pea", cells: ["3-1"], status: "cleared", clearedDate: "2026-04-01", updatedAt: T1 };
    const exported = clone(withPlantings(source, [...source.plantings, hist, plan]));
    const target = withPlantings({ ...exported, id: "new-bed" }, []);
    const imported = importedBedPlantings({ id: "new-g", season: "2026" }, target, exported, T2);
    expect(imported).toHaveLength(exported.plantings.length);
    const ids = new Set(exported.plantings.map((p) => p.id));
    expect(imported.every((p) => !ids.has(p.id))).toBe(true);
    const newPlan = imported.find((p) => p.status === "planned")!;
    const newHist = imported.find((p) => p.status === "cleared")!;
    expect(newPlan.successionOf).toBe(newHist.id);
    expect(hashCells(withPlantings(target, imported).cells)).toBe(hashCells(source.cells));
    // a v1 file (cells only) still imports its crops
    const v1 = importedBedPlantings({ id: "new-g", season: "2026" }, target, { cells: v5Garden().beds[0].cells }, T2);
    expect(hashCells(withPlantings(target, v1).cells)).toBe(hashCells(source.cells));
    expect(v1.every((p) => p.updatedAt === T2)).toBe(true);
  });
});
