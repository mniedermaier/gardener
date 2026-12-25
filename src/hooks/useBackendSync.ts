import { useEffect, useRef, useState, useCallback } from "react";
import { useStore } from "@/store";
import { isCurrency, isUnitSystem } from "@/lib/units";
import { isPlanTaskMode } from "@/store/settingsSlice";
import { mergeGardenStates, normalizeGardens } from "@/lib/plantings";
import { plantMapOf } from "@/lib/plantCatalog";
import type { Plant } from "@/types/plant";
import { dedupeRunEntries } from "@/lib/waterEntries";
import { scheduleMediaAfterPull, scheduleMediaAfterPush } from "@/lib/mediaSync";
import { backendFetch, HEALTH_PATH, isBackendAuthBlocked, useBackendAuthState, type BackendAuthState } from "@/lib/backendFetch";
import { subscribeSyncToken, tokenFor, useSyncToken } from "@/lib/syncToken";
import type { Garden, SeasonArchive } from "@/types/garden";

/**
 * Sync semantics
 *
 * The backend keeps one snapshot of the whole state, so this is a single-user
 * sync with last-write-wins at snapshot level:
 *
 *  - On connect the device pulls first. If it has no unsynced local changes it
 *    adopts the server snapshot wholesale, which is what makes deletions and
 *    edits from another device arrive at all.
 *  - If both sides changed since the last agreement, nothing is thrown away:
 *    the collections are merged by id (local wins on conflict) and the caller
 *    is told the merge was partial. Gardens on both sides merge per planting
 *    (lib/plantings.ts mergeGarden: beds unioned, local bed fields, the newer
 *    planting wins). Season archives have no id and merge by gardenId + season.
 *  - Remote gardens and archives are normalised (lib/plantings.ts) in both
 *    modes: a snapshot from an older client carries cells without plantings.
 *  - After a successful pull or push both sides agree on `savedAt`, which is
 *    stored as `lastSyncedAt`.
 *
 * Deletions propagate because the server treats each pushed snapshot as
 * authoritative and drops rows the snapshot no longer contains.
 *
 * Every request goes through lib/backendFetch.ts, which adds the sync token
 * entered for this backend URL (Settings → Sync, lib/syncToken.ts). A 401
 * pauses pulls and pushes (and the media sync) for that URL and token; `auth`
 * says why. A new token is a new connection: health is checked and the pull
 * runs again at once.
 *
 * A connection counts as pulled only once its pull has succeeded; until then
 * nothing is pushed. An edit made while the pull is under way is pushed after
 * it (merged into what arrived), never before it: the server drops rows a
 * push does not contain, so a push ahead of the pull would delete them.
 * A failed pull is tried again with the next health check (30 s).
 *
 * Site images travel separately (lib/mediaSync.ts, property-map.md §15.3):
 * after every successful pull the images this device lacks are fetched, and
 * after every pull and push the ones the server lacks are uploaded, in the
 * background and without touching the sync outcome.
 */

const currentGardens = () => useStore.getState().gardens;
const connectionKeyOf = (url: string, token: string) => `${url}\n${token}`;

const COLLECTION_KEYS = [
  "gardens", "tasks", "harvests", "journalEntries", "expenses", "seeds",
  "soilTests", "amendments", "pests", "waterEntries", "animals",
  "animalProducts", "feedEntries", "healthEvents", "pantryItems",
  "customPlants", "seasonArchives",
] as const;

const SETTINGS_KEYS = [
  "locale", "lastFrostDate", "gridCellSizeCm", "locationLat", "locationLon",
  "locationName", "locationRegion", "theme", "alerts", "unitSystem", "currency", "planTaskMode",
  // siteHintDismissed is not here: a dismissed hint belongs to the device (property-map.md §11 item 4).
  "showSiteImageOnDashboard",
] as const;

export type SyncOutcome =
  | { kind: "idle" }
  | { kind: "adopted" }
  | { kind: "pushed" }
  | { kind: "merged"; reason: "both-changed" }
  /** too-large: the server refused the snapshot with 413 (backend BODY_LIMITS.sync). */
  | { kind: "failed"; reason?: "too-large" };

/** The outcome of a push the server answered with an error status (exported for tests). */
export function failedPush(status: number): SyncOutcome {
  return status === 413 ? { kind: "failed", reason: "too-large" } : { kind: "failed" };
}

/**
 * After a 413 only a smaller snapshot can succeed: resending one of the refused
 * size or larger with every edit would upload megabytes for nothing. A new
 * URL, a new token or a reconnect tries again whatever the size. Exported for tests.
 */
export function canRetryPush(bytes: number, refusedBytes: number | null): boolean {
  return refusedBytes === null || bytes < refusedBytes;
}

/** What a push sends (exported for tests). */
export function buildPayload() {
  const state = useStore.getState() as unknown as Record<string, unknown>;
  const payload: Record<string, unknown> = {};
  for (const key of COLLECTION_KEYS) payload[key] = state[key];
  payload.settings = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, state[k]]));
  return payload;
}

type Identified = { id: string };

function mergeById(local: Identified[], remote: Identified[]): Identified[] {
  const known = new Set(local.map((item) => item.id));
  return [...local, ...remote.filter((item) => !known.has(item.id))];
}

/** Exported for tests. */
export function applySnapshot(data: Record<string, unknown>, mode: "adopt" | "merge") {
  const state = useStore.getState() as unknown as Record<string, unknown>;
  const updates: Record<string, unknown> = {};

  for (const key of COLLECTION_KEYS) {
    if (key === "gardens" || key === "seasonArchives") continue;
    const remote = data[key];
    if (!Array.isArray(remote)) continue;
    const local = state[key];
    if (!Array.isArray(local)) continue;
    const merged = mode === "adopt" ? remote : mergeById(local as Identified[], remote as Identified[]);
    // Two devices that logged the same irrigation run: one entry (the older) after the merge.
    updates[key] = key === "waterEntries" ? dedupeRunEntries(merged as Identified[]) : merged;
  }

  // Gardens and archives together: archives are converted into the gardens' history.
  const remoteGardens = Array.isArray(data.gardens) ? data.gardens : undefined;
  const remoteArchives = Array.isArray(data.seasonArchives) ? data.seasonArchives : undefined;
  if (remoteGardens || remoteArchives) {
    const localGardens = state.gardens as Garden[];
    const localArchives = state.seasonArchives as SeasonArchive[];
    let normalized: { gardens: Garden[]; archives: SeasonArchive[] };
    if (mode === "adopt") {
      normalized = normalizeGardens(remoteGardens ?? localGardens, remoteArchives ?? localArchives);
    } else {
      // Gardens on both sides merge per planting (mergeGarden); archives merge
      // by gardenId-season and are mapped into the merged gardens.
      // This device's cell size and plants, for the grid rule's size race (design plant-counts §6.3).
      normalized = mergeGardenStates(
        { gardens: localGardens, archives: localArchives },
        { gardens: remoteGardens, archives: remoteArchives },
        Date.now(),
        state.gridCellSizeCm as number,
        plantMapOf((updates.customPlants ?? state.customPlants ?? []) as Plant[]),
      );
    }
    if (remoteGardens) updates.gardens = normalized.gardens;
    updates.seasonArchives = normalized.archives;
  }

  const settings = data.settings;
  if (settings && typeof settings === "object") {
    for (const key of SETTINGS_KEYS) {
      const value = (settings as Record<string, unknown>)[key];
      if (value === undefined || value === null) continue;
      // A snapshot from another app version may carry a value this one does not know.
      if (key === "unitSystem" && !isUnitSystem(value)) continue;
      if (key === "currency" && !isCurrency(value)) continue;
      if (key === "planTaskMode" && !isPlanTaskMode(value)) continue;
      if (key === "showSiteImageOnDashboard" && typeof value !== "boolean") continue;
      updates[key] = value;
    }
  }

  // Undo snapshots taken before this point would overwrite what just arrived (hooks/useUndo.ts guardUndo).
  updates.syncEpoch = ((state.syncEpoch as number | undefined) ?? 0) + 1;
  useStore.setState(updates);
}

export function useBackendSync() {
  const backendUrl = useStore((s) => s.backendUrl);
  const token = useSyncToken(backendUrl);
  const auth: BackendAuthState = useBackendAuthState(backendUrl);
  const authBlocked = auth === "required" || auth === "rejected";
  // Health per URL, so clearing or changing the URL needs no reset in the effect.
  const [health, setHealth] = useState<{ url: string; ok: boolean } | null>(null);
  const connected = !!backendUrl && health?.url === backendUrl && health.ok;
  const [syncing, setSyncing] = useState(false);
  const [outcome, setOutcome] = useState<SyncOutcome>({ kind: "idle" });
  const lastPushedRef = useRef<string | null>(null);
  /** UTF-8 size of the last snapshot the server refused with 413, until a push succeeds or the connection changes. */
  const refusedBytesRef = useRef<number | null>(null);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The URL and token of the connection whose pull has succeeded; pushes wait for it. */
  const pulledForRef = useRef<string | null>(null);
  /** The connection whose pull is under way. */
  const pullingForRef = useRef<string | null>(null);
  /** A push was asked for before the pull finished: it runs right after it. */
  const pushWantedRef = useRef(false);
  const pushNowRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!backendUrl) return;

    let cancelled = false;
    const checkHealth = async () => {
      try {
        const res = await backendFetch(backendUrl, HEALTH_PATH, { signal: AbortSignal.timeout(3000) });
        if (!cancelled) setHealth({ url: backendUrl, ok: res.ok });
      } catch {
        if (!cancelled) setHealth({ url: backendUrl, ok: false });
      }
    };

    checkHealth();
    const interval = setInterval(checkHealth, 30000);
    // A new token is checked at once, not with the next tick: a new health result also lets
    // the pull below run for the new connection.
    const unsubscribe = subscribeSyncToken(() => void checkHealth());
    return () => {
      cancelled = true;
      clearInterval(interval);
      unsubscribe();
    };
  }, [backendUrl]);

  const pullFromBackend = useCallback(async (): Promise<SyncOutcome> => {
    if (!backendUrl || isBackendAuthBlocked(backendUrl)) return { kind: "idle" };
    const key = connectionKeyOf(backendUrl, tokenFor(backendUrl));
    const pulled = (result: SyncOutcome) => {
      setOutcome(result);
      pulledForRef.current = key;
      if (pushWantedRef.current) {
        pushWantedRef.current = false;
        pushNowRef.current?.();
      }
      return result;
    };
    setSyncing(true);
    try {
      const res = await backendFetch(backendUrl, "/api/sync");
      if (!res.ok) throw new Error(`sync responded ${res.status}`);
      const data = (await res.json()) as Record<string, unknown>;

      const serverSavedAt = typeof data.savedAt === "string" ? data.savedAt : null;
      const { lastSyncedAt, setLastSyncedAt } = useStore.getState();
      // Media follow the snapshot once it has been applied (they read the gardens when they run).
      const syncMedia = () => void scheduleMediaAfterPull(backendUrl, serverSavedAt, currentGardens);

      // Nothing on the server yet, or we already agree with what is there.
      if (!serverSavedAt || serverSavedAt === lastSyncedAt) {
        const result = pulled({ kind: "idle" });
        syncMedia();
        return result;
      }

      // The server moved on. Did we, too?
      const localChanged = lastPushedRef.current !== null
        ? JSON.stringify(buildPayload()) !== lastPushedRef.current
        : lastSyncedAt !== null;

      if (localChanged) {
        applySnapshot(data, "merge");
        const result = pulled({ kind: "merged", reason: "both-changed" });
        syncMedia();
        return result;
      }

      applySnapshot(data, "adopt");
      setLastSyncedAt(serverSavedAt);
      lastPushedRef.current = JSON.stringify(buildPayload());
      const result = pulled({ kind: "adopted" });
      syncMedia();
      return result;
    } catch {
      const result: SyncOutcome = { kind: "failed" };
      setOutcome(result);
      return result;
    } finally {
      setSyncing(false);
    }
  }, [backendUrl]);

  // Pull once per connection (URL and token), before the first push, so a fresh
  // device picks up what is already on the server instead of overwriting it.
  // A 401 is not retried: the next attempt comes with the next token (or a retry
  // from Settings). Any other failure is retried with the next health result.
  const connectionKey = backendUrl ? connectionKeyOf(backendUrl, token) : null;
  useEffect(() => {
    if (!connectionKey || health?.url !== backendUrl || !health.ok || authBlocked) return;
    if (pulledForRef.current === connectionKey || pullingForRef.current === connectionKey) return;
    pullingForRef.current = connectionKey;
    void pullFromBackend().finally(() => {
      if (pullingForRef.current === connectionKey) pullingForRef.current = null;
    });
  }, [health, backendUrl, connectionKey, authBlocked, pullFromBackend]);

  // A new connection (URL or token) may accept what the last one refused.
  useEffect(() => {
    refusedBytesRef.current = null;
  }, [backendUrl, token]);

  useEffect(() => {
    if (!backendUrl) return;
    refusedBytesRef.current = null; // so may the same one after it was lost

    const push = async () => {
      if (isBackendAuthBlocked(backendUrl)) return; // paused until the token changes
      if (pulledForRef.current !== connectionKeyOf(backendUrl, tokenFor(backendUrl))) {
        pushWantedRef.current = true; // never before the pull: it runs once the pull has succeeded
        return;
      }
      const body = JSON.stringify(buildPayload());
      if (body === lastPushedRef.current) return;
      const bytes = new TextEncoder().encode(body).length;
      if (!canRetryPush(bytes, refusedBytesRef.current)) return; // still too large: the outcome stays "too-large"

      setSyncing(true);
      try {
        const res = await backendFetch(backendUrl, "/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (!res.ok) {
          if (res.status === 413) refusedBytesRef.current = bytes;
          setOutcome(failedPush(res.status));
          return;
        }
        const result = (await res.json()) as { savedAt?: string };
        refusedBytesRef.current = null;
        lastPushedRef.current = body;
        if (result.savedAt) useStore.getState().setLastSyncedAt(result.savedAt);
        setOutcome({ kind: "pushed" });
        void scheduleMediaAfterPush(backendUrl, result.savedAt ?? null, currentGardens);
      } catch {
        setOutcome({ kind: "failed" });
      } finally {
        setSyncing(false);
      }
    };

    pushNowRef.current = () => void push();
    const unsubscribe = useStore.subscribe(() => {
      if (!connected) return;
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
      pushTimerRef.current = setTimeout(() => void push(), 2000);
    });

    return () => {
      unsubscribe();
      pushNowRef.current = null;
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    };
  }, [backendUrl, connected]);

  return { connected, syncing, outcome, auth, pullFromBackend };
}
