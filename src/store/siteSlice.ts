import type { StateCreator } from "zustand";
import type { Garden } from "@/types/garden";
import type { NewSiteObject, SiteImage, SiteLayer, SiteObject, SiteObjectPatch, SitePoint } from "@/types/site";
import {
  bedObjectId, buildSiteObject, clampCoord, cloneSite, DEFAULT_Z, exceedsLimits, initialSite, newSiteObjectId, normalizeDeg,
  sanitizeSiteImage, sanitizeSiteSettings, withTombstones,
} from "@/lib/site";

/**
 * The property map's actions (docs/design/property-map.md §3.4). The site
 * lives inside its garden (`Garden.site`), so there is no state of its own
 * and nothing new to persist.
 *
 * Rules every action follows:
 *  - it stamps what it changes (object, site or image) and garden.updatedAt
 *    with `now`, and rounds positions to 0.1 cm and angles to 0.1°;
 *  - undo actions (restoreSite, restoreSiteObjects) are new changes stamped
 *    `now`, never a restore of old stamps, so they win later merges;
 *  - nothing changed → the state stays the same object;
 *  - growing writes are refused (state unchanged, null/false returned) when
 *    exceedsLimits says the result grows a measure past its cap; moves,
 *    deletes, settings and undo always write;
 *  - a site from a newer build (`version` > 1) is read-only.
 */
export interface SiteSlice {
  /** initialSite(); no-op if a site exists; keeps siteRemovedAt. False when refused (all maps at their size limit). */
  initSite: (gardenId: string) => boolean;
  /** Removes `site` and sets `siteRemovedAt = now` (site tombstone, §15.2). Returns the site for undo. */
  deleteSite: (gardenId: string) => SiteLayer | undefined;
  /** Undo of deleteSite: the site back with every stamp re-set to now (it beats the tombstone everywhere), without its object tombstones. */
  restoreSite: (gardenId: string, site: SiteLayer) => void;
  /** Returns the new id, or null (no write) when exceedsLimits() refuses it or the object is invalid. */
  addSiteObject: (gardenId: string, obj: NewSiteObject) => string | null;
  /** `undefined` in the patch clears an optional field. False when refused (a longer text or more points over a cap) or unknown. */
  updateSiteObject: (gardenId: string, id: string, patch: SiteObjectPatch) => boolean;
  /** One write for a whole gesture (drag end, keyboard drop, multi-move). */
  moveSiteObjects: (gardenId: string, moves: Array<{ id: string; x: number; y: number; rotationDeg?: number }>) => void;
  /** Deletes objects, writing tombstones. Returns the removed objects (for undo). */
  removeSiteObjects: (gardenId: string, ids: string[]) => SiteObject[];
  /**
   * Undo: puts objects back by id (replacing) with updatedAt = now, deletes
   * their tombstones, and removes `dropIds` (objects the undone action created)
   * WITH tombstones, so neither side of a later merge reverts the undo (§15.2).
   */
  restoreSiteObjects: (gardenId: string, objects: SiteObject[], dropIds?: string[]) => void;
  /** Places a bed (id so-bed-<bedId>) or moves its placement. False when refused or the bed does not exist. */
  placeBed: (gardenId: string, bedId: string, at: SitePoint) => boolean;
  updateSiteSettings: (gardenId: string, patch: Partial<Pick<SiteLayer, "northDeg" | "snapStepCm" | "snap" | "boundsCm">>) => void;
  /** Sets, replaces or clears (null) the image; false when the record is invalid. */
  setSiteImage: (gardenId: string, image: SiteImage | null) => boolean;
  /** UI pre-check for duplicateGarden: false when the cloned site would cross a cap (in practice: all maps over 1 MB). True without a copyable map. */
  canCloneSite: (gardenId: string) => boolean;
  /** Edits the image's placement, calibration, opacity, flags; false when there is no image or the result is invalid. */
  updateSiteImage: (gardenId: string, patch: Partial<Omit<SiteImage, "ref" | "sourceHash">>) => boolean;
}

type SliceState = SiteSlice & { gardens: Garden[]; gridCellSizeCm?: number; unitSystem?: string };

/** Fields whose change can add content (text, points, optional fields); a patch of only poses, sizes and flags is never refused. */
const CONTENT_KEYS = new Set(["name", "notes", "text", "points", "plantId", "heightAboveGroundCm", "waterKind", "capacityL", "fontSizeCm", "closed"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const bedIds = (g: Garden) => new Set(g.beds.map((b) => b.id));

/** The site with every stamp set to `now` (undo is a forward change, §7.6). */
function restamp(site: SiteLayer, now: string): SiteLayer {
  const next: SiteLayer = { ...site, objects: site.objects.map((o) => ({ ...o, updatedAt: now })), updatedAt: now };
  if (next.image !== undefined || next.imageUpdatedAt !== undefined) next.imageUpdatedAt = now;
  delete next.removed;
  return next;
}

export const createSiteSlice: StateCreator<SliceState, [], [], SiteSlice> = (set, get) => {
  /**
   * Applies `fn` to one garden's editable (v1) site. `fn` returns the next
   * site, the same site (no change) or false (refused). Returns true unless
   * refused or there is no editable site.
   */
  const editSite = (gardenId: string, fn: (site: SiteLayer, garden: Garden, now: string, nowMs: number, gardens: Garden[]) => SiteLayer | false): boolean => {
    let ok = false;
    set((state) => {
      const garden = state.gardens.find((g) => g.id === gardenId);
      const site = garden?.site;
      if (!garden || !site || site.version !== 1) return state;
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const next = fn(site, garden, now, nowMs, state.gardens);
      if (next === false) return state;
      ok = true;
      if (next === site) return state;
      return { gardens: state.gardens.map((g) => (g === garden ? { ...g, site: next, updatedAt: now } : g)) };
    });
    return ok;
  };

  return {
    initSite: (gardenId) => {
      let ok = false;
      set((state) => {
        const garden = state.gardens.find((g) => g.id === gardenId);
        if (!garden) return state;
        if (garden.site) { ok = true; return state; }
        const now = new Date().toISOString();
        const site = initialSite(garden, state.gridCellSizeCm ?? 30, now, { snapStepCm: state.unitSystem === "imperial" ? 30.48 : 50 });
        if (exceedsLimits(undefined, site, state.gardens)) return state;
        ok = true;
        return { gardens: state.gardens.map((g) => (g === garden ? { ...g, site, updatedAt: now } : g)) };
      });
      return ok;
    },

    deleteSite: (gardenId) => {
      const garden = get().gardens.find((g) => g.id === gardenId);
      const site = garden?.site;
      if (!garden || !site) return undefined;
      const now = new Date().toISOString();
      set((state) => ({
        gardens: state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          const { site: _s, ...rest } = g;
          void _s;
          return { ...rest, siteRemovedAt: now, updatedAt: now };
        }),
      }));
      return site;
    },

    restoreSite: (gardenId, site) =>
      set((state) => {
        const garden = state.gardens.find((g) => g.id === gardenId);
        if (!garden) return state;
        const now = new Date().toISOString();
        // A newer build's layout goes back verbatim except for its top-level updatedAt (the one sanctioned
        // change to v2 data): re-stamped to now, so the undo beats the delete's siteRemovedAt in every merge.
        const restored = site.version === 1 ? restamp(site, now) : { ...site, updatedAt: now };
        return { gardens: state.gardens.map((g) => (g === garden ? { ...g, site: restored, updatedAt: now } : g)) };
      }),

    addSiteObject: (gardenId, obj) => {
      let id: string | null = null;
      editSite(gardenId, (site, garden, now, nowMs, gardens) => {
        if ((obj as { kind?: string }).kind === "bed") return false;
        const built = buildSiteObject(
          { ...obj, id: newSiteObjectId(), z: obj.z ?? DEFAULT_Z[obj.kind], rotationDeg: obj.rotationDeg ?? 0, updatedAt: now },
          bedIds(garden), nowMs,
        );
        if (!built) return false;
        const after: SiteLayer = { ...site, objects: [...site.objects, built] };
        if (exceedsLimits(site, after, gardens)) return false;
        id = built.id;
        return after;
      });
      return id;
    },

    updateSiteObject: (gardenId, id, patch) =>
      editSite(gardenId, (site, garden, now, nowMs, gardens) => {
        const index = site.objects.findIndex((o) => o.id === id);
        if (index < 0) return false;
        const old = site.objects[index];
        const merged: Record<string, unknown> = { ...old };
        for (const [k, v] of Object.entries(patch)) {
          if (k === "id" || k === "kind" || k === "bedId" || k === "updatedAt") continue;
          if (v === undefined) delete merged[k];
          else merged[k] = v;
        }
        const built = buildSiteObject(merged, bedIds(garden), nowMs);
        // An invalid result (e.g. a line with fewer than 2 points) changes nothing.
        if (!built || built.id !== old.id) return site;
        if (same(built, old)) return site;
        const objects = [...site.objects];
        objects[index] = { ...built, updatedAt: now };
        const after: SiteLayer = { ...site, objects };
        // Moving a vertex (the same number of points) is a move, not new content: it always passes (§3.4).
        const oldPoints = (old as { points?: unknown[] }).points?.length ?? 0;
        const grows = Object.keys(patch).some((k) => CONTENT_KEYS.has(k) && !(k === "points" && (patch.points?.length ?? 0) <= oldPoints));
        if (grows && exceedsLimits(site, after, gardens)) return false;
        return after;
      }),

    moveSiteObjects: (gardenId, moves) => {
      editSite(gardenId, (site, _g, now) => {
        const byId = new Map(moves.map((m) => [m.id, m]));
        let changed = false;
        const objects = site.objects.map((o) => {
          const m = byId.get(o.id);
          if (!m) return o;
          const x = clampCoord(m.x);
          const y = clampCoord(m.y);
          const rotationDeg = m.rotationDeg === undefined ? o.rotationDeg : normalizeDeg(m.rotationDeg);
          if (x === o.x && y === o.y && rotationDeg === o.rotationDeg) return o;
          changed = true;
          return { ...o, x, y, rotationDeg, updatedAt: now };
        });
        return changed ? { ...site, objects } : site;
      });
    },

    removeSiteObjects: (gardenId, ids) => {
      let removed: SiteObject[] = [];
      editSite(gardenId, (site, _g, now) => {
        const drop = new Set(ids);
        removed = site.objects.filter((o) => drop.has(o.id));
        if (removed.length === 0) return site;
        const next: SiteLayer = { ...site, objects: site.objects.filter((o) => !drop.has(o.id)) };
        const tombs = withTombstones(site.removed, removed.map((o) => o.id), now);
        if (tombs) next.removed = tombs;
        return next;
      });
      return removed;
    },

    restoreSiteObjects: (gardenId, objects, dropIds = []) => {
      editSite(gardenId, (site, garden, now, nowMs) => {
        const live = bedIds(garden);
        const drop = new Set(dropIds.filter((id) => !objects.some((o) => o.id === id)));
        const dropped = site.objects.filter((o) => drop.has(o.id)).map((o) => o.id);
        let list = site.objects.filter((o) => !drop.has(o.id));
        const lifted = new Set<string>();
        for (const o of objects) {
          const built = buildSiteObject({ ...o, updatedAt: now }, live, nowMs);
          if (!built) continue;
          lifted.add(built.id);
          const at = list.findIndex((x) => x.id === built.id);
          list = at >= 0 ? list.map((x, i) => (i === at ? built : x)) : [...list, built];
        }
        if (dropped.length === 0 && lifted.size === 0) return site;
        const next: SiteLayer = { ...site, objects: list };
        const remaining = Object.fromEntries(Object.entries(site.removed ?? {}).filter(([id]) => !lifted.has(id)));
        const tombs = withTombstones(remaining, dropped, now);
        if (tombs) next.removed = tombs;
        else delete next.removed;
        return next;
      });
    },

    placeBed: (gardenId, bedId, at) =>
      editSite(gardenId, (site, garden, now, _ms, gardens) => {
        if (!garden.beds.some((b) => b.id === bedId)) return false;
        const id = bedObjectId(bedId);
        const x = clampCoord(at[0]);
        const y = clampCoord(at[1]);
        const index = site.objects.findIndex((o) => o.id === id);
        if (index >= 0) {
          const o = site.objects[index];
          if (o.x === x && o.y === y) return site;
          const objects = [...site.objects];
          objects[index] = { ...o, x, y, updatedAt: now };
          return { ...site, objects };
        }
        const placed: SiteObject = { id, kind: "bed", bedId, x, y, rotationDeg: 0, z: DEFAULT_Z.bed, updatedAt: now };
        const after: SiteLayer = { ...site, objects: [...site.objects, placed] };
        return exceedsLimits(site, after, gardens) ? false : after;
      }),

    updateSiteSettings: (gardenId, patch) => {
      editSite(gardenId, (site, _g, now) => {
        const raw: Record<string, unknown> = { ...site };
        for (const k of ["northDeg", "snapStepCm", "snap", "boundsCm"] as const) if (k in patch) raw[k] = patch[k];
        const settings = sanitizeSiteSettings(raw);
        const current = sanitizeSiteSettings({ ...site });
        if (same(settings, current)) return site;
        const next: SiteLayer = { ...site, ...settings, updatedAt: now };
        if (!settings.boundsCm) delete next.boundsCm;
        return next;
      });
    },

    setSiteImage: (gardenId, image) =>
      editSite(gardenId, (site, _g, now) => {
        const next = image === null ? null : sanitizeSiteImage(image);
        if (image !== null && !next) return false;
        if (same(next, site.image ?? null)) return site;
        return { ...site, image: next, imageUpdatedAt: now };
      }),

    updateSiteImage: (gardenId, patch) =>
      editSite(gardenId, (site, _g, now) => {
        if (!site.image) return false;
        const merged: Record<string, unknown> = { ...site.image };
        for (const [k, v] of Object.entries(patch)) {
          if (k === "ref" || k === "sourceHash") continue;
          if (v === undefined) delete merged[k];
          else merged[k] = v;
        }
        const next = sanitizeSiteImage(merged);
        if (!next) return false;
        if (same(next, site.image)) return site;
        return { ...site, image: next, imageUpdatedAt: now };
      }),

    canCloneSite: (gardenId) => {
      const { gardens } = get();
      const garden = gardens.find((g) => g.id === gardenId);
      if (!garden?.site) return true;
      // A newer build's map is never copied (duplicateGarden skips it), so it cannot cross a limit either.
      if (garden.site.version !== 1) return true;
      // Bed ids keep their length in the copy (genId), so mapping them to themselves measures the same bytes.
      const clone = cloneSite(garden.site, new Map(garden.beds.map((b) => [b.id, b.id])), new Date().toISOString());
      return exceedsLimits(undefined, clone, gardens) === null;
    },
  };
};
