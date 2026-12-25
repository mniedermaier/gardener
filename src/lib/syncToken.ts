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
 *
 * The token is bound to the backend URL it was entered for (normalised:
 * origin + path, no trailing slash) and is sent to that URL only
 * (`tokenFor`). After a URL change it is kept but not sent; Settings offers
 * "Use for this server" or removing it. Other tabs pick changes up through
 * the `storage` event.
 */

export const SYNC_TOKEN_KEY = "gardener-sync-token";

export interface SyncTokenEntry {
  /** The normalised backend URL the token belongs to. */
  url: string;
  token: string;
}

/**
 * What an HTTP header can carry without surprises: printable ASCII without
 * spaces (RFC 6750 b64token is narrower still). Anything else would make
 * `Headers` throw or be mangled on the way.
 */
const TOKEN_RE = /^[\x21-\x7E]+$/;

export const isValidSyncToken = (token: string) => TOKEN_RE.test(token);

/**
 * An http(s) URL as origin + path without trailing slashes. Anything else
 * (not a URL, another scheme, whose origin would be the opaque "null") is
 * only trimmed, so two such values never collide.
 */
export function normalizeServerUrl(url: string): string {
  const trimmed = url.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return trimmed;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

let cached: SyncTokenEntry | null | undefined;
const listeners = new Set<() => void>();

function parse(raw: unknown): SyncTokenEntry | null {
  if (typeof raw !== "string") return null; // safeLocalStorage answers synchronously; the type also allows a promise
  try {
    const value = JSON.parse(raw) as Partial<SyncTokenEntry>;
    if (typeof value?.url !== "string" || typeof value.token !== "string" || !isValidSyncToken(value.token)) return null;
    return { url: value.url, token: value.token };
  } catch {
    return null;
  }
}

const notify = () => {
  for (const listener of listeners) listener();
};

/** The stored token and the URL it belongs to, or null. */
export function getSyncTokenEntry(): SyncTokenEntry | null {
  if (cached === undefined) cached = parse(safeLocalStorage.getItem(SYNC_TOKEN_KEY));
  return cached;
}

/** The token to send to `serverUrl`: "" unless it was entered for exactly that backend. */
export function tokenFor(serverUrl: string | null): string {
  const entry = getSyncTokenEntry();
  if (!entry || !serverUrl) return "";
  return entry.url === normalizeServerUrl(serverUrl) ? entry.token : "";
}

/**
 * Stores `token` (trimmed) for `serverUrl`; an empty token removes the entry.
 * Returns false, storing nothing, for a token `isValidSyncToken` refuses.
 */
export function setSyncToken(serverUrl: string, token: string): boolean {
  const next = token.trim();
  if (!next) {
    clearSyncToken();
    return true;
  }
  if (!isValidSyncToken(next)) return false;
  const entry = { url: normalizeServerUrl(serverUrl), token: next };
  const current = getSyncTokenEntry();
  if (current?.url === entry.url && current.token === entry.token) return true;
  cached = entry;
  safeLocalStorage.setItem(SYNC_TOKEN_KEY, JSON.stringify(entry));
  notify();
  return true;
}

export function clearSyncToken(): void {
  if (getSyncTokenEntry() === null) return;
  cached = null;
  safeLocalStorage.removeItem(SYNC_TOKEN_KEY);
  notify();
}

function onStorage(event: StorageEvent) {
  // Another tab changed the token (event.key null: that tab cleared all of localStorage).
  if (event.key !== SYNC_TOKEN_KEY && event.key !== null) return;
  cached = undefined;
  notify();
}

export function subscribeSyncToken(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

/** The stored entry, re-rendering when it changes (here or in another tab). */
export function useSyncTokenEntry(): SyncTokenEntry | null {
  return useSyncExternalStore(subscribeSyncToken, getSyncTokenEntry, getSyncTokenEntry);
}

/** The token sent to `serverUrl`, re-rendering when it changes. */
export function useSyncToken(serverUrl: string | null): string {
  const read = () => tokenFor(serverUrl);
  return useSyncExternalStore(subscribeSyncToken, read, read);
}

/** Tests only: forget the in-memory copy (the next read goes to storage). */
export function resetSyncTokenCache(): void {
  cached = undefined;
}
