import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStore } from "@/store";
import { useBackendSync } from "@/hooks/useBackendSync";
import { scheduleMediaAfterPull } from "@/lib/mediaSync";
import { clearSyncToken, setSyncToken } from "@/lib/syncToken";
import { resetBackendAuth, retryBackendAuth } from "@/lib/backendFetch";

/**
 * useBackendSync with GARDENER_TOKEN: every protected request carries the
 * token entered for this URL (health never does), a 401 pauses sync (no
 * retry loop, no pushes) and says why, a new token connects again at once,
 * and nothing is pushed before the pull has succeeded.
 */

vi.mock("@/lib/mediaSync", () => ({
  scheduleMediaAfterPull: vi.fn(() => Promise.resolve(undefined)),
  scheduleMediaAfterPush: vi.fn(() => Promise.resolve(undefined)),
}));

const URL_A = "http://backend-a";
const SAVED = "2027-04-01T10:00:00.000Z";
const remoteGarden = { id: "remote", name: "Remote", beds: [], createdAt: SAVED, updatedAt: SAVED };

interface Seen { method: string; path: string; auth: string | null; body?: string }

/**
 * A backend that wants `token` on every route but /api/health, like
 * middleware/auth.ts (`token: null`: an open backend). `hold` delays the
 * GET /api/sync answers until `release()`.
 */
function stubBackend(token: string | null, opts: { hold?: boolean } = {}) {
  const seen: Seen[] = [];
  const held: Array<() => void> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    const auth = new Headers(init.headers).get("authorization");
    seen.push({ method: init.method ?? "GET", path, auth, body: typeof init.body === "string" ? init.body : undefined });
    if (path === "/api/health") return new Response('{"status":"ok"}', { status: 200 });
    if (token !== null && auth !== `Bearer ${token}`) return new Response('{"error":"Unauthorized"}', { status: 401 });
    if (path === "/api/sync" && (init.method ?? "GET") === "GET") {
      if (opts.hold) await new Promise<void>((resolve) => held.push(resolve));
      return new Response(JSON.stringify({ gardens: [remoteGarden], tasks: [], savedAt: SAVED }), { status: 200 });
    }
    if (path === "/api/sync" && init.method === "POST") {
      return new Response(JSON.stringify({ synced: true, savedAt: "2027-04-01T10:05:00.000Z" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { seen, release: () => held.splice(0).forEach((r) => r()) };
}

const syncCalls = (seen: Seen[]) => seen.filter((r) => r.path === "/api/sync");
const healthCalls = (seen: Seen[]) => seen.filter((r) => r.path === "/api/health");

/** An edit, then the push debounce (2 s). */
async function editAndWait() {
  vi.useFakeTimers();
  act(() => useStore.getState().setLocale(useStore.getState().locale === "es" ? "sv" : "es"));
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  vi.useRealTimers();
}

beforeEach(() => {
  clearSyncToken();
  resetBackendAuth();
  vi.mocked(scheduleMediaAfterPull).mockClear();
  useStore.setState({ gardens: [], lastSyncedAt: null, backendUrl: URL_A } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSyncToken();
  useStore.setState({ backendUrl: null } as never);
});

describe("useBackendSync with a sync token", () => {
  it("sends the token on pull and push, never on /api/health", async () => {
    setSyncToken(URL_A, "s3cret");
    const { seen } = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    expect(result.current.auth).toBe("ok");
    await editAndWait();
    await waitFor(() => expect(result.current.outcome.kind).toBe("pushed"));
    expect(syncCalls(seen).map((r) => `${r.method} ${r.auth}`)).toEqual(["GET Bearer s3cret", "POST Bearer s3cret"]);
    expect(healthCalls(seen).length).toBeGreaterThan(0);
    expect(healthCalls(seen).every((r) => r.auth === null)).toBe(true);
    // The pushed snapshot itself never carries the token.
    expect(seen.find((r) => r.method === "POST")!.body).not.toContain("s3cret");
  });

  it("a backend URL with a trailing slash requests /api/…, not //api/…", async () => {
    useStore.setState({ backendUrl: `${URL_A}/` } as never);
    setSyncToken(URL_A, "s3cret");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ gardens: [], tasks: [], savedAt: SAVED }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    const urls = (fetchMock.mock.calls as unknown as Array<[string]>).map((c) => String(c[0]));
    expect(urls).toEqual(expect.arrayContaining([`${URL_A}/api/health`, `${URL_A}/api/sync`]));
    expect(urls.some((u) => u.includes("//api"))).toBe(false);
  });

  it("a token entered for another backend URL is not sent", async () => {
    setSyncToken("http://backend-b", "s3cret");
    const { seen } = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("required"));
    expect(seen.every((r) => r.auth === null)).toBe(true);
  });

  it("no token on a guarded backend: auth 'required', one pull, no pushes, no media", async () => {
    const { seen } = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("required"));
    expect(result.current.outcome.kind).toBe("failed");
    await editAndWait();
    await editAndWait();
    expect(syncCalls(seen)).toHaveLength(1);
    expect(scheduleMediaAfterPull).not.toHaveBeenCalled();
  });

  it("a wrong token: auth 'rejected'; entering the right one checks health and pulls again at once", async () => {
    setSyncToken(URL_A, "wrong");
    const { seen } = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("rejected"));
    expect(syncCalls(seen)).toHaveLength(1);
    const healthBefore = healthCalls(seen).length;

    act(() => { setSyncToken(URL_A, "s3cret"); });
    expect(result.current.auth).toBe("unknown");
    expect(healthCalls(seen).length).toBe(healthBefore + 1); // no 30 s wait
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    expect(result.current.auth).toBe("ok");
    expect(syncCalls(seen).map((r) => r.auth)).toEqual(["Bearer wrong", "Bearer s3cret"]);
    expect(scheduleMediaAfterPull).toHaveBeenCalledTimes(1);
  });

  it("retryBackendAuth (Settings: Enter with an unchanged token) pulls again with the same token", async () => {
    setSyncToken(URL_A, "s3cret");
    let serverToken = "other";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/health") return new Response("{}", { status: 200 });
      if (new Headers(init.headers).get("authorization") !== `Bearer ${serverToken}`) return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ gardens: [], tasks: [], savedAt: SAVED }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("rejected"));
    serverToken = "s3cret"; // the admin fixed GARDENER_TOKEN
    act(() => retryBackendAuth(URL_A));
    await waitFor(() => expect(result.current.auth).toBe("ok"));
    expect(result.current.outcome.kind).toBe("adopted");
  });
});

describe("useBackendSync: no push before the pull", () => {
  it("an edit during a slow pull is pushed after it, merged with what arrived, never before", async () => {
    const local = { id: "local", name: "Local", beds: [], createdAt: SAVED, updatedAt: SAVED };
    // Synced before (another savedAt), so the pull merges instead of adopting.
    useStore.setState({ gardens: [local], lastSyncedAt: "2027-03-01T10:00:00.000Z" } as never);
    const backend = stubBackend(null, { hold: true });
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(syncCalls(backend.seen)).toHaveLength(1)); // the GET is under way

    await editAndWait(); // past the push debounce while the pull still waits
    expect(syncCalls(backend.seen).map((r) => r.method)).toEqual(["GET"]);

    await act(async () => { backend.release(); });
    await waitFor(() => expect(result.current.outcome.kind).toBe("pushed"));
    const posts = syncCalls(backend.seen).filter((r) => r.method === "POST");
    expect(posts.length).toBeGreaterThanOrEqual(1);
    const pushed = JSON.parse(posts[0].body!) as { gardens: Array<{ id: string }> };
    expect(pushed.gardens.map((g) => g.id).sort()).toEqual(["local", "remote"]);
  });

  it("a failed pull keeps pushes back and is tried again with the next health check", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true }); // the 30 s health interval, with waitFor still working
    useStore.setState({ lastSyncedAt: "2027-03-01T10:00:00.000Z" } as never); // synced before: the pull merges
    let fail = true;
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input)).pathname;
      seen.push(`${init.method ?? "GET"} ${path}`);
      if (path === "/api/health") return new Response("{}", { status: 200 });
      if (fail) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ gardens: [], tasks: [], savedAt: SAVED, synced: true }), { status: 200 });
    }));
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("failed"));
    act(() => useStore.getState().setLocale(useStore.getState().locale === "es" ? "sv" : "es"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(seen.filter((s) => s === "POST /api/sync")).toHaveLength(0);

    fail = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(seen.filter((s) => s === "GET /api/sync")).toHaveLength(2));
    // The edit that waited is pushed once the pull has succeeded.
    await waitFor(() => expect(seen.filter((s) => s === "POST /api/sync")).toHaveLength(1));
  });
});
