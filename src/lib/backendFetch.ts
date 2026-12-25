import { useSyncExternalStore } from "react";
import { normalizeServerUrl, subscribeSyncToken, tokenFor } from "./syncToken";

/**
 * The one way the app talks to a configured Docker backend (sync, health,
 * media). It adds `Authorization: Bearer <token>` when a sync token was
 * entered for exactly this backend URL (lib/syncToken.ts `tokenFor`), never
 * on `/api/health` (open on the backend, so the token has no business there),
 * and records what the server said about that token, so the sync and the
 * media sync can pause on a 401 instead of retrying it, and Settings and the
 * top bar can say why. The same-origin probe (hooks/useBackendAvailable.ts)
 * does not come here: it uses a plain fetch.
 *
 * The auth state belongs to a backend URL and a token together: a different
 * token or URL starts again from "unknown", which is what lets a changed
 * token retry at once. An answer to a request sent with an older token is
 * recorded for that token and so never blocks the new one.
 */

export type BackendAuthState =
  /** Nothing known yet for this URL and token. */
  | "unknown"
  /** A protected route answered with this token (or without one: an open backend). */
  | "ok"
  /** 401 without a token: the backend has GARDENER_TOKEN. */
  | "required"
  /** 401 with the token that is set (or a token no header can carry). */
  | "rejected";

export const HEALTH_PATH = "/api/health";

const states = new Map<string, BackendAuthState>();
/** URLs that answered 401 at least once: they check tokens, so "ok" there means "accepted". */
const guarded = new Set<string>();
const listeners = new Set<() => void>();

const keyOf = (serverUrl: string, token: string) => `${serverUrl}\n${token}`;
const notify = () => {
  for (const listener of listeners) listener();
};

function record(serverUrl: string, token: string, state: BackendAuthState) {
  const key = keyOf(serverUrl, token);
  const newGuard = state === "required" || state === "rejected" ? !guarded.has(serverUrl) : false;
  if (newGuard) guarded.add(serverUrl);
  if (states.get(key) === state && !newGuard) return;
  states.set(key, state);
  notify();
}

/** The init with the Authorization header added when `token` is set (exported for tests). Throws for a token no header can carry. */
export function withAuth(init: RequestInit = {}, token: string): RequestInit {
  if (!token) return init;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * `fetch(serverUrl + path)` with the token. `fetchImpl` lets lib/mediaSync.ts
 * keep its injectable fetch for tests. Network errors reject as with fetch.
 */
export async function backendFetch(
  serverUrl: string,
  path: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<Response> {
  // Built from the normalised URL: "http://host/" + "/api/sync" must not become "//api/sync".
  const url = `${normalizeServerUrl(serverUrl)}${path}`;
  if (path === HEALTH_PATH) return fetchImpl(url, init);
  const token = tokenFor(serverUrl);
  let authed: RequestInit;
  try {
    authed = withAuth(init, token);
  } catch (error) {
    // Settings refuses such tokens; one stored by an older build or another tab must still not loop.
    record(serverUrl, token, "rejected");
    throw error;
  }
  const res = await fetchImpl(url, authed);
  if (res.status === 401) record(serverUrl, token, token ? "rejected" : "required");
  else if (res.ok) record(serverUrl, token, "ok");
  return res;
}

/** What the server last said about the token for `serverUrl`. */
export function getBackendAuthState(serverUrl: string | null): BackendAuthState {
  if (!serverUrl) return "unknown";
  return states.get(keyOf(serverUrl, tokenFor(serverUrl))) ?? "unknown";
}

/** True once `serverUrl` has answered a 401: it checks tokens. */
export function backendChecksTokens(serverUrl: string | null): boolean {
  return !!serverUrl && guarded.has(serverUrl);
}

/** True while the server refuses the current token (or wants one): sync and media sync wait. */
export function isBackendAuthBlocked(serverUrl: string | null): boolean {
  const state = getBackendAuthState(serverUrl);
  return state === "required" || state === "rejected";
}

/**
 * Forgets the verdict for `serverUrl` and its current token, so the sync tries
 * again (Settings: Enter or leaving the field with an unchanged token, e.g.
 * after GARDENER_TOKEN was fixed on the server).
 */
export function retryBackendAuth(serverUrl: string): void {
  if (states.delete(keyOf(serverUrl, tokenFor(serverUrl)))) notify();
}

export function subscribeBackendAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function subscribeAuthOrToken(listener: () => void): () => void {
  const a = subscribeBackendAuth(listener);
  const b = subscribeSyncToken(listener);
  return () => {
    a();
    b();
  };
}

/** The auth state for `serverUrl` and its token, re-rendering on changes of either. */
export function useBackendAuthState(serverUrl: string | null): BackendAuthState {
  return useSyncExternalStore(subscribeAuthOrToken, () => getBackendAuthState(serverUrl));
}

/** Whether `serverUrl` is known to check tokens, re-rendering when it becomes so. */
export function useBackendChecksTokens(serverUrl: string | null): boolean {
  return useSyncExternalStore(subscribeBackendAuth, () => backendChecksTokens(serverUrl));
}

/** Tests only: forget every recorded state. */
export function resetBackendAuth(): void {
  states.clear();
  guarded.clear();
  notify();
}
