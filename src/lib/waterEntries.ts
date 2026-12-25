import type { WaterEntry } from "@/types/water";

/** When an entry was created: the number in its id (`water-<ms counter>`), else unknown. */
const createdOf = (e: { id: string }): number => {
  const m = /(\d+)$/.exec(e.id);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};

/**
 * One water entry per irrigation run (docs/design/iot.md §8): two devices
 * that each logged the same run would otherwise count its water twice after
 * a sync or a merge import. The older entry stays (by the creation counter in
 * its id; in list order when that is unknown or equal), the order of the rest
 * is kept. Entries without a run id are never touched.
 */
export function dedupeRunEntries<T extends Pick<WaterEntry, "id" | "irrigationRunId">>(entries: T[]): T[] {
  const keep = new Map<string, T>();
  for (const e of entries) {
    if (!e.irrigationRunId) continue;
    const kept = keep.get(e.irrigationRunId);
    if (!kept || createdOf(e) < createdOf(kept)) keep.set(e.irrigationRunId, e);
  }
  if (keep.size === 0) return entries;
  return entries.filter((e) => !e.irrigationRunId || keep.get(e.irrigationRunId) === e);
}
