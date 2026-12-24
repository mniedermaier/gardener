/**
 * Crop rotation across seasons per bed (docs/design/seasonal-planning.md §3.2,
 * PR 5): what each bed held last season, holds this season and has planned
 * for the next, by plant family and feeder group, with the rotation advice of
 * lib/occupancy.ts (no rule of its own). Pure: today and the hemisphere come
 * in through the occupancy context.
 */
import type { Bed, Garden, Planting } from "@/types/garden";
import { familyOf, rotationGroups, type PlantFamily } from "@/data/plantFamilies";
import { isPerennial } from "@/lib/season";
import {
  bedIssues,
  bedRotates,
  groupIndex,
  isSkippedPlan,
  plantingSeason,
  ROTATION_ISSUE_TYPES,
  seasonOf,
  type OccupancyCtx,
  type PlantingIssue,
} from "@/lib/occupancy";

export interface SeasonFamilies {
  season: number;
  /** Families by cells, largest first (ties by family id). */
  families: Array<{ family: PlantFamily; cells: number }>;
  /** Feeder group of the dominant family (index into rotationGroups), -1 when none applies. */
  group: number;
}

export interface RotationConflict {
  issue: PlantingIssue;
  plantId: string;
  season: number;
  /** The other crop of a pairwise rule and its season (absent for rotationOrder). */
  otherPlantId?: string;
  otherSeason?: number;
  /** The checked crop is already cleared: the conflict happened, it is a note for the next season. */
  done: boolean;
}

/**
 * - "conflict": a rotation warning (same family as last season, family break);
 * - "advice": only hints (heavy after heavy feeders, same family twice this season);
 * - "onTrack": nothing to object to;
 * - "exempt": pots and windowsills do not rotate (bedRotates).
 */
export type RotationStatus = "conflict" | "advice" | "onTrack" | "exempt";

export interface BedRotation {
  bed: Bed;
  last: SeasonFamilies;
  current: SeasonFamilies;
  next: SeasonFamilies;
  /** Pots and windowsills: no rotation (bedRotates is false). */
  fixed: "container" | null;
  /** Perennials stand in the bed: they do not rotate, the other crops still do. */
  hasPerennials: boolean;
  status: RotationStatus;
  /** Warnings first, then hints; one line per crop pair and seasons. */
  conflicts: RotationConflict[];
  /** Feeder group recommended next season: the one after this season's (or last season's) group; -1 = no advice. */
  recommended: number;
}

function familiesOf(rows: Planting[], ctx: OccupancyCtx, season: number): SeasonFamilies {
  const counts = new Map<PlantFamily, number>();
  for (const p of rows) {
    const f = familyOf(p.plantId, ctx.plantMap.get(p.plantId));
    counts.set(f, (counts.get(f) ?? 0) + p.cells.length);
  }
  const families = [...counts]
    .map(([family, cells]) => ({ family, cells }))
    .sort((a, b) => b.cells - a.cells || a.family.localeCompare(b.family));
  return { season, families, group: families.length > 0 ? groupIndex(families[0].family) : -1 };
}

/**
 * The rotation view of one bed around today's season (seasonOf, so south of
 * the equator a season runs July to June). The status comes from the
 * rotation* issues of this and next season's crops (cleared ones of this
 * season included), computed by bedIssues.
 */
export function bedRotation(bed: Bed, ctx: OccupancyCtx): BedRotation {
  const current = seasonOf(ctx.today, ctx.locationLat);
  const bySeason = new Map<number, Planting[]>();
  const seasonById = new Map<string, number>();
  const byId = new Map<string, Planting>();
  for (const p of bed.plantings) {
    byId.set(p.id, p);
    if (isSkippedPlan(p)) continue;
    const s = plantingSeason(p, ctx);
    if (s === null) continue;
    seasonById.set(p.id, s);
    const list = bySeason.get(s);
    if (list) list.push(p); else bySeason.set(s, [p]);
  }
  const fam = (s: number) => familiesOf(bySeason.get(s) ?? [], ctx, s);
  const last = fam(current - 1);
  const now = fam(current);
  const next = fam(current + 1);

  // Pots and windowsills do not rotate: the soil is renewed. Perennials are
  // exempt per planting (occupancy.ts), so a bed with asparagus still checks its annuals.
  const fixed: BedRotation["fixed"] = bedRotates(bed) ? null : "container";
  const hasPerennials = bed.plantings.some((p) => {
    if (p.status === "cleared") return false;
    const plant = ctx.plantMap.get(p.plantId);
    return !!plant && isPerennial(plant);
  });

  const conflicts: RotationConflict[] = [];
  if (!fixed) {
    const ahead = (p: Planting) => {
      const s = seasonById.get(p.id);
      return s === current || s === current + 1;
    };
    const seen = new Map<string, RotationConflict>();
    for (const [id, issues] of bedIssues(bed, ctx, ahead)) {
      const p = byId.get(id)!;
      const season = seasonById.get(id)!;
      for (const issue of issues) {
        if (!ROTATION_ISSUE_TYPES.has(issue.type)) continue;
        const other = issue.otherId ? byId.get(issue.otherId) : undefined;
        const otherSeason = other ? seasonById.get(other.id) : undefined;
        const key = [issue.type, p.plantId, season, other?.plantId ?? "", otherSeason ?? ""].join("|");
        const existing = seen.get(key);
        if (existing) {
          // One line per crop pair: it only "already happened" when every planting behind it is cleared.
          existing.done = existing.done && p.status === "cleared";
          continue;
        }
        const conflict: RotationConflict = { issue, plantId: p.plantId, season, otherPlantId: other?.plantId, otherSeason, done: p.status === "cleared" };
        seen.set(key, conflict);
        conflicts.push(conflict);
      }
    }
    const rank = (c: RotationConflict) => (c.issue.severity === "warning" ? 0 : 1);
    conflicts.sort((a, b) => rank(a) - rank(b) || a.season - b.season || a.plantId.localeCompare(b.plantId));
  }

  const status: RotationStatus = fixed
    ? "exempt"
    : conflicts.some((c) => c.issue.severity === "warning") ? "conflict" : conflicts.length > 0 ? "advice" : "onTrack";
  const base = now.group >= 0 ? now.group : now.families.length === 0 ? last.group : -1;
  return { bed, last, current: now, next, fixed, hasPerennials, status, conflicts, recommended: base >= 0 ? (base + 1) % rotationGroups.length : -1 };
}

/** Beds with a crop last, this or next season, in the garden's order. */
export function gardenRotation(garden: Garden, ctx: OccupancyCtx): BedRotation[] {
  return garden.beds
    .map((bed) => bedRotation(bed, ctx))
    .filter((r) => r.last.families.length + r.current.families.length + r.next.families.length > 0);
}
