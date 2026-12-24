import { describe, it, expect } from "vitest";
import type { Bed, Garden, Planting, SeasonArchive } from "@/types/garden";
import { archiveGardenSeason, normalizeGardens, withPlantings } from "@/lib/plantings";
import { rng } from "./plantingsFixtures";

/**
 * Size budget (design §5.4): a deterministic 10-year heavy user, 20 beds of
 * 60 cells, 3 cycles a year of 5 blocks of 12 cells (300 blocks a year), with
 * umlauts in notes. Budgets are UTF-8 bytes, the stricter of localStorage's
 * UTF-16 code units and express.json's byte limit.
 */
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
const PLANTS = ["carrot", "lettuce", "onion", "beetroot", "spinach", "radish", "kale", "leek"];

function heavyState() {
  const r = rng(2026);
  const hex = (n: number) => Array.from({ length: n }, () => r.int(16).toString(16)).join("");
  const uuid = () => `pl-${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  const day = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const gardenId = "1767225600000";
  const beds: Bed[] = [];
  for (let b = 0; b < 20; b++) {
    const bedId = String(1767225600001 + b);
    const plantings: Planting[] = [];
    for (let year = 2017; year <= 2026; year++) {
      for (let cycle = 0; cycle < 3; cycle++) {
        const current = year === 2026 && cycle === 2;
        for (let block = 0; block < 5; block++) {
          const cells = Array.from({ length: 12 }, (_, i) => `${(block * 2 + (i % 2))}-${Math.floor(i / 2)}`);
          const planted = day(year, 3 + cycle * 3, 1 + block);
          const p: Planting = {
            id: uuid(),
            plantId: r.pick(PLANTS),
            cells,
            status: current ? "growing" : "cleared",
            plannedDate: planted,
            plantedDate: planted,
            updatedAt: `${planted}T08:00:00.000Z`,
          };
          if (!current) p.clearedDate = day(year, 5 + cycle * 3, 10 + block);
          if (block === 0) p.notes = "Gießen früh, Möhren dünnen";
          plantings.push(p);
        }
      }
    }
    beds.push(withPlantings({ id: bedId, name: `Beet ${b + 1}`, x: 0, y: b, width: 10, height: 6, environmentType: "outdoor_bed", cells: [], plantings }, plantings));
  }
  const garden: Garden = { id: gardenId, name: "Hof", season: "2026", beds, createdAt: "2017-01-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" };
  // Archive headers as PR 4 strips them (beds: []).
  const seasonArchives: SeasonArchive[] = Array.from({ length: 10 }, (_, i) => ({
    season: String(2016 + i), gardenId, gardenName: "Hof", beds: [], archivedAt: `${2016 + i}-11-01T10:00:00.000Z`,
    mappedBedIds: beds.map((b) => b.id), inHistory: true,
  }));
  return { gardens: [garden], seasonArchives };
}

describe("size budget (10-year heavy user)", () => {
  const state = heavyState();

  it("has the shape of the §5.4 heavy user", () => {
    const plantings = state.gardens[0].beds.flatMap((b) => b.plantings);
    expect(plantings).toHaveLength(20 * 10 * 15);
    expect(state.gardens[0].beds.reduce((n, b) => n + b.cells.length, 0)).toBe(1200);
  });

  it("gardens + stripped archives stay below 1.5 MB (UTF-8)", () => {
    expect(bytes({ gardens: state.gardens, seasonArchives: state.seasonArchives })).toBeLessThan(1.5 * 1024 * 1024);
  });

  it("until PR 4 strips archives, one season's archive adds at most 100 KB", () => {
    const { archive } = archiveGardenSeason(state.gardens[0], new Date("2026-11-01T10:00:00.000Z"));
    expect(bytes(archive)).toBeLessThanOrEqual(100 * 1024);
    expect(archive.beds.every((b) => !("plantings" in b))).toBe(true);
  });

  it("normalising it is cheap and changes nothing", () => {
    const r = normalizeGardens(state.gardens, state.seasonArchives);
    expect(r.gardens).toEqual(state.gardens);
    // Wall-clock time on a busy test worker is noisy (the full suite runs files in
    // parallel), so take the best of three runs and only guard against a
    // pathological regression (e.g. quadratic work); ~75 ms is typical locally.
    const runs = [0, 1, 2].map(() => {
      const t0 = performance.now();
      normalizeGardens(state.gardens, state.seasonArchives);
      return performance.now() - t0;
    });
    expect(Math.min(...runs)).toBeLessThan(1000);
  });
});
