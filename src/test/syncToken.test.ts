import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import {
  clearSyncToken, getSyncTokenEntry, isValidSyncToken, normalizeServerUrl, resetSyncTokenCache, setSyncToken,
  subscribeSyncToken, SYNC_TOKEN_KEY, tokenFor,
} from "@/lib/syncToken";
import {
  backendChecksTokens, backendFetch, getBackendAuthState, isBackendAuthBlocked, resetBackendAuth, retryBackendAuth, withAuth,
} from "@/lib/backendFetch";
import { buildExportData } from "@/lib/dataExport";
import { clearAllData } from "@/lib/dataImport";
import { buildPayload } from "@/hooks/useBackendSync";
import { useBackendAvailable } from "@/hooks/useBackendAvailable";
import { useStore } from "@/store";

/**
 * The sync token (lib/syncToken.ts) and the shared backend fetch
 * (lib/backendFetch.ts): the header, the binding to one backend URL, the
 * auth state per URL and token, and that the token stays on the device.
 */

const URL_A = "http://backend-a";
const URL_B = "http://backend-b";
const TOKEN = "tok-3f9a1c-very-secret";

const respond = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

const callOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => fetchMock.mock.calls[call] as unknown as [string, RequestInit | undefined];
const authOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => new Headers(callOf(fetchMock, call)[1]?.headers).get("authorization");
const asFetch = (f: ReturnType<typeof vi.fn>) => f as unknown as typeof fetch;

beforeEach(() => {
  clearSyncToken();
  resetBackendAuth();
});

afterEach(() => {
  clearSyncToken();
  vi.unstubAllGlobals();
});

describe("sync token storage", () => {
  it("is stored trimmed with its normalised URL under its own key, and removed when emptied", () => {
    setSyncToken("http://backend-a/", `  ${TOKEN} `);
    expect(getSyncTokenEntry()).toEqual({ url: URL_A, token: TOKEN });
    expect(JSON.parse(localStorage.getItem(SYNC_TOKEN_KEY)!)).toEqual({ url: URL_A, token: TOKEN });
    resetSyncTokenCache();
    expect(tokenFor(URL_A)).toBe(TOKEN); // read back from storage
    setSyncToken(URL_A, "");
    expect(localStorage.getItem(SYNC_TOKEN_KEY)).toBeNull();
    expect(getSyncTokenEntry()).toBeNull();
  });

  it("belongs to exactly one backend URL", () => {
    setSyncToken("https://garden.example/sync/", TOKEN);
    expect(tokenFor("https://garden.example/sync")).toBe(TOKEN);
    expect(tokenFor("HTTPS://garden.example/sync//")).toBe(TOKEN);
    expect(tokenFor("https://garden.example")).toBe("");
    expect(tokenFor("https://garden.example:8443/sync")).toBe("");
    expect(tokenFor("http://garden.example/sync")).toBe("");
    expect(tokenFor(null)).toBe("");
    expect(normalizeServerUrl(" not a url/ ")).toBe("not a url/");
  });

  it("only http(s) URLs are normalised: other values stay as typed and never collide", () => {
    // "localhost:3001" parses with the scheme "localhost:" and the opaque origin "null".
    expect(normalizeServerUrl(" localhost:3001 ")).toBe("localhost:3001");
    expect(normalizeServerUrl("ftp://files.example/x/")).toBe("ftp://files.example/x/");
    setSyncToken("localhost:3001", TOKEN);
    expect(tokenFor("localhost:3001")).toBe(TOKEN);
    expect(tokenFor("localhost:3002")).toBe("");
    expect(tokenFor("otherhost:3001")).toBe("");
  });

  it("refuses a token no HTTP header can carry", () => {
    expect(isValidSyncToken("abc€")).toBe(false);
    expect(isValidSyncToken("ab c")).toBe(false);
    expect(isValidSyncToken("a\u0007b")).toBe(false);
    expect(isValidSyncToken("A-z_0.9~+/=!")).toBe(true);
    expect(setSyncToken(URL_A, "abc€")).toBe(false);
    expect(getSyncTokenEntry()).toBeNull();
  });

  it("a change in another tab (storage event) is picked up", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSyncToken(listener);
    expect(tokenFor(URL_A)).toBe("");
    localStorage.setItem(SYNC_TOKEN_KEY, JSON.stringify({ url: URL_A, token: "from-other-tab" }));
    window.dispatchEvent(new StorageEvent("storage", { key: SYNC_TOKEN_KEY }));
    expect(listener).toHaveBeenCalled();
    expect(tokenFor(URL_A)).toBe("from-other-tab");
    localStorage.removeItem(SYNC_TOKEN_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: SYNC_TOKEN_KEY }));
    expect(tokenFor(URL_A)).toBe("");
    unsubscribe();
  });

  it("never appears in the sync payload, a backup or the persisted store", () => {
    setSyncToken(URL_A, TOKEN);
    useStore.setState({ backendUrl: URL_A, locationName: "Testgarten" } as never);
    expect(JSON.stringify(buildPayload())).not.toContain(TOKEN);
    expect(JSON.stringify(buildExportData())).not.toContain(TOKEN);
    const persisted = localStorage.getItem("gardener-storage") ?? "";
    expect(persisted).toContain("Testgarten"); // the snapshot was written…
    expect(persisted).not.toContain(TOKEN); // …without the token
    useStore.setState({ backendUrl: null } as never);
  });

  it("'Delete all data' removes it", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    setSyncToken(URL_A, TOKEN);
    clearAllData();
    expect(reload).toHaveBeenCalled();
    expect(localStorage.getItem(SYNC_TOKEN_KEY)).toBeNull();
    expect(getSyncTokenEntry()).toBeNull();
  });
});

describe("backendFetch", () => {
  it("adds Authorization: Bearer <token> for the token's own URL, and keeps the other headers", async () => {
    setSyncToken(URL_A, TOKEN);
    const fetchMock = respond(200);
    await backendFetch(URL_A, "/api/sync", { method: "POST", headers: { "Content-Type": "application/json" } }, asFetch(fetchMock));
    expect(callOf(fetchMock)[0]).toBe(`${URL_A}/api/sync`);
    expect(authOf(fetchMock)).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(callOf(fetchMock)[1]!.headers).get("content-type")).toBe("application/json");
  });

  it("builds the request URL from the normalised backend URL: no //api with a trailing slash", async () => {
    setSyncToken(URL_A, TOKEN);
    const fetchMock = respond(200);
    await backendFetch(`${URL_A}/`, "/api/sync", undefined, asFetch(fetchMock));
    await backendFetch(`${URL_A}//`, "/api/health", undefined, asFetch(fetchMock));
    expect(callOf(fetchMock, 0)[0]).toBe(`${URL_A}/api/sync`);
    expect(callOf(fetchMock, 1)[0]).toBe(`${URL_A}/api/health`);
    expect(authOf(fetchMock, 0)).toBe(`Bearer ${TOKEN}`);
  });

  it("sends no Authorization header without a token", async () => {
    const fetchMock = respond(200);
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(fetchMock));
    expect(authOf(fetchMock)).toBeNull();
    expect(withAuth({ method: "GET" }, "")).toEqual({ method: "GET" });
  });

  it("never sends the token to another backend URL", async () => {
    setSyncToken(URL_A, TOKEN);
    const fetchMock = respond(200);
    await backendFetch(URL_B, "/api/sync", undefined, asFetch(fetchMock));
    await backendFetch(`${URL_A}:8080`, "/api/sync", undefined, asFetch(fetchMock));
    expect(authOf(fetchMock, 0)).toBeNull();
    expect(authOf(fetchMock, 1)).toBeNull();
  });

  it("never sends the token to /api/health (open on the backend)", async () => {
    setSyncToken(URL_A, TOKEN);
    const fetchMock = respond(200);
    vi.stubGlobal("fetch", fetchMock);
    await backendFetch(URL_A, "/api/health");
    expect(authOf(fetchMock)).toBeNull();
  });

  it("a token the Headers API refuses (\"€\") is recorded as rejected, not sent or looped on", async () => {
    // As if stored by another build: setSyncToken and the parser refuse it, so it is planted in the cache.
    setSyncToken(URL_A, "placeholder");
    getSyncTokenEntry()!.token = "tok€n";
    const fetchMock = respond(200);
    await expect(backendFetch(URL_A, "/api/sync", undefined, asFetch(fetchMock))).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getBackendAuthState(URL_A)).toBe("rejected");
    expect(isBackendAuthBlocked(URL_A)).toBe(true);
  });

  it("401 without a token: required; with one: rejected; both block", async () => {
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(respond(401)));
    expect(getBackendAuthState(URL_A)).toBe("required");
    expect(isBackendAuthBlocked(URL_A)).toBe(true);

    setSyncToken(URL_A, TOKEN);
    expect(getBackendAuthState(URL_A)).toBe("unknown"); // a new token starts over
    expect(isBackendAuthBlocked(URL_A)).toBe(false);
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(respond(401)));
    expect(getBackendAuthState(URL_A)).toBe("rejected");
    expect(getBackendAuthState(URL_B)).toBe("unknown"); // per URL
  });

  it("retryBackendAuth forgets the verdict for the current token", async () => {
    setSyncToken(URL_A, TOKEN);
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(respond(401)));
    expect(isBackendAuthBlocked(URL_A)).toBe(true);
    retryBackendAuth(URL_A);
    expect(getBackendAuthState(URL_A)).toBe("unknown");
  });

  it("a server checks tokens only once it answered 401; /api/health records nothing", async () => {
    setSyncToken(URL_A, TOKEN);
    await backendFetch(URL_A, "/api/health", undefined, asFetch(respond(401)));
    expect(getBackendAuthState(URL_A)).toBe("unknown");
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(respond(200)));
    expect(getBackendAuthState(URL_A)).toBe("ok");
    expect(backendChecksTokens(URL_A)).toBe(false); // an open backend answers 200 to anything
    clearSyncToken();
    await backendFetch(URL_A, "/api/sync", undefined, asFetch(respond(401)));
    expect(backendChecksTokens(URL_A)).toBe(true);
  });

  it("a 401 for a request sent with an older token never blocks the new one", async () => {
    setSyncToken(URL_A, "old");
    let release!: (res: Response) => void;
    const slow = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const pending = backendFetch(URL_A, "/api/sync", undefined, asFetch(slow));
    setSyncToken(URL_A, "new");
    release(new Response("{}", { status: 401 }));
    await pending;
    expect(getBackendAuthState(URL_A)).toBe("unknown");
    setSyncToken(URL_A, "old");
    expect(getBackendAuthState(URL_A)).toBe("rejected");
  });
});

describe("same-origin probe", () => {
  it("sends no Authorization header, even with a token for this origin", async () => {
    setSyncToken(`${location.origin}${import.meta.env.BASE_URL}`, TOKEN);
    const fetchMock = respond(200, { status: "ok" });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useBackendAvailable(null));
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authOf(fetchMock)).toBeNull();
  });
});
