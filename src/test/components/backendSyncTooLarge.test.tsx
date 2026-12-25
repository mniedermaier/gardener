import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStore } from "@/store";
import { useBackendSync } from "@/hooks/useBackendSync";
import { clearSyncToken, setSyncToken } from "@/lib/syncToken";

/**
 * After a 413 the hook resends only a smaller snapshot; a new token (a new
 * connection) tries again whatever the size.
 */

vi.mock("@/lib/mediaSync", () => ({
  scheduleMediaAfterPull: vi.fn(() => Promise.resolve(undefined)),
  scheduleMediaAfterPush: vi.fn(() => Promise.resolve(undefined)),
}));

const URL_A = "http://backend-a";

function stubBackend() {
  const posts: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/api/health")) return new Response('{"status":"ok"}', { status: 200 });
    if (url.endsWith("/api/sync") && (init.method ?? "GET") === "GET") return new Response(JSON.stringify({ gardens: [], tasks: [], savedAt: null }), { status: 200 });
    if (url.endsWith("/api/sync") && init.method === "POST") {
      posts.push(String(init.body).length);
      return new Response('{"error":"Request body too large"}', { status: 413 });
    }
    return new Response("{}", { status: 404 });
  }));
  return posts;
}

/** Changes the locale (pushed with the settings) and waits past the 2 s push debounce. */
async function edit(locale: string) {
  vi.useFakeTimers();
  act(() => useStore.getState().setLocale(locale as never));
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  vi.useRealTimers();
}

beforeEach(() => {
  clearSyncToken();
  useStore.setState({ gardens: [], lastSyncedAt: null, locale: "de", backendUrl: URL_A } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSyncToken();
  useStore.setState({ backendUrl: null } as never);
});

describe("useBackendSync after a 413", () => {
  it("does not resend a snapshot as large as the refused one; a new token tries again", async () => {
    const posts = stubBackend();
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.connected).toBe(true));
    await waitFor(() => expect(result.current.syncing).toBe(false));

    await edit("es");
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(result.current.outcome).toEqual({ kind: "failed", reason: "too-large" }));

    // "sv" is as long as "es": the same size, not sent again.
    await edit("sv");
    await new Promise((r) => setTimeout(r, 50));
    expect(posts).toHaveLength(1);

    // A token for this server is a new connection: pulled again, then the next edit is sent.
    act(() => { setSyncToken(URL_A, "s3cret"); });
    await waitFor(() => expect(result.current.syncing).toBe(false));
    await new Promise((r) => setTimeout(r, 50));
    await edit("fr");
    await waitFor(() => expect(posts).toHaveLength(2));
  });
});
