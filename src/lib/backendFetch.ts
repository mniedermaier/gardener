import { useSyncExternalStore } from "react";
import { getSyncToken, subscribeSyncToken } from "./syncToken";

/**
 * The one way the app talks to the Docker backend (sync, health, media).
 * It adds `Authorization: Bearer <token>` when a sync token is set
 * (lib/syncToken.ts) and records what the server said about that token, so
 * the sync and the media sync can pause on a 401 instead of retrying it, and
 * Settings and the top bar can say why.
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
  /** 401 with the token that is set. */
  | "rejected";

const HEALTH_PATH = "/api/health";

const states = new Map<string, BackendAuthState>();
const listeners = new Set<() => void>();

const keyOf = (serverUrl: string, token: string) => `${serverUrl}\n${token}`;

function record(serverUrl: string, token: string, state: BackendAuthState) {
  const key = keyOf(serverUrl, token);
  if (states.get(key) === state) return;
  states.set(key, state);
  for (const listener of listeners) listener();
}

/** The init with the Authorization header added when a token is set (exported for tests). */
export function withAuth(init: RequestInit = {}, token: string = getSyncToken()): RequestInit {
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
  const token = getSyncToken();
  const res = await fetchImpl(`${serverUrl}${path}`, withAuth(init, token));
  if (res.status === 401) record(serverUrl, token, token ? "rejected" : "required");
  // /api/health is open even with GARDENER_TOKEN, so a 200 there says nothing about the token.
  else if (res.ok && path !== HEALTH_PATH) record(serverUrl, token, "ok");
  return res;
}

/** What the server last said about the current token. */
export function getBackendAuthState(serverUrl: string | null): BackendAuthState {
  if (!serverUrl) return "unknown";
  return states.get(keyOf(serverUrl, getSyncToken())) ?? "unknown";
}

/** True while the server refuses the current token (or wants one): sync and media sync wait. */
export function isBackendAuthBlocked(serverUrl: string | null): boolean {
  const state = getBackendAuthState(serverUrl);
  return state === "required" || state === "rejected";
}

export function subscribeBackendAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The auth state for `serverUrl` and the current token, re-rendering on changes of either. */
export function useBackendAuthState(serverUrl: string | null): BackendAuthState {
  // The token is read inside getBackendAuthState, so a token change must notify too.
  return useSyncExternalStore(subscribeAuthOrToken, () => getBackendAuthState(serverUrl));
}

function subscribeAuthOrToken(listener: () => void): () => void {
  const a = subscribeBackendAuth(listener);
  const b = subscribeSyncToken(listener);
  return () => {
    a();
    b();
  };
}

/** Tests only: forget every recorded state. */
export function resetBackendAuth(): void {
  states.clear();
  for (const listener of listeners) listener();
}
