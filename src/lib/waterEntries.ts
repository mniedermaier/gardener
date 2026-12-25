import type { WaterEntry } from "@/types/water";

/** The creation counter in an entry's id (`water-<counter>`; the counter starts at Date.now() when the app loads), else unknown. */
const createdOf = (e: { id: string }): number => {
  const m = /(\d+)$/.exec(e.id);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};

/** Which of two entries of one run stays: the lower creation counter, then the smaller id, so every device keeps the same one. */
const keepsOver = (a: { id: string }, b: { id: string }): boolean => {
  const ca = createdOf(a);
  const cb = createdOf(b);
  return ca !== cb ? ca < cb : a.id < b.id;
};

/**
 * One water entry per irrigation run (docs/design/iot.md §8): two devices
 * that each logged the same run would otherwise count its water twice after
 * a sync or a merge import. The entry that stays is roughly the older one:
 * the counter in its id starts at the device's clock when the app loaded, so
 * across devices the order is approximate; ties (and ids without a counter)
 * go to the smaller id, so the choice never depends on the list order and
 * every device keeps the same entry. The order of the rest is kept; entries
 * without a run id are never touched.
 */
export function dedupeRunEntries<T extends Pick<WaterEntry, "id" | "irrigationRunId">>(entries: T[]): T[] {
  const keep = new Map<string, T>();
  for (const e of entries) {
    if (!e.irrigationRunId) continue;
    const kept = keep.get(e.irrigationRunId);
    if (!kept || keepsOver(e, kept)) keep.set(e.irrigationRunId, e);
  }
  if (keep.size === 0) return entries;
  return entries.filter((e) => !e.irrigationRunId || keep.get(e.irrigationRunId) === e);
}
