import type Database from "better-sqlite3";
import type { AssignmentDto } from "./types.js";

/**
 * Sensor assignments (docs/design/iot.md §6): one current row per sensor in
 * `sensor_assignments`, targets checked against the latest synced snapshot.
 * A target the server does not know yet (a bed created a moment ago on the
 * device, pushed with the next debounced sync) is stored as an orphan
 * (`orphaned_at`); every POST /api/sync clears or sets the marks and deletes
 * orphans older than ORPHAN_DAYS. Times are unix seconds.
 */

/** Orphans older than this are deleted by the next sync (§6.2). */
export const ORPHAN_DAYS = 30;

/** Garden, bed and site object ids are checked by form only (§6.2). */
export const TARGET_ID_RE = /^[\w-]{1,64}$/;

export interface AssignmentTarget {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
}

export interface AssignmentRow {
  sid: number;
  garden_id: string;
  bed_id: string | null;
  site_object_id: string | null;
  assigned_at: number;
  dry_below_pct: number | null;
  orphaned_at: number | null;
}

const iso = (s: number) => new Date(s * 1000).toISOString();

export function assignmentDto(r: AssignmentRow): AssignmentDto {
  const dto: AssignmentDto = { gardenId: r.garden_id, assignedAt: iso(r.assigned_at) };
  if (r.bed_id !== null) dto.bedId = r.bed_id;
  if (r.site_object_id !== null) dto.siteObjectId = r.site_object_id;
  if (r.dry_below_pct !== null) dto.dryBelowPct = r.dry_below_pct;
  if (r.orphaned_at !== null) dto.orphaned = true;
  return dto;
}

const keyOf = (garden: string, bed: string | null | undefined, siteObject: string | null | undefined) =>
  bed ? `b\u0000${garden}\u0000${bed}` : siteObject ? `s\u0000${garden}\u0000${siteObject}` : `g\u0000${garden}`;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Every target one garden of a snapshot offers: the garden, its beds, its site objects. */
function addGardenTargets(keys: Set<string>, garden: unknown) {
  if (!garden || typeof garden !== "object") return;
  const g = garden as { id?: unknown; beds?: unknown; site?: { objects?: unknown } };
  const gid = str(g.id);
  if (!gid) return;
  keys.add(keyOf(gid, null, null));
  if (Array.isArray(g.beds)) for (const b of g.beds) {
    const bid = str((b as { id?: unknown } | null)?.id);
    if (bid) keys.add(keyOf(gid, bid, null));
  }
  const objects = g.site && typeof g.site === "object" ? g.site.objects : undefined;
  if (Array.isArray(objects)) for (const o of objects) {
    const oid = str((o as { id?: unknown } | null)?.id);
    if (oid) keys.add(keyOf(gid, null, oid));
  }
}

/** The targets of a snapshot's gardens (as POST /api/sync receives them). */
export function snapshotTargets(gardens: readonly unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const g of gardens) addGardenTargets(keys, g);
  return keys;
}

/**
 * Whether the latest synced snapshot has the target. Reads the one garden
 * from the `gardens` table (sync keeps it in step with the snapshot), so a
 * large snapshot is not parsed for every assignment.
 */
export function targetKnown(db: Database.Database, t: AssignmentTarget): boolean {
  const row = db.prepare("SELECT data FROM gardens WHERE id = ?").get(t.gardenId) as { data: string } | undefined;
  if (!row) return false;
  let garden: unknown;
  try {
    garden = JSON.parse(row.data);
  } catch {
    return false;
  }
  const keys = new Set<string>();
  addGardenTargets(keys, garden);
  return keys.has(keyOf(t.gardenId, t.bedId, t.siteObjectId));
}

export function getAssignment(db: Database.Database, sid: number): AssignmentRow | undefined {
  return db.prepare("SELECT * FROM sensor_assignments WHERE sid = ?").get(sid) as AssignmentRow | undefined;
}

export function allAssignments(db: Database.Database): Map<number, AssignmentRow> {
  return new Map((db.prepare("SELECT * FROM sensor_assignments").all() as AssignmentRow[]).map((r) => [r.sid, r]));
}

/**
 * Replaces the sensor's assignment; an unknown target is stored as an orphan.
 * A new place restarts `assigned_at` (§6.2). The **same** place keeps it and
 * only takes the new dry threshold (the threshold field, PR 3): the bed's
 * trend would otherwise start over for a changed number.
 */
export function putAssignment(db: Database.Database, sid: number, t: AssignmentTarget, dryBelowPct: number | null, now: number): AssignmentRow {
  const prev = getAssignment(db, sid);
  if (prev && prev.garden_id === t.gardenId && prev.bed_id === (t.bedId ?? null) && prev.site_object_id === (t.siteObjectId ?? null)) {
    db.prepare("UPDATE sensor_assignments SET dry_below_pct = ? WHERE sid = ?").run(dryBelowPct, sid);
    return getAssignment(db, sid)!;
  }
  const orphanedAt = targetKnown(db, t) ? null : now;
  db.prepare(
    `INSERT OR REPLACE INTO sensor_assignments (sid, garden_id, bed_id, site_object_id, assigned_at, dry_below_pct, orphaned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sid, t.gardenId, t.bedId ?? null, t.siteObjectId ?? null, now, dryBelowPct, orphanedAt);
  return getAssignment(db, sid)!;
}

export function deleteAssignment(db: Database.Database, sid: number): boolean {
  return db.prepare("DELETE FROM sensor_assignments WHERE sid = ?").run(sid).changes > 0;
}

/**
 * After a sync (in its transaction): assignments whose target the snapshot
 * lacks become orphans (the first time only), present ones are cleared, and
 * orphans older than ORPHAN_DAYS are deleted. Returns what changed.
 */
export function refreshOrphans(db: Database.Database, gardens: readonly unknown[], now: number): { orphaned: number; cleared: number; deleted: number } {
  const keys = snapshotTargets(gardens);
  const rows = db.prepare("SELECT * FROM sensor_assignments").all() as AssignmentRow[];
  const mark = db.prepare("UPDATE sensor_assignments SET orphaned_at = ? WHERE sid = ?");
  let orphaned = 0;
  let cleared = 0;
  for (const r of rows) {
    const present = keys.has(keyOf(r.garden_id, r.bed_id, r.site_object_id));
    if (present && r.orphaned_at !== null) {
      mark.run(null, r.sid);
      cleared++;
    } else if (!present && r.orphaned_at === null) {
      mark.run(now, r.sid);
      orphaned++;
    }
  }
  const { changes: deleted } = db
    .prepare("DELETE FROM sensor_assignments WHERE orphaned_at IS NOT NULL AND orphaned_at < ?")
    .run(now - ORPHAN_DAYS * 86_400);
  return { orphaned, cleared, deleted };
}
