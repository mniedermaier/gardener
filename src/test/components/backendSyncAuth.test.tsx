import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStore } from "@/store";
import { useBackendSync } from "@/hooks/useBackendSync";
import { scheduleMediaAfterPull } from "@/lib/mediaSync";
import { setSyncToken } from "@/lib/syncToken";
import { resetBackendAuth } from "@/lib/backendFetch";

/**
 * useBackendSync with GARDENER_TOKEN: every request carries the token, a 401
 * pauses sync (no retry loop, no pushes) and says why, and a new token
 * connects again at once.
 */

vi.mock("@/lib/mediaSync", () => ({
  scheduleMediaAfterPull: vi.fn(() => Promise.resolve(undefined)),
  scheduleMediaAfterPush: vi.fn(() => Promise.resolve(undefined)),
}));

const URL_A = "http://backend-a";
const SAVED = "2027-04-01T10:00:00.000Z";

interface Seen { method: string; path: string; auth: string | null; body?: string }

/** A backend that wants `token` on every route but /api/health, like middleware/auth.ts. */
function stubBackend(token: string) {
  const seen: Seen[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    const auth = new Headers(init.headers).get("authorization");
    seen.push({ method: init.method ?? "GET", path, auth, body: typeof init.body === "string" ? init.body : undefined });
    if (path === "/api/health") return new Response('{"status":"ok"}', { status: 200 });
    if (auth !== `Bearer ${token}`) return new Response('{"error":"Unauthorized"}', { status: 401 });
    if (path === "/api/sync" && (init.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ gardens: [], tasks: [], savedAt: SAVED }), { status: 200 });
    }
    if (path === "/api/sync" && init.method === "POST") {
      return new Response(JSON.stringify({ synced: true, savedAt: "2027-04-01T10:05:00.000Z" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return seen;
}

const syncCalls = (seen: Seen[]) => seen.filter((r) => r.path === "/api/sync");

/** An edit, then the push debounce (2 s). */
async function editAndWait() {
  vi.useFakeTimers();
  act(() => useStore.getState().setLocale(useStore.getState().locale === "es" ? "sv" : "es"));
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  vi.useRealTimers();
}

beforeEach(() => {
  setSyncToken("");
  resetBackendAuth();
  vi.mocked(scheduleMediaAfterPull).mockClear();
  useStore.setState({ gardens: [], lastSyncedAt: null, backendUrl: URL_A } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setSyncToken("");
  useStore.setState({ backendUrl: null } as never);
});

describe("useBackendSync with a sync token", () => {
  it("sends the token on health, pull and push", async () => {
    setSyncToken("s3cret");
    const seen = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    expect(result.current.auth).toBe("ok");
    await editAndWait();
    await waitFor(() => expect(result.current.outcome.kind).toBe("pushed"));
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual(expect.arrayContaining(["GET /api/health", "GET /api/sync", "POST /api/sync"]));
    expect(seen.every((r) => r.auth === "Bearer s3cret")).toBe(true);
    // The pushed snapshot itself never carries the token.
    expect(seen.find((r) => r.method === "POST")!.body).not.toContain("s3cret");
  });

  it("no token on a guarded backend: auth 'required', one pull, no pushes, no media", async () => {
    const seen = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("required"));
    expect(result.current.outcome.kind).toBe("failed");
    expect(seen.every((r) => r.auth === null)).toBe(true);
    await editAndWait();
    await editAndWait();
    expect(syncCalls(seen)).toHaveLength(1);
    expect(scheduleMediaAfterPull).not.toHaveBeenCalled();
  });

  it("a wrong token: auth 'rejected'; entering the right one pulls again at once", async () => {
    setSyncToken("wrong");
    const seen = stubBackend("s3cret");
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.auth).toBe("rejected"));
    expect(syncCalls(seen)).toHaveLength(1);

    act(() => setSyncToken("s3cret"));
    expect(result.current.auth).toBe("unknown");
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    expect(result.current.auth).toBe("ok");
    expect(syncCalls(seen).map((r) => r.auth)).toEqual(["Bearer wrong", "Bearer s3cret"]);
    expect(scheduleMediaAfterPull).toHaveBeenCalledTimes(1);
  });
});
