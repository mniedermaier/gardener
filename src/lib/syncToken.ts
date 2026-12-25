import { useSyncExternalStore } from "react";
import { safeLocalStorage } from "./persistStorage";

/**
 * The sync token (the backend's GARDENER_TOKEN), entered in Settings → Sync.
 *
 * A credential, so it is kept apart from the Zustand store on purpose: it has
 * its own localStorage key, which means it is never part of the store
 * snapshot, the sync payload (hooks/useBackendSync.ts buildPayload), a backup
 * (lib/dataExport.ts) or the native file mirror (lib/nativeStorage.ts mirrors
 * the store key only). It stays on this device; every device enters it once.
 * Writes go through safeLocalStorage like everything else.
 */

export const SYNC_TOKEN_KEY = "gardener-sync-token";

let cached: string | undefined;
const listeners = new Set<() => void>();

function read(): string {
  const value = safeLocalStorage.getItem(SYNC_TOKEN_KEY);
  // safeLocalStorage answers synchronously; StateStorage's type also allows a promise.
  return typeof value === "string" ? value : "";
}

/** The current token, "" when none is set. */
export function getSyncToken(): string {
  cached ??= read();
  return cached;
}

/** Stores the token (trimmed); an empty value removes it. */
export function setSyncToken(value: string): void {
  const next = value.trim();
  if (next === getSyncToken()) return;
  cached = next;
  if (next) safeLocalStorage.setItem(SYNC_TOKEN_KEY, next);
  else safeLocalStorage.removeItem(SYNC_TOKEN_KEY);
  for (const listener of listeners) listener();
}

export function subscribeSyncToken(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The token, re-rendering when it changes. */
export function useSyncToken(): string {
  return useSyncExternalStore(subscribeSyncToken, getSyncToken, getSyncToken);
}

/** Tests only: forget the in-memory copy (the next read goes to storage). */
export function resetSyncTokenCache(): void {
  cached = undefined;
}
