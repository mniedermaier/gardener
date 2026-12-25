import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStore } from "@/store";
import { useBackendSync } from "@/hooks/useBackendSync";
import { scheduleMediaAfterPull, scheduleMediaAfterPush } from "@/lib/mediaSync";

/**
 * useBackendSync hands media to lib/mediaSync after a pull and after a push
 * (docs/design/property-map.md §15.3), in the background: the sync outcome
 * does not wait for it. The media logic itself is covered in mediaSync.test.ts.
 */

vi.mock("@/lib/mediaSync", () => ({
  scheduleMediaAfterPull: vi.fn(() => Promise.resolve(undefined)),
  scheduleMediaAfterPush: vi.fn(() => Promise.resolve(undefined)),
}));

const URL_A = "http://backend-a";
const SAVED = "2027-04-01T10:00:00.000Z";
const remoteGarden = { id: "remote", name: "Remote", beds: [], createdAt: SAVED, updatedAt: SAVED };

function stubBackend(opts: { savedAt?: string | null; pushStatus?: number } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/api/health")) return new Response('{"status":"ok"}', { status: 200 });
    if (url.endsWith("/api/sync") && (init.method ?? "GET") === "GET") {
      const savedAt = opts.savedAt === undefined ? SAVED : opts.savedAt;
      return new Response(JSON.stringify({ gardens: savedAt ? [remoteGarden] : [], tasks: [], savedAt }), { status: 200 });
    }
    if (url.endsWith("/api/sync") && init.method === "POST") {
      const status = opts.pushStatus ?? 200;
      return new Response(JSON.stringify({ synced: true, savedAt: "2027-04-01T10:05:00.000Z" }), { status });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.mocked(scheduleMediaAfterPull).mockClear();
  vi.mocked(scheduleMediaAfterPush).mockClear();
  useStore.setState({ gardens: [], lastSyncedAt: null, backendUrl: URL_A } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useStore.setState({ backendUrl: null } as never);
});

describe("useBackendSync media hand-off", () => {
  it("after adopting a snapshot it schedules the media pull with the server's savedAt, reading the adopted gardens", async () => {
    stubBackend();
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    expect(scheduleMediaAfterPull).toHaveBeenCalledTimes(1);
    const [url, savedAt, getGardens] = vi.mocked(scheduleMediaAfterPull).mock.calls[0];
    expect(url).toBe(URL_A);
    expect(savedAt).toBe(SAVED);
    expect(getGardens().map((g) => g.id)).toEqual(["remote"]);
  });

  it("after a merge (both sides changed) it hands over too, reading the merged gardens", async () => {
    stubBackend();
    const local = { id: "local", name: "Local", beds: [], createdAt: SAVED, updatedAt: SAVED };
    // Synced before (another savedAt) and changed since: the pull merges.
    useStore.setState({ gardens: [local], lastSyncedAt: "2027-03-01T10:00:00.000Z" } as never);
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("merged"));
    expect(scheduleMediaAfterPull).toHaveBeenCalledTimes(1);
    const [url, savedAt, getGardens] = vi.mocked(scheduleMediaAfterPull).mock.calls[0];
    expect([url, savedAt]).toEqual([URL_A, SAVED]);
    expect(getGardens().map((g) => g.id).sort()).toEqual(["local", "remote"]);
  });

  it("an empty server (savedAt null) still hands over, so the cache is cleared", async () => {
    stubBackend({ savedAt: null });
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(scheduleMediaAfterPull).toHaveBeenCalledTimes(1));
    expect(vi.mocked(scheduleMediaAfterPull).mock.calls[0][1]).toBeNull();
    expect(result.current.outcome.kind).toBe("idle");
  });

  it("after a successful push it schedules the upload with the push's savedAt", async () => {
    stubBackend();
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));

    vi.useFakeTimers();
    act(() => useStore.getState().setLocale(useStore.getState().locale === "es" ? "sv" : "es"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.outcome.kind).toBe("pushed"));
    expect(scheduleMediaAfterPush).toHaveBeenCalledTimes(1);
    const [url, savedAt, getGardens] = vi.mocked(scheduleMediaAfterPush).mock.calls[0];
    expect([url, savedAt]).toEqual([URL_A, "2027-04-01T10:05:00.000Z"]);
    expect(getGardens()).toBe(useStore.getState().gardens);
  });

  it("a failed push schedules no upload", async () => {
    stubBackend({ pushStatus: 500 });
    const { result } = renderHook(() => useBackendSync());
    await waitFor(() => expect(result.current.outcome.kind).toBe("adopted"));
    vi.useFakeTimers();
    act(() => useStore.getState().setLocale(useStore.getState().locale === "fr" ? "sv" : "fr"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.outcome.kind).toBe("failed"));
    expect(scheduleMediaAfterPush).not.toHaveBeenCalled();
  });
});
