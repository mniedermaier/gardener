/**
 * The planner's viewed month (`?at=YYYY-MM`, absent = Now) and the seasons
 * the time bar offers. Pure helpers; today always comes in from useToday().
 */
import { addMonths, endOfMonth, format, startOfDay, startOfMonth } from "date-fns";
import type { Garden } from "@/types/garden";
import { plantingSeason, seasonOf, seasonStart, type OccupancyCtx } from "@/lib/occupancy";
import { seasonFrost } from "@/lib/season";

const AT_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The first day of the month in `?at=`, or null (Now) for a missing or malformed value. */
export function parseAt(value: string | null | undefined): Date | null {
  const m = value ? AT_RE.exec(value) : null;
  if (!m) return null;
  const year = Number(m[1]);
  if (year < 1900 || year > 2200) return null;
  return new Date(year, Number(m[2]) - 1, 1);
}

export function formatAt(month: Date): string {
  return format(month, "yyyy-MM");
}

/** First and last day of a month (whole days, both included). */
export function monthRange(month: Date): [Date, Date] {
  return [startOfMonth(month), startOfDay(endOfMonth(month))];
}

export function stepMonth(month: Date, delta: number): Date {
  return startOfMonth(addMonths(month, delta));
}

/** Whether the whole month lies before today: history, read only. */
export function isPastMonth(month: Date, today: Date): boolean {
  return monthRange(month)[1] < startOfDay(today);
}

/**
 * The month a season opens at: today's month for the running season,
 * otherwise the month of that season's last frost (when spring planting
 * starts; 1st of the season when the frost falls outside it).
 */
export function seasonOpeningMonth(season: number, ctx: Pick<OccupancyCtx, "today" | "lastFrostDate" | "locationLat">): Date {
  if (seasonOf(ctx.today, ctx.locationLat) === season) return startOfMonth(ctx.today);
  const start = seasonStart(season, ctx.locationLat);
  let frost = seasonFrost(ctx.lastFrostDate, start);
  if (seasonOf(frost, ctx.locationLat) !== season) frost = seasonFrost(ctx.lastFrostDate, addMonths(start, 12));
  return startOfMonth(seasonOf(frost, ctx.locationLat) === season ? frost : start);
}

/** Seasons the year select offers: every season with history or plans in the garden, plus this and next season. */
export function gardenSeasons(garden: Garden | undefined, ctx: OccupancyCtx): number[] {
  const current = seasonOf(ctx.today, ctx.locationLat);
  const set = new Set<number>([current, current + 1]);
  for (const bed of garden?.beds ?? []) {
    for (const p of bed.plantings ?? []) {
      const s = plantingSeason(p, ctx);
      if (s !== null) set.add(s);
    }
  }
  return [...set].sort((a, b) => b - a);
}
