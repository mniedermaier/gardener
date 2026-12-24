import type { StateCreator } from "zustand";
import type { Garden, Bed, CellPlanting, Planting, SeasonArchive } from "@/types/garden";
import {
  cellKey, cropFields as fieldsOf, fitToBed, handOverCells, joinTarget, newPlantingId, normalizeGardens,
  resolveDoubleClaims, sameFields, sanitizeCells, splitPlanting, withPlantings, type CropFields,
} from "@/lib/plantings";

/**
 * Beds keep their plantings (lib/plantings.ts) as the source of truth; every
 * action below writes through withPlantings, so `cells` is always the derived
 * projection and `cellsSig` its signature.
 */
export interface GardenSlice {
  gardens: Garden[];
  activeGardenId: string | null;
  addGarden: (name: string) => string;
  deleteGarden: (id: string) => void;
  setActiveGarden: (id: string | null) => void;
  addBed: (gardenId: string, bed: Omit<Bed, "id" | "cells" | "plantings" | "cellsSig">) => void;
  /** A `cells` key hands the cells over (PR 1 call sites); they are reconciled into plantings. */
  updateBed: (gardenId: string, bedId: string, updates: Partial<Omit<Bed, "id" | "plantings" | "cellsSig">>) => void;
  deleteBed: (gardenId: string, bedId: string) => void;
  setCell: (gardenId: string, bedId: string, cell: CellPlanting) => void;
  updateCell: (gardenId: string, bedId: string, cellX: number, cellY: number, updates: Partial<CellPlanting>) => void;
  removeCell: (gardenId: string, bedId: string, cellX: number, cellY: number) => void;
  togglePath: (gardenId: string, bedId: string, cellX: number, cellY: number) => void;
  duplicateGarden: (gardenId: string) => string;
  duplicateBed: (gardenId: string, bedId: string) => void;
  /** Undo for deleteBed: puts the bed (same id) back at its old position. */
  restoreBed: (gardenId: string, bed: Bed, index: number) => void;
  /** Undo for deleteGarden: puts the garden (same id) back and selects it. */
  restoreGarden: (garden: Garden, index: number) => void;
  /** Replaces a bed's plantings (undo snapshots); cells are re-derived. */
  setBedPlantings: (gardenId: string, bedId: string, plantings: Planting[]) => void;
  /** Replaces a garden by id (garden-level undo snapshots); every bed is re-derived. */
  replaceGarden: (garden: Garden) => void;
}

let nextId = Date.now();
const genId = () => String(nextId++);
const SEASON_RE = /^\d{4}$/;

type Fields = CropFields;

/** Removes a key from the plantings of these statuses that hold it; emptied plantings are deleted. */
function withoutKey(plantings: Planting[], key: string, now: string, statuses: ReadonlyArray<Planting["status"]> = ["growing"]): Planting[] {
  const out: Planting[] = [];
  for (const p of plantings) {
    if (!statuses.includes(p.status) || !p.cells.includes(key)) { out.push(p); continue; }
    const cells = p.cells.filter((k) => k !== key);
    if (cells.length > 0) out.push({ ...p, cells, updatedAt: now });
  }
  return out;
}

/** Sets the crop fields of a planting, keeping plannedDate/season consistent with plantedDate. */
function applyFields(p: Planting, fields: Fields, season: string, now: string): Planting {
  const next: Planting = { ...p, plantId: fields.plantId, updatedAt: now };
  for (const k of ["variety", "plantedDate", "notes"] as const) {
    if (fields[k] === undefined) delete next[k];
    else next[k] = fields[k];
  }
  if (next.status === "growing" && (p.plannedDate === undefined || p.plannedDate === p.plantedDate)) {
    if (next.plantedDate) next.plannedDate = next.plantedDate;
    else delete next.plannedDate;
  }
  if (next.plantedDate) delete next.season;
  else if (!next.season && SEASON_RE.test(season)) next.season = season;
  return next;
}

/** A new growing planting from a user action. */
function newGrowing(fields: Fields, keys: string[], season: string, now: string): Planting {
  const p: Planting = { id: newPlantingId(), ...fields, cells: keys, status: "growing", updatedAt: now };
  if (fields.plantedDate) p.plannedDate = fields.plantedDate;
  else if (SEASON_RE.test(season)) p.season = season;
  return p;
}

/** Growing + planned plantings with fresh ids, for a duplicate (history stays with the original). */
function copyPlantings(plantings: Planting[], now: string): Planting[] {
  const kept = plantings.filter((p) => p.status !== "cleared");
  const ids = new Map(kept.map((p) => [p.id, newPlantingId()]));
  return kept.map((p) => {
    const copy: Planting = { ...p, id: ids.get(p.id)!, cells: [...p.cells], updatedAt: now };
    if (p.successionOf !== undefined) {
      const mapped = ids.get(p.successionOf);
      if (mapped) copy.successionOf = mapped;
      else delete copy.successionOf;
    }
    return copy;
  });
}

function cloneBed(source: Bed, overrides: Partial<Bed>, now: string): Bed {
  const { plantings, cellsSig: _sig, cells: _cells, ...rest } = source;
  void _sig; void _cells;
  const base = { ...JSON.parse(JSON.stringify(rest)), ...overrides, cells: [], plantings: [] } as Bed;
  return withPlantings(base, copyPlantings(plantings ?? [], now));
}

type SliceState = GardenSlice & { seasonArchives?: SeasonArchive[] };

export const createGardenSlice: StateCreator<SliceState, [], [], GardenSlice> = (set) => {
  /** Applies `fn` to one bed of one garden and stamps the garden. */
  const updateBedIn = (gardenId: string, bedId: string, fn: (bed: Bed, garden: Garden, now: string) => Bed) =>
    set((state) => {
      const now = new Date().toISOString();
      return {
        gardens: state.gardens.map((g) =>
          g.id === gardenId
            ? { ...g, beds: g.beds.map((b) => (b.id === bedId ? fn(b, g, now) : b)), updatedAt: now }
            : g
        ),
      };
    });

  /** Normalises gardens put back from a snapshot, and maps archives of them. */
  const normalizeInto = (state: SliceState, gardens: Garden[]): Partial<SliceState> => {
    const normalized = normalizeGardens(gardens, state.seasonArchives ?? []);
    return state.seasonArchives
      ? { gardens: normalized.gardens, seasonArchives: normalized.archives }
      : { gardens: normalized.gardens };
  };

  return {
    gardens: [],
    activeGardenId: null,

    addGarden: (name) => {
      const id = genId();
      set((state) => ({
        gardens: [
          ...state.gardens,
          { id, name, beds: [], season: String(new Date().getFullYear()), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        ],
        activeGardenId: id,
      }));
      return id;
    },

    deleteGarden: (id) =>
      set((state) => ({
        gardens: state.gardens.filter((g) => g.id !== id),
        activeGardenId: state.activeGardenId === id ? null : state.activeGardenId,
      })),

    setActiveGarden: (id) => set({ activeGardenId: id }),

    addBed: (gardenId, bed) =>
      set((state) => ({
        gardens: state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          // Derived fields a caller might pass at runtime are dropped.
          const { cells: _c, plantings: _p, cellsSig: _s, ...fields } = bed as Bed;
          void _c; void _p; void _s;
          const created = withPlantings({ ...fields, id: genId(), cells: [], plantings: [] }, []);
          return { ...g, beds: [...g.beds, created], updatedAt: new Date().toISOString() };
        }),
      })),

    updateBed: (gardenId, bedId, updates) =>
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const { cells, plantings: _p, cellsSig: _s, id: _id, ...fields } = updates as Partial<Bed>;
        void _p; void _s; void _id;
        const merged: Bed = { ...b, ...fields };
        const resized = "width" in fields || "height" in fields || "paths" in fields;
        const plantings = resized ? fitToBed(merged, b.plantings, now) : b.plantings;
        if ("cells" in updates) return handOverCells(g, { ...merged, plantings }, cells, now);
        return withPlantings(merged, plantings);
      }),

    deleteBed: (gardenId, bedId) =>
      set((state) => ({
        gardens: state.gardens.map((g) =>
          g.id === gardenId
            ? { ...g, beds: g.beds.filter((b) => b.id !== bedId), updatedAt: new Date().toISOString() }
            : g
        ),
      })),

    setCell: (gardenId, bedId, cell) =>
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const [row] = sanitizeCells([cell]);
        if (!row || row.cellX >= b.width || row.cellY >= b.height || (b.paths ?? []).includes(cellKey(row.cellX, row.cellY))) return b;
        const key = cellKey(row.cellX, row.cellY);
        const fields = fieldsOf(row);
        let plantings = withoutKey(b.plantings, key, now);
        // An undo hands back a derived cell: it rejoins its own block when that still fits.
        const target = joinTarget(plantings, fields, row.plantingId);
        if (target) {
          plantings = plantings.map((p) => (p === target ? { ...p, cells: [...p.cells, key], updatedAt: now } : p));
        } else {
          plantings = [...plantings, newGrowing(fields, [key], g.season, now)];
        }
        return withPlantings(b, plantings);
      }),

    updateCell: (gardenId, bedId, cellX, cellY, updates) =>
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const key = cellKey(cellX, cellY);
        const index = b.plantings.findIndex((p) => p.status === "growing" && p.cells.includes(key));
        if (index < 0) return b;
        const owner = b.plantings[index];
        const [row] = sanitizeCells([{ cellX, cellY, ...fieldsOf(owner), ...updates }]);
        if (!row) return b;
        const fields = fieldsOf(row);
        if (sameFields(owner, fields)) return b;
        // The only cell of its planting: edit in place, the id stays.
        if (owner.cells.length === 1) {
          const plantings = [...b.plantings];
          plantings[index] = applyFields(owner, fields, g.season, now);
          return withPlantings(b, plantings);
        }
        // One cell of a block leaves it: it joins a block with the new fields, or splits off.
        const rest = b.plantings.map((p, i) => (i === index ? { ...p, cells: p.cells.filter((k) => k !== key), updatedAt: now } : p));
        const target = joinTarget(rest, fields);
        if (target) {
          const at = rest.indexOf(target);
          if (owner.cells[0] === key && at > index) {
            // The key was the owner's first cell: the joined block moves to the owner's place
            // with the key first, so first appearances in cells (BedCropList's anchors) stay put.
            const moved = rest.filter((p) => p !== target);
            moved.splice(index, 0, { ...target, cells: [key, ...target.cells], updatedAt: now });
            return withPlantings(b, moved);
          }
          return withPlantings(b, rest.map((p) => (p === target ? { ...p, cells: [...p.cells, key], updatedAt: now } : p)));
        }
        const { kept, split } = splitPlanting(owner, [key], newPlantingId(), now);
        const block = applyFields(split!, fields, g.season, now);
        const plantings = [...b.plantings];
        // The new block goes before its origin when it took the origin's first cell, so the
        // first appearance of every crop in cells (BedCropList's order and anchor) stays put.
        if (owner.cells[0] === key) plantings.splice(index, 1, block, kept!);
        else plantings.splice(index, 1, kept!, block);
        return withPlantings(b, plantings);
      }),

    removeCell: (gardenId, bedId, cellX, cellY) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => withPlantings(b, withoutKey(b.plantings, cellKey(cellX, cellY), now))),

    togglePath: (gardenId, bedId, cellX, cellY) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const key = cellKey(cellX, cellY);
        const paths = new Set(b.paths ?? []);
        if (paths.has(key)) {
          paths.delete(key);
          return withPlantings({ ...b, paths: Array.from(paths) }, b.plantings);
        }
        paths.add(key);
        // A path removes the crop on this cell, and plans for it.
        return withPlantings({ ...b, paths: Array.from(paths) }, withoutKey(b.plantings, key, now, ["growing", "planned"]));
      }),

    duplicateGarden: (gardenId) => {
      const id = genId();
      set((state) => {
        const source = state.gardens.find((g) => g.id === gardenId);
        if (!source) return state;
        const now = new Date().toISOString();
        const { beds: _beds, ...fields } = source;
        void _beds;
        const clone: Garden = {
          ...JSON.parse(JSON.stringify(fields)),
          id,
          name: `${source.name} (copy)`,
          beds: source.beds.map((b) => cloneBed(b, { id: genId() }, now)),
          createdAt: now,
          updatedAt: now,
        };
        return { gardens: [...state.gardens, clone], activeGardenId: id };
      });
      return id;
    },

    duplicateBed: (gardenId, bedId) =>
      set((state) => ({
        gardens: state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          const source = g.beds.find((b) => b.id === bedId);
          if (!source) return g;
          const now = new Date().toISOString();
          const clone = cloneBed(source, { id: genId(), name: `${source.name} (copy)`, y: g.beds.length }, now);
          return { ...g, beds: [...g.beds, clone], updatedAt: now };
        }),
      })),

    restoreBed: (gardenId, bed, index) =>
      set((state) => {
        const garden = state.gardens.find((g) => g.id === gardenId);
        if (!garden || garden.beds.some((b) => b.id === bed.id)) return state;
        const gardens = state.gardens.map((g) => {
          if (g !== garden) return g;
          const beds = [...g.beds];
          beds.splice(Math.min(index, beds.length), 0, bed);
          return { ...g, beds, updatedAt: new Date().toISOString() };
        });
        return normalizeInto(state, gardens);
      }),

    restoreGarden: (garden, index) =>
      set((state) => {
        if (state.gardens.some((g) => g.id === garden.id)) return state;
        const gardens = [...state.gardens];
        gardens.splice(Math.min(index, gardens.length), 0, garden);
        return { ...normalizeInto(state, gardens), activeGardenId: garden.id };
      }),

    setBedPlantings: (gardenId, bedId, plantings) =>
      updateBedIn(gardenId, bedId, (b) => withPlantings(b, resolveDoubleClaims(fitToBed(b, plantings)))),

    replaceGarden: (garden) =>
      set((state) => ({
        gardens: state.gardens.map((g) =>
          g.id === garden.id
            ? { ...garden, beds: garden.beds.map((b) => withPlantings(b, resolveDoubleClaims(fitToBed(b, b.plantings ?? [])))) }
            : g
        ),
      })),
  };
};
