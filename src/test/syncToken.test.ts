import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getSyncToken, resetSyncTokenCache, setSyncToken, SYNC_TOKEN_KEY } from "@/lib/syncToken";
import { backendFetch, getBackendAuthState, isBackendAuthBlocked, resetBackendAuth, withAuth } from "@/lib/backendFetch";
import { buildExportData } from "@/lib/dataExport";
import { buildPayload } from "@/hooks/useBackendSync";
import { useStore } from "@/store";

/**
 * The sync token (lib/syncToken.ts) and the shared backend fetch
 * (lib/backendFetch.ts): the header, the auth state per URL and token, and
 * that the token stays on the device.
 */

const URL_A = "http://backend-a";
const TOKEN = "tok-3f9a1c-very-secret";

const respond = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

const callOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => fetchMock.mock.calls[call] as unknown as [string, RequestInit];
const authOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => new Headers(callOf(fetchMock, call)[1].headers).get("authorization");

beforeEach(() => {
  setSyncToken("");
  resetBackendAuth();
});

afterEach(() => {
  setSyncToken("");
});

describe("sync token storage", () => {
  it("is stored trimmed under its own key and removed when emptied", () => {
    setSyncToken(`  ${TOKEN} `);
    expect(getSyncToken()).toBe(TOKEN);
    expect(localStorage.getItem(SYNC_TOKEN_KEY)).toBe(TOKEN);
    resetSyncTokenCache();
    expect(getSyncToken()).toBe(TOKEN); // read back from storage
    setSyncToken("");
    expect(localStorage.getItem(SYNC_TOKEN_KEY)).toBeNull();
    expect(getSyncToken()).toBe("");
  });

  it("never appears in the sync payload, a backup or the persisted store", () => {
    setSyncToken(TOKEN);
    useStore.setState({ backendUrl: URL_A, locationName: "Testgarten" } as never);
    expect(JSON.stringify(buildPayload())).not.toContain(TOKEN);
    expect(JSON.stringify(buildExportData())).not.toContain(TOKEN);
    const persisted = localStorage.getItem("gardener-storage") ?? "";
    expect(persisted).toContain("Testgarten"); // the snapshot was written…
    expect(persisted).not.toContain(TOKEN); // …without the token
    useStore.setState({ backendUrl: null } as never);
  });
});

describe("backendFetch", () => {
  it("adds Authorization: Bearer <token> when a token is set, and keeps the other headers", async () => {
    setSyncToken(TOKEN);
    const fetchMock = respond(200);
    await backendFetch(URL_A, "/api/sync", { method: "POST", headers: { "Content-Type": "application/json" } }, fetchMock as unknown as typeof fetch);
    expect(callOf(fetchMock)[0]).toBe(`${URL_A}/api/sync`);
    expect(authOf(fetchMock)).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(callOf(fetchMock)[1].headers).get("content-type")).toBe("application/json");
  });

  it("sends no Authorization header without a token", async () => {
    const fetchMock = respond(200);
    await backendFetch(URL_A, "/api/sync", undefined, fetchMock as unknown as typeof fetch);
    expect(authOf(fetchMock)).toBeNull();
    expect(withAuth({ method: "GET" }, "")).toEqual({ method: "GET" });
  });

  it("uses the global fetch by default", async () => {
    const fetchMock = respond(200);
    vi.stubGlobal("fetch", fetchMock);
    setSyncToken(TOKEN);
    await backendFetch(URL_A, "/api/health");
    expect(authOf(fetchMock)).toBe(`Bearer ${TOKEN}`);
    vi.unstubAllGlobals();
  });

  it("401 without a token: required; with one: rejected; both block", async () => {
    await backendFetch(URL_A, "/api/sync", undefined, respond(401) as unknown as typeof fetch);
    expect(getBackendAuthState(URL_A)).toBe("required");
    expect(isBackendAuthBlocked(URL_A)).toBe(true);

    setSyncToken(TOKEN);
    expect(getBackendAuthState(URL_A)).toBe("unknown"); // a new token starts over
    expect(isBackendAuthBlocked(URL_A)).toBe(false);
    await backendFetch(URL_A, "/api/sync", undefined, respond(401) as unknown as typeof fetch);
    expect(getBackendAuthState(URL_A)).toBe("rejected");
    expect(isBackendAuthBlocked(URL_A)).toBe(true);
    expect(getBackendAuthState("http://backend-b")).toBe("unknown"); // per URL
  });

  it("a protected route answering marks the token ok; an open /api/health says nothing", async () => {
    setSyncToken(TOKEN);
    await backendFetch(URL_A, "/api/health", undefined, respond(200) as unknown as typeof fetch);
    expect(getBackendAuthState(URL_A)).toBe("unknown");
    await backendFetch(URL_A, "/api/sync", undefined, respond(200) as unknown as typeof fetch);
    expect(getBackendAuthState(URL_A)).toBe("ok");
  });

  it("a 401 for a request sent with an older token never blocks the new one", async () => {
    setSyncToken("old");
    let release!: (res: Response) => void;
    const slow = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const pending = backendFetch(URL_A, "/api/sync", undefined, slow as unknown as typeof fetch);
    setSyncToken("new");
    release(new Response("{}", { status: 401 }));
    await pending;
    expect(getBackendAuthState(URL_A)).toBe("unknown");
    setSyncToken("old");
    expect(getBackendAuthState(URL_A)).toBe("rejected");
  });
});
