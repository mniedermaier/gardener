import type { Garden } from "@/types/garden";
import { LIMITS } from "./plantings";

interface SharedGardenTemplate {
  v: 1;
  name: string;
  beds: Array<{
    name: string;
    w: number;
    h: number;
    env: string;
    cells: Array<[number, number, string]>; // [x, y, plantId]
  }>;
}

function gardenToTemplate(garden: Garden): SharedGardenTemplate {
  return {
    v: 1,
    name: garden.name,
    beds: garden.beds.map((b) => ({
      name: b.name,
      w: b.width,
      h: b.height,
      env: b.environmentType ?? "outdoor_bed",
      cells: b.cells.map((c) => [c.cellX, c.cellY, c.plantId]),
    })),
  };
}

export function encodeGardenToUrl(garden: Garden): string {
  const template = gardenToTemplate(garden);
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
    return template;
  } catch {
    return null;
  }
}

export function generateShareUrl(garden: Garden): string {
  const encoded = encodeGardenToUrl(garden);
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

/**
 * Creates the template's garden. Beds above the link limit (isLinkBedTooLarge)
 * and beds whose size is not a number are left out; a side below one cell
 * becomes one, so no zero-size bed arises.
 */
export function importTemplateToStore(
  template: SharedGardenTemplate,
  addGarden: (name: string) => string,
  addBed: (gardenId: string, bed: { name: string; x: number; y: number; width: number; height: number; environmentType: string }) => void,
  setCell: (gardenId: string, bedId: string, cell: { cellX: number; cellY: number; plantId: string }) => void,
  getState: () => { gardens: Garden[] },
) {
  const gardenId = addGarden(`${template.name} (imported)`);
  for (let i = 0; i < template.beds.length; i++) {
    const bed = template.beds[i];
    const width = linkBedSide(bed.w);
    const height = linkBedSide(bed.h);
    if (width === undefined || height === undefined || isLinkBedTooLarge(bed)) continue;
    addBed(gardenId, {
      name: bed.name,
      x: 0,
      y: i,
      width,
      height,
      environmentType: bed.env as Garden["beds"][0]["environmentType"],
    });
    const currentGarden = getState().gardens.find((g) => g.id === gardenId);
    const newBed = currentGarden?.beds[currentGarden.beds.length - 1];
    if (newBed && Array.isArray(bed.cells)) {
      // A shared link is untrusted input: only well-formed rows inside the bed.
      // setCell writes them as plantings; equal crops join one block per bed.
      for (const row of bed.cells) {
        if (!Array.isArray(row)) continue;
        const [x, y, plantId] = row;
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= newBed.width || y >= newBed.height) continue;
        if (typeof plantId !== "string" || !plantId || plantId.length > 64) continue;
        setCell(gardenId, newBed.id, { cellX: x, cellY: y, plantId });
      }
    }
  }
  return gardenId;
}
