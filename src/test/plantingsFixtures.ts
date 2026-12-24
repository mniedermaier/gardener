/**
 * Shared fixtures and checks for the plantings tests (design
 * docs/design/seasonal-planning.md §7 PR 1). Not a test file itself.
 */
import { expect } from "vitest";
import type { Bed, CellPlanting, Garden, Planting, SeasonArchive } from "@/types/garden";
import { format } from "date-fns";
import { deriveCells, hashCells, isIsoDay, normalizeGardens, withPlantings } from "@/lib/plantings";

export const c = (cellX: number, cellY: number, plantId: string, extra: Partial<CellPlanting> = {}): CellPlanting => ({ cellX, cellY, plantId, ...extra });

/** A bed in the old (v5) shape: cells only. */
export function oldBed(id: string, cells: CellPlanting[], extra: Partial<Bed> = {}): Bed {
  return { id, name: `Bed ${id}`, x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells, ...extra } as unknown as Bed;
}

export function garden(id: string, beds: Bed[], season = "2026"): Garden {
  return { id, name: `Garden ${id}`, beds, season, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Seeded PRNG (mulberry32): property tests without a new dependency. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
  };
}

// --- older-build simulations (they only know cells) -------------------------------

export function oldSetCell(g: Garden, bedId: string, cell: CellPlanting): Garden {
  return { ...g, beds: g.beds.map((b) => (b.id === bedId ? { ...b, cells: [...b.cells.filter((x) => !(x.cellX === cell.cellX && x.cellY === cell.cellY)), cell] } : b)) };
}

export function oldRemoveCell(g: Garden, bedId: string, x: number, y: number): Garden {
  return { ...g, beds: g.beds.map((b) => (b.id === bedId ? { ...b, cells: b.cells.filter((cl) => !(cl.cellX === x && cl.cellY === y)) } : b)) };
}

export function oldDuplicateBed(g: Garden, bedId: string, newId: string): Garden {
  const source = g.beds.find((b) => b.id === bedId)!;
  return { ...g, beds: [...g.beds, { ...clone(source), id: newId, name: `${source.name} (copy)` }] };
}

export function oldDuplicateGarden(g: Garden, newId: string, bedIds: string[]): Garden {
  return { ...clone(g), id: newId, name: `${g.name} (copy)`, beds: g.beds.map((b, i) => ({ ...clone(b), id: bedIds[i] })) };
}

/** The pre-v6 archiveSeason: a deep copy of the beds (plantings and all), cells emptied. */
export function oldArchiveSeason(g: Garden, archivedAt: string): { garden: Garden; archive: SeasonArchive } {
  return {
    archive: { season: g.season, gardenId: g.id, gardenName: g.name, beds: clone(g.beds), archivedAt },
    garden: { ...g, season: String(Number(g.season) + 1), beds: g.beds.map((b) => ({ ...b, cells: [] })) },
  };
}

/**
 * The PR 1–3 builds' archiveSeason: a snapshot of the beds (without plantings,
 * cellsSig, plantingId), season bumped, growing plantings cleared into
 * history, the archive marked inHistory with all bed ids mapped. PR 4 removed
 * it from the app (endSeason replaces it); tests use it to build the state
 * such a build leaves behind.
 */
export function archiveGardenSeason(garden: Garden, now: Date): { garden: Garden; archive: SeasonArchive } {
  const nowIso = now.toISOString();
  const today = format(now, "yyyy-MM-dd");
  const snapshotBeds = garden.beds.map((b) => {
    const { plantings: _p, cellsSig: _s, ...rest } = b;
    void _p; void _s;
    return {
      ...JSON.parse(JSON.stringify(rest)),
      cells: b.cells.map(({ plantingId: _id, ...c }) => { void _id; return { ...c }; }),
    } as Bed;
  });
  const archive: SeasonArchive = {
    season: garden.season,
    gardenId: garden.id,
    gardenName: garden.name,
    beds: snapshotBeds,
    archivedAt: nowIso,
    mappedBedIds: garden.beds.map((b) => b.id),
    inHistory: true,
  };
  const beds = garden.beds.map((b) =>
    withPlantings(b, b.plantings.map((p) => {
      if (p.status !== "growing") return p;
      return { ...p, status: "cleared" as const, clearedDate: today, updatedAt: nowIso };
    })),
  );
  return { archive, garden: { ...garden, season: String(Number(garden.season) + 1), beds, updatedAt: nowIso } };
}

// --- invariants ------------------------------------------------------------------------

export function checkPlanting(p: Planting): void {
  expect(typeof p.id).toBe("string");
  expect(p.cells.length).toBeGreaterThan(0);
  expect(new Set(p.cells).size).toBe(p.cells.length);
  for (const k of p.cells) expect(k).toMatch(/^\d+-\d+$/);
  for (const d of [p.plannedDate, p.plantedDate, p.clearedDate]) if (d !== undefined) expect(isIsoDay(d)).toBe(true);
  if (p.status === "planned") {
    expect(p.plannedDate).toBeDefined();
    expect(p.plantedDate).toBeUndefined();
    expect(p.clearedDate).toBeUndefined();
  } else if (p.status === "growing") {
    expect(p.clearedDate).toBeUndefined();
  } else {
    expect(p.status).toBe("cleared");
    expect(p.clearedDate).toBeDefined();
  }
  expect(Number.isNaN(Date.parse(p.updatedAt))).toBe(false);
}

/** Every §1 invariant over a set of gardens; returns the garden list for chaining. */
export function checkInvariants(gardens: Garden[]): Garden[] {
  const ids = new Set<string>();
  for (const g of gardens) {
    for (const b of g.beds) {
      expect(Array.isArray(b.plantings)).toBe(true);
      const claimed = new Set<string>();
      for (const p of b.plantings) {
        checkPlanting(p);
        expect(ids.has(p.id), `duplicate id ${p.id}`).toBe(false);
        ids.add(p.id);
        if (p.status !== "growing") continue;
        for (const k of p.cells) {
          expect(claimed.has(k), `double claim ${k} in ${b.id}`).toBe(false);
          claimed.add(k);
        }
      }
      expect(b.cells).toEqual(deriveCells(b, b.plantings));
      expect(b.cellsSig).toBe(hashCells(b.cells));
    }
  }
  return gardens;
}

// --- fixtures ----------------------------------------------------------------------------

export interface Fixture {
  name: string;
  gardens: unknown;
  archives: unknown;
}

/** A v5 garden: interleaved blocks, dates, varieties, notes, a path and an out-of-bounds cell. */
export function v5Garden(): Garden {
  return garden("g1", [
    oldBed("b1", [
      c(0, 0, "tomato", { plantedDate: "2026-05-10", variety: "Matina" }),
      c(1, 0, "basil"),
      c(2, 0, "tomato", { plantedDate: "2026-05-10", variety: "Matina" }),
      c(3, 0, "basil", { notes: "Ecke" }),
      c(0, 1, "tomato", { plantedDate: "2026-05-12" }),
      c(1, 1, "lettuce"),
      c(2, 1, "lettuce"),
    ], { paths: ["3-2"] }),
    oldBed("b2", [c(0, 0, "carrot", { plantedDate: "2026-04-01" }), c(1, 0, "carrot", { plantedDate: "2026-04-01" }), c(5, 5, "carrot")]),
  ]);
}

export function allFixtures(): Fixture[] {
  const base = v5Garden();
  const migrated = normalizeGardens([base], []).gardens[0];

  // An older build edited cells of a migrated garden.
  let edited = oldSetCell(migrated, "b1", c(3, 1, "basil"));
  edited = oldSetCell(edited, "b1", c(1, 1, "lettuce", { variety: "Batavia" }));
  edited = oldRemoveCell(edited, "b2", 0, 0);

  // Older builds duplicated a bed and a garden of migrated data.
  const dupBed = oldDuplicateBed(migrated, "b1", "b9");
  const dupGarden = oldDuplicateGarden(migrated, "g2", ["b21", "b22"]);

  // An older build archived after the migration.
  const archivedOld = oldArchiveSeason(migrated, "2026-10-01T10:00:00.000Z");

  // Two archives by older builds, stored out of order.
  const a1 = oldArchiveSeason(migrated, "2025-10-01T10:00:00.000Z");
  const replanted = oldSetCell(a1.garden, "b1", c(0, 0, "garlic", { plantedDate: "2025-10-20" }));
  const a2 = oldArchiveSeason(replanted, "2026-08-01T10:00:00.000Z");

  // Double claims: a union of two devices' plantings in one bed.
  const doubled = clone(migrated);
  doubled.beds[0].plantings.push(
    { id: "pl-remote-1", plantId: "kale", cells: ["0-0", "1-0"], status: "growing", plantedDate: "2026-06-01", plannedDate: "2026-06-01", updatedAt: "2026-06-01T08:00:00.000Z" },
    { id: "pl-remote-2", plantId: "leek", cells: ["1-1"], status: "growing", updatedAt: "1970-01-01T00:00:00.000Z" },
  );
  // cellsSig still matches cells: the plantings are authoritative and the claims must be resolved.

  // Partially mapped: one archived bed no longer exists.
  const partial = oldArchiveSeason(base, "2026-09-01T10:00:00.000Z");
  const partialGarden = { ...partial.garden, beds: partial.garden.beds.filter((b) => b.id !== "b2") };

  return [
    { name: "v5 garden", gardens: [base], archives: [] },
    { name: "v5 garden with a v5 archive", gardens: [oldArchiveSeason(base, "2026-10-01T10:00:00.000Z").garden], archives: [oldArchiveSeason(base, "2026-10-01T10:00:00.000Z").archive] },
    { name: "migrated", gardens: [migrated], archives: [] },
    { name: "older build edits", gardens: [edited], archives: [] },
    { name: "older build duplicateBed", gardens: [dupBed], archives: [] },
    { name: "older build duplicateGarden", gardens: [migrated, dupGarden], archives: [] },
    { name: "older build archive", gardens: [archivedOld.garden], archives: [archivedOld.archive] },
    { name: "two older archives out of order", gardens: [a2.garden], archives: [a2.archive, a1.archive] },
    { name: "double claims", gardens: [doubled], archives: [] },
    { name: "partially mapped archive", gardens: [partialGarden], archives: [partial.archive] },
    { name: "hostile", gardens: hostileGardens(), archives: [{ season: 7, gardenId: "h1", beds: "x" }, null, { gardenId: "h1", season: "2025", archivedAt: "nope", beds: [] }] },
  ];
}

export function hostileGardens(): unknown {
  const manyKeys = Array.from({ length: 100_000 }, (_, i) => `${i % 300}-${Math.floor(i / 300)}`);
  const manyPlantings = Array.from({ length: 10_000 }, (_, i) => ({ id: `p${i}`, plantId: "bean", cells: ["0-0"], status: "cleared", clearedDate: `20${10 + (i % 15)}-01-01`, updatedAt: "2026-01-01T00:00:00.000Z" }));
  const proto = JSON.parse('{"id":"pp","plantId":"pea","cells":["0-1"],"status":"growing","updatedAt":"2026-01-01T00:00:00.000Z","__proto__":{"polluted":true}}');
  return [
    null,
    "garden",
    { id: "h0", name: "no beds", beds: "nope", season: "2026" },
    {
      id: "h1", name: "hostile", season: "2026", createdAt: "", updatedAt: "",
      beds: [
        null,
        { id: "x1", name: "non-array plantings", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed", plantings: { a: 1 }, cells: [c(0, 0, "tomato")] },
        {
          id: "x2", name: "bad plantings", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed", cells: "nope", cellsSig: "x".repeat(40),
          plantings: [
            42,
            { id: 7, plantId: "tomato", cells: ["0-0", "1-1; drop", "-1-2", "99999-1", 5, "0-0"], status: "growing", updatedAt: "yesterday" },
            { id: "big", plantId: "carrot", cells: manyKeys, status: "growing", plannedDate: "2026-02-30", updatedAt: "2026-01-01T00:00:00.000Z" },
            { id: "contra", plantId: "kale", cells: ["2-2"], status: "planned", plantedDate: "2026-04-01", clearedDate: "2026-13-01", updatedAt: "2026-01-01T00:00:00.000Z" },
            { id: "skip", plantId: "pea", cells: ["2-0"], status: "growing", clearedDate: "2026-06-01", notes: "n".repeat(5000), variety: 3, season: "26", origin: "alien", method: "fly", updatedAt: "2026-01-01T00:00:00.000Z" },
            { id: "x".repeat(500), plantId: "radish", cells: ["1-0"], status: "bogus", updatedAt: "2026-01-01T00:00:00.000Z", futureField: { keep: true } },
            { plantId: "", cells: ["0-2"] },
            { plantId: "y".repeat(65), cells: ["0-2"] },
            proto,
          ],
        },
        { id: "x3", name: "too many", x: 0, y: 0, width: 2, height: 2, environmentType: "outdoor_bed", cells: [], plantings: manyPlantings },
        {
          id: "x5", name: "non-canonical keys", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed",
          cells: [c(1, 1, "kale")],
          plantings: [{ id: "k1", plantId: "kale", cells: ["01-1", "1-1"], status: "growing", updatedAt: "2026-01-01T00:00:00.000Z" }],
        },
        { id: "x4", name: "bad cells", width: "wide", height: -1, cells: [null, { cellX: "1", cellY: 0, plantId: "a" }, { cellX: 1.5, cellY: 0, plantId: "a" }, { cellX: 0, cellY: 0, plantId: 9 }] },
      ],
    },
  ];
}
