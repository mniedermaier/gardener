import { describe, it, expect } from "vitest";
import { create } from "zustand";
import { persist, createJSONStorage, type StateStorage } from "zustand/middleware";
import { migratePersistedState, STORE_VERSION } from "@/store";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import type { Bed, CellPlanting, Garden, Planting, SeasonArchive } from "@/types/garden";
import { EPOCH, deriveCells, hashCells } from "@/lib/plantings";
import { archiveGardenSeason, c, checkInvariants, clone, garden, oldBed, v5Garden } from "./plantingsFixtures";

/** What BedCropList builds from bed.cells: plant order of first appearance, anchor cell, count. */
function cropRows(bed: Pick<Bed, "cells">) {
  const rows = new Map<string, { x: number; y: number; count: number; planted: string[] }>();
  for (const cell of bed.cells) {
    const row = rows.get(cell.plantId) ?? { x: cell.cellX, y: cell.cellY, count: 0, planted: [] };
    row.count++;
    if (cell.plantedDate) row.planted.push(cell.plantedDate);
    rows.set(cell.plantId, row);
  }
  return [...rows.entries()].map(([plantId, r]) => ({ plantId, ...r, planted: [...r.planted].sort() }));
}

const strip = (cells: CellPlanting[]) => cells.map(({ plantingId: _id, ...rest }) => { void _id; return rest; });

/** The original cells stably partitioned by block (blocks in first-cell order). */
function partitionByBlock(cells: CellPlanting[]): CellPlanting[] {
  const blocks = new Map<string, CellPlanting[]>();
  for (const cl of cells) {
    const k = JSON.stringify([cl.plantId, cl.variety ?? "", cl.plantedDate ?? "", cl.notes ?? ""]);
    blocks.set(k, [...(blocks.get(k) ?? []), cl]);
  }
  return [...blocks.values()].flat();
}

function v4State() {
  const g = v5Garden();
  // drop what the fixture has out of bounds: today's consumers would show it, deriveCells hides it
  g.beds[1].cells = g.beds[1].cells.filter((cl) => cl.cellX < 4 && cl.cellY < 3);
  return { gardens: [g], seasonArchives: [] as SeasonArchive[], tasks: [], locale: "de" };
}

describe("persist migration to v6", () => {
  it("uses persist version 8 (v7: archives in history drop their bed copies; v8: plan task mode)", () => {
    expect(STORE_VERSION).toBe(8);
  });

  it("v8: existing users get plan tasks as suggestions; a stored choice stays", () => {
    expect(migratePersistedState(v4State(), 7).planTaskMode).toBe("suggest");
    expect(migratePersistedState({ ...v4State(), planTaskMode: "off" }, 7).planTaskMode).toBe("off");
  });

  it("a v6 state (PR 1–3 build) with an archive in history: migrate strips its beds, the gardens stay as they are", () => {
    const v6 = migratePersistedState(v4State(), 5);
    const ended = archiveGardenSeason(v6.gardens[0], new Date(2026, 9, 1, 12));
    expect(ended.archive.beds.length).toBeGreaterThan(0);
    const state = clone({ ...v6, gardens: [ended.garden], seasonArchives: [ended.archive] });
    const after = migratePersistedState(clone(state), 6);
    const { beds: _beds, ...header } = ended.archive;
    void _beds;
    expect(after.seasonArchives).toEqual([{ ...header, beds: [] }]);
    expect(after.gardens).toEqual(state.gardens);
  });

  for (const version of [4, 5]) {
    it(`v${version} state → v6: cells unchanged up to block order, BedCropList rows identical`, () => {
      const before = v4State();
      const original = clone(before.gardens);
      const after = migratePersistedState(clone(before), version);
      checkInvariants(after.gardens);
      after.gardens[0].beds.forEach((bed, i) => {
        const orig = original[0].beds[i].cells;
        expect(strip(bed.cells)).toEqual(partitionByBlock(orig));
        expect(hashCells(bed.cells)).toBe(hashCells(orig));
        expect(cropRows(bed)).toEqual(cropRows({ cells: orig }));
        expect(bed.cells).toEqual(deriveCells(bed, bed.plantings));
        for (const p of bed.plantings) {
          expect(p.updatedAt).toBe(EPOCH);
          expect(p.id.startsWith(`pl-m-g1-${bed.id}-`)).toBe(true);
        }
      });
      if (version === 4) {
        expect(after.unitSystem).toBe("metric");
        expect(after.currency).toBe("EUR");
      }
    });
  }

  it("cells are identical (not just partitioned) when blocks do not interleave", () => {
    const g = garden("g", [oldBed("b", [c(0, 0, "carrot"), c(1, 0, "carrot"), c(2, 0, "onion"), c(3, 0, "onion")])]);
    const after = migratePersistedState({ gardens: [clone(g)], seasonArchives: [] }, 5);
    expect(strip(after.gardens[0].beds[0].cells)).toEqual(g.beds[0].cells);
  });

  it("a legacy v4 cell with a 3000-char note survives the migration intact", () => {
    // Intact, not truncated: the 2,000-char limit is the input's maxLength; stored data
    // is only cut at the hard cap (20,000), so nothing a user wrote before is lost.
    const note = "Notiz äöü ".repeat(300);
    const g = garden("g", [oldBed("b", [c(0, 0, "tomato", { notes: note, variety: "x".repeat(150) })])]);
    const after = migratePersistedState({ gardens: [g], seasonArchives: [] }, 4);
    expect(after.gardens[0].beds[0].cells[0].notes).toBe(note);
    expect(after.gardens[0].beds[0].cells[0].variety).toBe("x".repeat(150));
    expect(after.gardens[0].beds[0].plantings[0].notes).toBe(note);
  });

  it("an old archive is converted, the archive list is kept", () => {
    const g = v5Garden();
    const archive: SeasonArchive = { season: "2025", gardenId: "g1", gardenName: "G", beds: clone(g.beds), archivedAt: "2025-10-01T12:00:00.000Z" };
    const after = migratePersistedState({ gardens: [g], seasonArchives: [archive] }, 5);
    expect(after.seasonArchives).toHaveLength(1);
    expect(after.seasonArchives[0].inHistory).toBe(true);
    // Converted into history, so only the header stays (PR 4 strips the bed copies).
    expect(after.seasonArchives[0]).toMatchObject({ season: "2025", gardenId: "g1", archivedAt: archive.archivedAt, beds: [] });
    expect(after.gardens[0].beds[0].plantings.some((p) => p.status === "cleared" && p.clearedDate === "2025-10-01")).toBe(true);
  });

  it("the v4/v5 code paths pass a v6 payload through unchanged (older builds keep working on it)", () => {
    const v6 = migratePersistedState(v4State(), 5);
    const payload = clone({ ...v6, unitSystem: "imperial", currency: "SEK" });
    for (const storedVersion of [6, 7]) {
      expect(migratePersistedState(clone(payload), storedVersion)).toEqual(payload);
    }
  });
});

// --- downgrade round trip through real zustand persist ----------------------------------

type NewStore = GardenSlice & { seasonArchives: SeasonArchive[] };
type OldStore = { gardens: Garden[]; seasonArchives: SeasonArchive[]; oldSetCell: (gid: string, bid: string, cell: CellPlanting) => void };

function memoryStorage(): { storage: StateStorage; data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    storage: {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => { data.set(k, v); },
      removeItem: (k) => { data.delete(k); },
    },
  };
}

function newBuild(storage: StateStorage) {
  return create<NewStore>()(
    persist(
      (...a) => ({ ...createGardenSlice(...(a as Parameters<typeof createGardenSlice>)), seasonArchives: [] }),
      {
        name: "gardener-test",
        version: STORE_VERSION,
        storage: createJSONStorage(() => storage),
        partialize: (s) => ({ gardens: s.gardens, seasonArchives: s.seasonArchives }) as unknown as NewStore,
        migrate: (p, v) => migratePersistedState(p, v) as unknown as NewStore,
      },
    ),
  );
}

/** An older build: v5 options, no idea of plantings; it edits cells the old way. */
function oldBuild(storage: StateStorage) {
  return create<OldStore>()(
    persist(
      (set) => ({
        gardens: [],
        seasonArchives: [],
        oldSetCell: (gid, bid, cell) =>
          set((s) => ({
            gardens: s.gardens.map((g) => (g.id !== gid ? g : {
              ...g,
              beds: g.beds.map((b) => (b.id !== bid ? b : { ...b, cells: [...b.cells.filter((x) => !(x.cellX === cell.cellX && x.cellY === cell.cellY)), cell] })),
            })),
          })),
      }),
      {
        name: "gardener-test",
        version: 5,
        storage: createJSONStorage(() => storage),
        partialize: (s) => ({ gardens: s.gardens, seasonArchives: s.seasonArchives }) as unknown as OldStore,
        // The v5 migrate has nothing to do for a v6 payload (all its steps are `version < n`).
        migrate: (p) => p as OldStore,
      },
    ),
  );
}

describe("downgrade round trip (real zustand persist)", () => {
  it("new build writes v6 → older build edits cells and writes v5 → new build reconciles the edit", () => {
    const { storage, data } = memoryStorage();
    const a = newBuild(storage);
    const gid = a.getState().addGarden("G");
    a.getState().addBed(gid, { name: "edited", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed" });
    a.getState().addBed(gid, { name: "untouched", x: 0, y: 1, width: 4, height: 3, environmentType: "outdoor_bed" });
    const [b1, b2] = a.getState().gardens[0].beds.map((b) => b.id);
    a.getState().setCell(gid, b1, { cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-05-01" });
    a.getState().setCell(gid, b1, { cellX: 1, cellY: 0, plantId: "tomato", plantedDate: "2026-05-01" });
    a.getState().setCell(gid, b2, { cellX: 0, cellY: 0, plantId: "carrot" });
    const extra = (id: string): Planting[] => [
      { id: `${id}-plan`, plantId: "kale", cells: ["2-2"], status: "planned", plannedDate: "2026-09-01", updatedAt: "2026-06-01T00:00:00.000Z" },
      { id: `${id}-hist`, plantId: "pea", cells: ["3-2"], status: "cleared", plantedDate: "2026-03-01", clearedDate: "2026-05-15", updatedAt: "2026-05-15T00:00:00.000Z" },
    ];
    for (const [bid, tag] of [[b1, "e"], [b2, "u"]] as const) {
      const bed = a.getState().gardens[0].beds.find((b) => b.id === bid)!;
      a.getState().setBedPlantings(gid, bid, [...bed.plantings, ...extra(tag)]);
    }
    expect(JSON.parse(data.get("gardener-test")!).version).toBe(STORE_VERSION);
    const untouchedBefore = a.getState().gardens[0].beds[1];

    const old = oldBuild(storage);
    expect(old.getState().gardens).toHaveLength(1);
    old.getState().oldSetCell(gid, b1, { cellX: 3, cellY: 0, plantId: "basil" });
    old.getState().oldSetCell(gid, b1, { cellX: 1, cellY: 0, plantId: "tomato", plantedDate: "2026-05-01", variety: "Matina" });
    expect(JSON.parse(data.get("gardener-test")!).version).toBe(5);

    const c2 = newBuild(storage);
    const gardens = c2.getState().gardens;
    checkInvariants(gardens);
    const edited = gardens[0].beds[0];
    expect(edited.cells.find((cl) => cl.cellX === 3)?.plantId).toBe("basil");
    expect(edited.cells.find((cl) => cl.cellX === 1)?.variety).toBe("Matina");
    expect(edited.plantings.filter((p) => p.status !== "growing")).toEqual(extra("e"));
    expect(gardens[0].beds[1]).toEqual(untouchedBefore);
    // and it is written back as v6
    expect(JSON.parse(data.get("gardener-test")!).version).toBe(STORE_VERSION);
  });
});
