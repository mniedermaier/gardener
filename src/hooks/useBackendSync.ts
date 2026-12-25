import { useEffect, useRef, useState, useCallback } from "react";
import { useStore } from "@/store";
import { isCurrency, isUnitSystem } from "@/lib/units";
import { isPlanTaskMode } from "@/store/settingsSlice";
import { mergeGardenStates, normalizeGardens } from "@/lib/plantings";
import { scheduleMediaAfterPull, scheduleMediaAfterPush } from "@/lib/mediaSync";
import { backendFetch, isBackendAuthBlocked, useBackendAuthState, type BackendAuthState } from "@/lib/backendFetch";
import { getSyncToken, useSyncToken } from "@/lib/syncToken";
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
 * (Settings → Sync, lib/syncToken.ts). A 401 pauses pulls and pushes (and the
 * media sync) for that URL and token; `auth` says why. A new token is a new
 * connection: it pulls again at once.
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
  | { kind: "failed" };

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
    updates[key] =
      mode === "adopt" ? remote : mergeById(local as Identified[], remote as Identified[]);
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
      normalized = mergeGardenStates(
        { gardens: localGardens, archives: localArchives },
        { gardens: remoteGardens, archives: remoteArchives },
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
  const token = useSyncToken();
  const auth: BackendAuthState = useBackendAuthState(backendUrl);
  const authBlocked = auth === "required" || auth === "rejected";
  // Health per URL, so clearing or changing the URL needs no reset in the effect.
  const [health, setHealth] = useState<{ url: string; ok: boolean } | null>(null);
  const connected = !!backendUrl && health?.url === backendUrl && health.ok;
  const [syncing, setSyncing] = useState(false);
  const [outcome, setOutcome] = useState<SyncOutcome>({ kind: "idle" });
  const lastPushedRef = useRef<string | null>(null);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The URL and token of the connection that has pulled; pushes wait for it. */
  const pulledForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!backendUrl) return;

    let cancelled = false;
    const checkHealth = async () => {
      try {
        const res = await backendFetch(backendUrl, "/api/health", { signal: AbortSignal.timeout(3000) });
        if (!cancelled) setHealth({ url: backendUrl, ok: res.ok });
      } catch {
        if (!cancelled) setHealth({ url: backendUrl, ok: false });
      }
    };

    checkHealth();
    const interval = setInterval(checkHealth, 30000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
    // backendFetch reads the token per request: /api/health is open on the backend, so a new
    // token needs no new health check (behind a proxy that guards it, the next one sends it).
  }, [backendUrl]);

  const pullFromBackend = useCallback(async (): Promise<SyncOutcome> => {
    if (!backendUrl || isBackendAuthBlocked(backendUrl)) return { kind: "idle" };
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
        const result: SyncOutcome = { kind: "idle" };
        setOutcome(result);
        syncMedia();
        return result;
      }

      // The server moved on. Did we, too?
      const localChanged = lastPushedRef.current !== null
        ? JSON.stringify(buildPayload()) !== lastPushedRef.current
        : lastSyncedAt !== null;

      if (localChanged) {
        applySnapshot(data, "merge");
        const result: SyncOutcome = { kind: "merged", reason: "both-changed" };
        setOutcome(result);
        syncMedia();
        return result;
      }

      applySnapshot(data, "adopt");
      setLastSyncedAt(serverSavedAt);
      lastPushedRef.current = JSON.stringify(buildPayload());
      const result: SyncOutcome = { kind: "adopted" };
      setOutcome(result);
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
  // A 401 is not retried: the next attempt comes with the next token.
  const connectionKey = backendUrl ? connectionKeyOf(backendUrl, token) : null;
  useEffect(() => {
    if (!connected || !connectionKey || authBlocked) return;
    if (pulledForRef.current === connectionKey) return;
    pulledForRef.current = connectionKey;
    void pullFromBackend();
  }, [connected, connectionKey, authBlocked, pullFromBackend]);

  useEffect(() => {
    if (!backendUrl) return;

    const push = async () => {
      if (pulledForRef.current !== connectionKeyOf(backendUrl, getSyncToken())) return; // never push before the initial pull
      if (isBackendAuthBlocked(backendUrl)) return; // paused until the token changes
      const body = JSON.stringify(buildPayload());
      if (body === lastPushedRef.current) return;

      setSyncing(true);
      try {
        const res = await backendFetch(backendUrl, "/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (!res.ok) throw new Error(`sync responded ${res.status}`);
        const result = (await res.json()) as { savedAt?: string };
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

    const unsubscribe = useStore.subscribe(() => {
      if (!connected) return;
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
      pushTimerRef.current = setTimeout(() => void push(), 2000);
    });

    return () => {
      unsubscribe();
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    };
  }, [backendUrl, connected]);

  return { connected, syncing, outcome, auth, pullFromBackend };
}
