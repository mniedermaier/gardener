import type { Bed, BedLayout, Garden, Planting, RowDirection, TrellisEdge } from "@/types/garden";
import { LIMITS, newPlantingId } from "./plantings";
import type { Plant } from "@/types/plant";
import { apportion, bedLayout, effectiveCount, intercropPlants, isRowDirection, isSquareFootprint, isTrellisEdge, plantsInPlanting, rowShape, sanitizeCellSize, usableKeyCount } from "./plantCounts";
import { plantMapOf } from "./plantCatalog";
import { bedIntercrops, intercropSet } from "./layers";
import { FREE_PLANTING_KEYS, freeIntercrops, freePlantings, isRectangle, rectKeys, splitIntoRects } from "./freeBeds";

/**
 * A shared row: [x, y, plantId], for a planting with its own plant count [x, y, plantId, plants per cell, group]
 * (the group keeps counted plantings of the same crop apart), and for one plant across a rectangle of squares
 * [x, y, plantId, plants per cell, group, 1] (design plant-counts §6.4, §7.2). Older importers read the first four.
 */
type SharedRow = [number, number, string, density?: number, group?: number, onePlant?: 1];
/**
 * A free-bed rectangle: [x, y, w, h, plantId], with its own plant count [x, y, w, h, plantId, plants], and for a row
 * [x, y, w, h, plantId, plants or 0, direction] (design plant-counts §6.4), only for a row that is one rectangle.
 * Importers without rows read 0 as "no count".
 */
type SharedRect =
  | [number, number, number, number, string]
  | [number, number, number, number, string, number]
  | [number, number, number, number, string, number, RowDirection];

interface SharedGardenTemplate {
  v: 1;
  name: string;
  beds: Array<{
    name: string;
    w: number;
    h: number;
    env: string;
    /** The bed's own cell size in cm (absent: the importer's global size). */
    cs?: number;
    /** The bed's layout; absent = the classic grid (design plant-counts §6.4). */
    l?: BedLayout;
    te?: TrellisEdge;
    /** Classic and square beds; free beds carry `r` instead, so an older importer creates them empty. */
    cells?: SharedRow[];
    /**
     * Growing intercrops of classic and square beds (design intercropping §12), rows like `cells`; a key may appear
     * in several rows. Older importers ignore it and create the main layer only.
     */
    ic?: SharedRow[];
    /** Free beds: the growing plantings as rectangles (a planting of another shape split into several). */
    r?: SharedRect[];
    /**
     * Growing intercrops of free beds (design intercropping §12), rectangles like `r` that may overlap anything.
     * Older importers ignore it and create the main layer only.
     */
    ir?: SharedRect[];
  }>;
}

/** Plants per cell of a counted planting, two decimals (design plant-counts §6.4). */
function rowDensity(p: Planting | undefined): number | undefined {
  const count = p ? effectiveCount(p) : undefined;
  return count ? Math.round((count.plants / count.cells) * 100) / 100 : undefined;
}

/**
 * A free bed's growing plantings (or `groups`, its intercrops) as rectangles; a counted rectangle carries its share of the plants.
 * A row (`rowDirection`) is shared as a row only while it is one rectangle. A row of another shape counts by the area
 * rule (lib/plantCounts.ts rowShape), so its rectangles carry their share of its plants as a count instead (apportion,
 * the total stays exact): each one as a row would count its own length and the total would change on the way.
 * `intercrops`: the layer is the bed's intercrops, which count on usable keys only (intercropPlants: no path keys).
 * A link carries no paths, so each rectangle gets its share of that total by its usable keys and counts it on all
 * of its keys at the other end; a rectangle wholly on a path still carries 1 plant (a link count is at least 1).
 */
function bedRects(b: Bed, catalog: ReadonlyMap<string, Plant>, intercrops = false, groups = freePlantings(b.cells), layer: Planting[] = b.plantings ?? []): SharedRect[] {
  const byId = new Map(layer.map((p) => [p.id, p]));
  const out: SharedRect[] = [];
  for (const g of groups) {
    const planting = g.plantingId !== undefined ? byId.get(g.plantingId) : undefined;
    const count = planting ? effectiveCount(planting) : undefined;
    const rects = splitIntoRects(g.keys);
    if (planting && isRowDirection(planting.rowDirection) && !rowShape(planting)) {
      // A free bed always has its own cell size (bedLayout), so the global size passed here is never read.
      const plant = catalog.get(planting.plantId);
      const cm = b.cellSizeCm ?? 0;
      const total = intercrops ? intercropPlants(planting, plant, b, cm) : plantsInPlanting(planting, plant, b, cm);
      const shares = apportion(total, rects.map((r) => (intercrops ? usableKeyCount(rectKeys(r), b) : r.w * r.h)));
      rects.forEach((r, i) => out.push([r.x, r.y, r.w, r.h, g.plantId, Math.max(1, shares[i])]));
      continue;
    }
    const direction = planting && isRowDirection(planting.rowDirection) ? planting.rowDirection : undefined;
    for (const r of rects) {
      const plants = count ? Math.max(1, Math.round((r.w * r.h * count.plants) / count.cells)) : 0;
      if (direction) out.push([r.x, r.y, r.w, r.h, g.plantId, plants, direction]);
      else if (plants > 0) out.push([r.x, r.y, r.w, r.h, g.plantId, plants]);
      else out.push([r.x, r.y, r.w, r.h, g.plantId]);
    }
  }
  return out;
}

function bedToTemplate(b: Bed, plants: ReadonlyMap<string, Plant>): SharedGardenTemplate["beds"][number] {
  const byId = new Map((b.plantings ?? []).map((p) => [p.id, p]));
  const layout = bedLayout(b);
  const shared: SharedGardenTemplate["beds"][number] = {
    name: b.name,
    w: b.width,
    h: b.height,
    env: b.environmentType ?? "outdoor_bed",
  };
  if (layout === "free") {
    shared.r = bedRects(b, plants);
    // Growing intercrops (the ones every other reader counts), their usable keys as rectangles (design intercropping §12).
    const ir = bedRects(b, plants, true, freeIntercrops(b), bedIntercrops(b));
    if (ir.length > 0) shared.ir = ir;
  }
  else {
    const groups = new Map<string, { id: number; density: number; onePlant: boolean }>();
    shared.cells = b.cells.map((c): SharedRow => {
      const planting = c.plantingId === undefined ? undefined : byId.get(c.plantingId);
      const count = planting && effectiveCount(planting);
      if (!planting || !count) return [c.cellX, c.cellY, c.plantId];
      let group = groups.get(planting.id);
      if (!group) {
        const keys = planting.cells.length;
        const total = plantsInPlanting(planting, plants.get(planting.plantId), b, b.cellSizeCm ?? 0);
        const rounded = Math.round((count.plants / count.cells) * 100) / 100;
        const density = rounded > 0 && Math.round(rounded * keys) === total ? rounded : total / keys;
        group = { id: groups.size, density, onePlant: isSquareFootprint(b, planting) };
        groups.set(planting.id, group);
      }
      return group.onePlant ? [c.cellX, c.cellY, c.plantId, group.density, group.id, 1] : [c.cellX, c.cellY, c.plantId, group.density, group.id];
    });
  }
  if (layout === "squares" && b.trellis?.edge) shared.te = b.trellis.edge;
  if (b.cellSizeCm !== undefined) shared.cs = b.cellSizeCm;
  if (layout !== "grid") shared.l = layout;
  // Free beds share their intercrops as rectangles (`ir`, above).
  if (layout !== "free") {
    const paths = new Set(b.paths ?? []);
    const ic: SharedRow[] = [];
    // The intercrops every other reader counts (layeredPlantings), in layer order.
    for (const p of intercropSet(b)) {
      if (p.status !== "growing") continue;
      const d = rowDensity(p);
      for (const key of p.cells) {
        if (paths.has(key)) continue;
        const [x, y] = key.split("-").map(Number);
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= b.width || y >= b.height) continue;
        ic.push(d === undefined ? [x, y, p.plantId] : [x, y, p.plantId, d]);
      }
    }
    if (ic.length > 0) shared.ic = ic;
  }
  return shared;
}

function gardenToTemplate(garden: Garden, plants: ReadonlyMap<string, Plant>): SharedGardenTemplate {
  return { v: 1, name: garden.name, beds: garden.beds.map((b) => bedToTemplate(b, plants)) };
}

/** `plants`: the catalog for counting rows that are not one rectangle (default: the built-in plants). */
export function encodeGardenToUrl(garden: Garden, plants: ReadonlyMap<string, Plant> = plantMapOf([])): string {
  const template = gardenToTemplate(garden, plants);
  const json = JSON.stringify(template);
  const encoded = btoa(unescape(encodeURIComponent(json)));
  return encoded;
}

export function decodeGardenFromUrl(encoded: string): SharedGardenTemplate | null {
  try {
    const json = decodeURIComponent(escape(atob(encoded)));
    const template = JSON.parse(json) as SharedGardenTemplate;
    if (template.v !== 1 || !template.name || !Array.isArray(template.beds)) {
      return null;
    }
    // A link is untrusted: a bed entry that is not an object (null, a number) is dropped, not rendered.
    template.beds = template.beds.filter((b): b is SharedGardenTemplate["beds"][number] => typeof b === "object" && b !== null && !Array.isArray(b));
    return template;
  } catch {
    return null;
  }
}

export function generateShareUrl(garden: Garden, plants?: ReadonlyMap<string, Plant>): string {
  const encoded = encodeGardenToUrl(garden, plants);
  const base = window.location.origin + window.location.pathname;
  return `${base}#/import?t=${encoded}`;
}

/** A link bed's side in cells: at least 1; undefined when it is not a finite number. */
function linkBedSide(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.floor(v)) : undefined;
}

/**
 * A link bed above LIMITS.linkBedCells (each side counted as at least one
 * cell): refused on import, because links are untrusted and opened by others
 * (design plant-counts §9). Size and grid fields of the beds that pass are
 * sanitised by addBed.
 */
export function isLinkBedTooLarge(bed: { w: unknown; h: unknown }): boolean {
  const w = linkBedSide(bed.w);
  const h = linkBedSide(bed.h);
  return w !== undefined && h !== undefined && w * h > LIMITS.linkBedCells;
}

/** Plants per cell from a link row, at most the plant cap. */
function linkDensity(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.min(v, LIMITS.countPlants);
}

interface LinkRow { x: number; y: number; plantId: string; density?: number; group?: number; onePlant?: true }

/** A link row inside the bed, or null (a shared link is untrusted input). */
function linkRow(row: unknown, bed: Pick<Bed, "width" | "height">): LinkRow | null {
  if (!Array.isArray(row)) return null;
  const [x, y, plantId, density, group, onePlant] = row as unknown[];
  if (!Number.isInteger(x) || !Number.isInteger(y) || (x as number) < 0 || (y as number) < 0 || (x as number) >= bed.width || (y as number) >= bed.height) return null;
  if (typeof plantId !== "string" || !plantId || plantId.length > 64) return null;
  const d = linkDensity(density);
  const id = d !== undefined && typeof group === "number" && Number.isSafeInteger(group) && group >= 0 && group < LIMITS.linkBedCells ? group : undefined;
  const out: LinkRow = { x: x as number, y: y as number, plantId, density: d, group: id };
  // One plant across a rectangle only with a group: without one, the rows of two plantings could merge.
  if (id !== undefined && onePlant === 1) out.onePlant = true;
  return out;
}

/**
 * Growing plantings of a link bed whose rows carry plant densities: one per crop
 * and density for older links, or per original planting when a group is supplied.
 */
function plantingsFromRows(rows: ReturnType<typeof linkRow>[], season: string | undefined, now: string, squares = false): Planting[] {
  const groups = new Map<string, { p: Planting; density?: number; onePlant?: true }>();
  const taken = new Set<string>();
  for (const row of rows) {
    if (!row) continue;
    const key = `${row.x}-${row.y}`;
    if (taken.has(key)) continue;
    taken.add(key);
    const id = JSON.stringify([row.plantId, row.density, row.group, row.onePlant]);
    let group = groups.get(id);
    if (!group) {
      const p: Planting = { id: newPlantingId(), plantId: row.plantId, cells: [], status: "growing", updatedAt: now };
      if (season && /^\d{4}$/.test(season)) p.season = season;
      group = { p, density: row.density, onePlant: row.onePlant };
      groups.set(id, group);
    }
    group.p.cells.push(key);
  }
  return [...groups.values()].map(({ p, density, onePlant }) => {
    if (density === undefined) return p;
    // One plant across its squares: only in a square bed, on keys that form one rectangle (else an ordinary count).
    if (onePlant && squares && p.cells.length > 1 && p.cells.length <= FREE_PLANTING_KEYS && isRectangle(p.cells)) {
      return { ...p, onePlant: true, count: { plants: 1, cells: p.cells.length, plantId: p.plantId } };
    }
    const plants = Math.min(LIMITS.countPlants, Math.max(1, Math.round(density * p.cells.length)));
    return { ...p, count: { plants, cells: p.cells.length, plantId: p.plantId } };
  });
}

/** Cells of a bed a link may describe at most (the editor's limit is far below). */
const LINK_GRID_MAX = 4_000_000;

function overlaps(used: Uint8Array, width: number, r: { x: number; y: number; w: number; h: number }): boolean {
  for (let yy = r.y; yy < r.y + r.h; yy++) {
    const row = yy * width;
    for (let xx = r.x; xx < r.x + r.w; xx++) if (used[row + xx]) return true;
  }
  return false;
}

/**
 * Growing plantings of a link's free-bed rectangles (untrusted input): each one
 * checked against the bed and the planting key cap before any key is made, one
 * planting per rectangle, a rectangle that overlaps an earlier one left out; a
 * valid plant number becomes the planting's count.
 */
export function plantingsFromRects(raw: unknown, bed: Pick<Bed, "width" | "height">, season: string | undefined, now: string): Planting[] {
  if (!Array.isArray(raw)) return [];
  const { width, height } = bed;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > LINK_GRID_MAX) return [];
  // One byte per cell: overlaps are found before any key string exists, so a hostile link of
  // thousands of identical rectangles costs a scan of the grid each, never millions of strings.
  const used = new Uint8Array(width * height);
  const out: Planting[] = [];
  for (const item of raw.slice(0, LIMITS.linkBedCells)) {
    if (!Array.isArray(item)) continue;
    const [x, y, w, h, plantId, plants, direction] = item as unknown[];
    if (![x, y, w, h].every((v) => Number.isInteger(v))) continue;
    const r = { x: x as number, y: y as number, w: w as number, h: h as number };
    if (r.x < 0 || r.y < 0 || r.w < 1 || r.h < 1 || r.x + r.w > bed.width || r.y + r.h > bed.height || r.w * r.h > FREE_PLANTING_KEYS) continue;
    if (typeof plantId !== "string" || !plantId || plantId.length > 64) continue;
    if (overlaps(used, width, r)) continue;
    for (let yy = r.y; yy < r.y + r.h; yy++) used.fill(1, yy * width + r.x, yy * width + r.x + r.w);
    const keys = rectKeys(r);
    const p: Planting = { id: newPlantingId(), plantId, cells: keys, status: "growing", updatedAt: now };
    if (season && /^\d{4}$/.test(season)) p.season = season;
    if (typeof plants === "number" && Number.isInteger(plants) && plants >= 1) {
      p.count = { plants: Math.min(LIMITS.countPlants, plants), cells: keys.length, plantId };
    }
    if (isRowDirection(direction)) p.rowDirection = direction;
    out.push(p);
  }
  return out;
}

/**
 * Intercrops of a link's free-bed rectangles (design intercropping §10, §12; untrusted
 * input like `r`): at most LIMITS.intercropsPerBed, LIMITS.intercropsPerKey × the bed's
 * cells and LIMITS.linkBedCells rectangles are read; each must lie inside the bed and
 * hold at most FREE_PLANTING_KEYS keys before any key is made. Overlaps are allowed,
 * but a key takes at most LIMITS.intercropsPerKey intercrops and a crop once (a
 * rectangle that would break either is left out whole). One growing intercrop per
 * rectangle; a valid plant number becomes its count.
 */
export function intercropsFromRects(raw: unknown, bed: Pick<Bed, "width" | "height">, season: string | undefined, now: string): Planting[] {
  if (!Array.isArray(raw)) return [];
  const { width, height } = bed;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > LINK_GRID_MAX) return [];
  const per = LIMITS.intercropsPerKey;
  const max = Math.min(LIMITS.intercropsPerBed, per * width * height, LIMITS.linkBedCells);
  // Per cell: how many intercrops it holds (one byte) and, for cells holding any, which crops; found before any key string exists.
  const used = new Uint8Array(width * height);
  const crops = new Map<number, string[]>();
  const out: Planting[] = [];
  for (const item of raw.slice(0, max)) {
    if (!Array.isArray(item)) continue;
    const [x, y, w, h, plantId, plants, direction] = item as unknown[];
    if (![x, y, w, h].every((v) => Number.isInteger(v))) continue;
    const r = { x: x as number, y: y as number, w: w as number, h: h as number };
    if (r.x < 0 || r.y < 0 || r.w < 1 || r.h < 1 || r.x + r.w > width || r.y + r.h > height || r.w * r.h > FREE_PLANTING_KEYS) continue;
    if (typeof plantId !== "string" || !plantId || plantId.length > LIMITS.plantId) continue;
    let fits = true;
    for (let yy = r.y; fits && yy < r.y + r.h; yy++) {
      for (let xx = r.x; xx < r.x + r.w; xx++) {
        const cell = yy * width + xx;
        if (used[cell] >= per || (used[cell] > 0 && crops.get(cell)!.includes(plantId))) { fits = false; break; }
      }
    }
    if (!fits) continue;
    for (let yy = r.y; yy < r.y + r.h; yy++) {
      for (let xx = r.x; xx < r.x + r.w; xx++) {
        const cell = yy * width + xx;
        const list = crops.get(cell);
        if (list) list.push(plantId); else crops.set(cell, [plantId]);
        used[cell]++;
      }
    }
    const keys = rectKeys(r);
    const p: Planting = { id: newPlantingId(), plantId, cells: keys, status: "growing", updatedAt: now };
    if (season && /^\d{4}$/.test(season)) p.season = season;
    if (typeof plants === "number" && Number.isInteger(plants) && plants >= 1) {
      p.count = { plants: Math.min(LIMITS.countPlants, plants), cells: keys.length, plantId };
    }
    if (isRowDirection(direction)) p.rowDirection = direction;
    out.push(p);
  }
  return out;
}

/**
 * Intercrops of a link bed (design intercropping §10, §12): rows are untrusted, so at most
 * LIMITS.intercropsPerKey × the bed's cells and LIMITS.linkBedCells rows are read, each must
 * lie inside the bed, a crop and density appear once per key, and a key takes at most
 * LIMITS.intercropsPerKey crops; everything else is dropped before any planting is made.
 * Then one growing intercrop per crop and density, like plantingsFromRows.
 */
function intercropsFromRows(raw: unknown, bed: Pick<Bed, "width" | "height">, season: string | undefined, now: string): Planting[] {
  if (!Array.isArray(raw)) return [];
  const max = Math.min(LIMITS.intercropsPerKey * bed.width * bed.height, LIMITS.linkBedCells);
  const perKey = new Map<string, Set<string>>();
  const groups = new Map<string, { p: Planting; density?: number }>();
  for (const item of raw.slice(0, max)) {
    const row = linkRow(item, bed);
    if (!row) continue;
    const key = `${row.x}-${row.y}`;
    const id = `${row.plantId}|${row.density ?? ""}`;
    const onKey = perKey.get(key) ?? new Set<string>();
    if (onKey.has(id) || onKey.size >= LIMITS.intercropsPerKey) continue;
    onKey.add(id);
    perKey.set(key, onKey);
    let group = groups.get(id);
    if (!group) {
      const p: Planting = { id: newPlantingId(), plantId: row.plantId, cells: [], status: "growing", updatedAt: now };
      if (season && /^\d{4}$/.test(season)) p.season = season;
      group = { p, density: row.density };
      groups.set(id, group);
    }
    group.p.cells.push(key);
  }
  return [...groups.values()].map(({ p, density }) => {
    if (density === undefined) return p;
    const plants = Math.min(LIMITS.countPlants, Math.max(1, Math.round(density * p.cells.length)));
    return { ...p, count: { plants, cells: p.cells.length, plantId: p.plantId } };
  });
}

/**
 * Creates the template's garden. Beds above the link limit (isLinkBedTooLarge)
 * and beds whose size is not a number are left out; a side below one cell
 * becomes one, so no zero-size bed arises. A bed's own cell size (`cs`) and the
 * square layout (`l`) are passed to addBed, which sanitises them. Rows without
 * densities are placed with setCell as before; a bed whose rows carry densities
 * gets its plantings in one setBedPlantings write (one planting per crop and
 * density, so equal crops with different counts stay apart).
 */
export function importTemplateToStore(
  template: SharedGardenTemplate,
  addGarden: (name: string) => string,
  addBed: (gardenId: string, bed: { name: string; x: number; y: number; width: number; height: number; environmentType: string; cellSizeCm?: number; layout?: BedLayout; trellis?: Bed["trellis"] }) => void,
  setCell: (gardenId: string, bedId: string, cell: { cellX: number; cellY: number; plantId: string }) => void,
  getState: () => { gardens: Garden[] },
  setBedPlantings?: (gardenId: string, bedId: string, plantings: Planting[], intercrops?: Planting[]) => void,
) {
  const gardenId = addGarden(`${template.name} (imported)`);
  for (let i = 0; i < template.beds.length; i++) {
    const bed = template.beds[i];
    const width = linkBedSide(bed.w);
    const height = linkBedSide(bed.h);
    if (width === undefined || height === undefined || isLinkBedTooLarge(bed)) continue;
    const fields: Parameters<typeof addBed>[1] = {
      name: bed.name,
      x: 0,
      y: i,
      width,
      height,
      environmentType: bed.env as Garden["beds"][0]["environmentType"],
    };
    const cellSizeCm = sanitizeCellSize(bed.cs);
    if (cellSizeCm !== undefined) fields.cellSizeCm = cellSizeCm;
    // A free bed comes with rectangles (`r`); one with cell rows only (not written by any build) stays a classic bed.
    if (cellSizeCm !== undefined && (bed.l === "squares" || (bed.l === "free" && Array.isArray(bed.r)))) fields.layout = bed.l;
    if (fields.layout === "squares" && isTrellisEdge(bed.te)) fields.trellis = { edge: bed.te, updatedAt: new Date().toISOString() };
    addBed(gardenId, fields);
    const currentGarden = getState().gardens.find((g) => g.id === gardenId);
    const newBed = currentGarden?.beds[currentGarden.beds.length - 1];
    // Free beds: rectangles (addBed may have turned a bed above the free-bed cap into a classic one; the keys are the same),
    // with their intercrops (`ir`) in the same write.
    if (newBed && setBedPlantings && Array.isArray(bed.r)) {
      const now = new Date().toISOString();
      const plantings = plantingsFromRects(bed.r, newBed, currentGarden?.season, now);
      const intercrops = "ir" in bed ? intercropsFromRects(bed.ir, newBed, currentGarden?.season, now) : [];
      if (intercrops.length > 0) setBedPlantings(gardenId, newBed.id, plantings, intercrops);
      else setBedPlantings(gardenId, newBed.id, plantings);
      continue;
    }
    if (newBed && Array.isArray(bed.cells)) {
      // A shared link is untrusted input: only well-formed rows inside the bed.
      const rows = bed.cells.map((row) => linkRow(row, newBed));
      if (setBedPlantings && rows.some((r) => r?.density !== undefined)) {
        setBedPlantings(gardenId, newBed.id, plantingsFromRows(rows, currentGarden?.season, new Date().toISOString(), bedLayout(newBed) === "squares"));
      } else {
        // setCell writes them as plantings; equal crops join one block per bed.
        for (const row of rows) if (row) setCell(gardenId, newBed.id, { cellX: row.x, cellY: row.y, plantId: row.plantId });
      }
    }
    // Intercrops of classic and square beds (`ic`), written with the main layer as it now stands.
    if (newBed && setBedPlantings && newBed.layout !== "free" && "ic" in bed) {
      const intercrops = intercropsFromRows(bed.ic, newBed, currentGarden?.season, new Date().toISOString());
      const stored = getState().gardens.find((g) => g.id === gardenId)?.beds.find((b) => b.id === newBed.id);
      if (stored && intercrops.length > 0) setBedPlantings(gardenId, newBed.id, stored.plantings, intercrops);
    }
  }
  return gardenId;
}
