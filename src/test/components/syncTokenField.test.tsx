import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { SyncTokenField, TOKEN_SAVE_DELAY_MS } from "@/components/settings/SyncTokenField";
import { TopBar } from "@/components/layout/TopBar";
import { clearSyncToken, getSyncTokenEntry, setSyncToken, tokenFor } from "@/lib/syncToken";
import { backendFetch, getBackendAuthState, resetBackendAuth } from "@/lib/backendFetch";
import { useBackendSync } from "@/hooks/useBackendSync";
import { useStore } from "@/store";

/** Settings → Sync: the token field, its status, and the top bar's sync status. */

vi.mock("@/hooks/useBackendSync", () => ({ useBackendSync: vi.fn() }));

const URL_A = "http://backend-a";
const URL_B = "http://backend-b";

const answer = (status: number) => (() => Promise.resolve(new Response("{}", { status }))) as unknown as typeof fetch;

beforeEach(() => {
  clearSyncToken();
  resetBackendAuth();
});

afterEach(() => {
  vi.useRealTimers();
  clearSyncToken();
});

const field = () => screen.getByLabelText(/settings\.syncToken/, { selector: "input" }) as HTMLInputElement;
const status = () => screen.getByRole("status");

describe("SyncTokenField", () => {
  it("is a labelled password field without autocomplete, described by its hint", () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    const input = field();
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input).toHaveAccessibleDescription("settings.syncTokenHint");
  });

  it("without a backend URL it is disabled and says why", () => {
    render(<SyncTokenField backendUrl={null} />);
    expect(field()).toBeDisabled();
    expect(field()).toHaveAccessibleDescription("settings.syncTokenNeedsUrl");
  });

  it("the show/hide toggle has an aria-label, aria-pressed and a 44 px target", async () => {
    const user = userEvent.setup();
    render(<SyncTokenField backendUrl={URL_A} />);
    const toggle = screen.getByRole("button", { name: "settings.syncTokenShow" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.className).toContain("size-11");
    await user.click(toggle);
    expect(field().type).toBe("text");
    expect(screen.getByRole("button", { name: "settings.syncTokenHide" })).toHaveAttribute("aria-pressed", "true");
  });

  it("saves after a typing pause, not per keystroke, for the current backend URL", () => {
    vi.useFakeTimers();
    render(<SyncTokenField backendUrl={URL_A} />);
    fireEvent.change(field(), { target: { value: "s3c" } });
    act(() => { vi.advanceTimersByTime(TOKEN_SAVE_DELAY_MS - 100); });
    fireEvent.change(field(), { target: { value: "s3cret " } });
    act(() => { vi.advanceTimersByTime(TOKEN_SAVE_DELAY_MS - 100); });
    expect(getSyncTokenEntry()).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(getSyncTokenEntry()).toEqual({ url: URL_A, token: "s3cret" });
  });

  it("saves on blur at once", () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    fireEvent.change(field(), { target: { value: "s3cret" } });
    fireEvent.blur(field());
    expect(tokenFor(URL_A)).toBe("s3cret");
  });

  it("a token with \"€\" is an inline error, described and invalid, and is not saved", () => {
    vi.useFakeTimers();
    render(<SyncTokenField backendUrl={URL_A} />);
    fireEvent.change(field(), { target: { value: "s3cr€t" } });
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(field()).toHaveAccessibleDescription(expect.stringContaining("settings.syncTokenInvalid"));
    act(() => { vi.advanceTimersByTime(TOKEN_SAVE_DELAY_MS * 2); });
    fireEvent.blur(field());
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(getSyncTokenEntry()).toBeNull();
  });

  it("the clear button removes the token and only shows with one", async () => {
    const user = userEvent.setup();
    setSyncToken(URL_A, "s3cret");
    render(<SyncTokenField backendUrl={URL_A} />);
    expect(field().value).toBe("s3cret");
    await user.click(screen.getByRole("button", { name: "settings.syncTokenClear" }));
    expect(getSyncTokenEntry()).toBeNull();
    expect(field().value).toBe("");
    expect(field()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "settings.syncTokenClear" })).toBeNull();
  });

  it("a change from another tab or 'Delete all data' shows in the field", () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    act(() => { setSyncToken(URL_A, "elsewhere"); });
    expect(field().value).toBe("elsewhere");
    act(() => clearSyncToken());
    expect(field().value).toBe("");
  });

  it("the status region is always there; only its content changes: required, rejected, accepted", async () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    const region = status();
    expect(region).toBeEmptyDOMElement();

    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    expect(status()).toBe(region);
    expect(region).toHaveTextContent("settings.syncTokenRequired");

    act(() => { setSyncToken(URL_A, "wrong"); });
    expect(status()).toBe(region);
    expect(region).toBeEmptyDOMElement(); // a new token: nothing known yet
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    expect(region).toHaveTextContent("settings.syncTokenRejected");
    expect(field()).toHaveAttribute("aria-invalid", "true");

    act(() => { setSyncToken(URL_A, "s3cret"); });
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(200)));
    expect(status()).toBe(region);
    expect(region).toHaveTextContent("settings.syncTokenAccepted");
  });

  it("an open backend (never a 401) is 'Connected', not 'accepted'", async () => {
    setSyncToken(URL_A, "s3cret");
    render(<SyncTokenField backendUrl={URL_A} />);
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(200)));
    expect(status()).toHaveTextContent("settings.syncConnected");
    expect(status()).not.toHaveTextContent("settings.syncTokenAccepted");
  });

  it("'(optional)' disappears while the server wants a token or rejects it", async () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    const label = () => document.querySelector("label")!;
    expect(label()).toHaveTextContent("common.optionalMark");
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    expect(label()).not.toHaveTextContent("common.optionalMark");
    act(() => { setSyncToken(URL_A, "wrong"); });
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    expect(label()).not.toHaveTextContent("common.optionalMark");
  });

  it("Enter or blur with the unchanged token after a 401 forgets the verdict, so sync tries again", async () => {
    setSyncToken(URL_A, "s3cret");
    render(<SyncTokenField backendUrl={URL_A} />);
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    expect(getBackendAuthState(URL_A)).toBe("rejected");
    act(() => { fireEvent.keyDown(field(), { key: "Enter" }); });
    expect(getBackendAuthState(URL_A)).toBe("unknown");
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    act(() => { fireEvent.blur(field()); });
    expect(getBackendAuthState(URL_A)).toBe("unknown");
  });

  it("moving focus to the show/hide button is no blur of the group: no retry; leaving the group is", async () => {
    setSyncToken(URL_A, "s3cret");
    render(
      <>
        <SyncTokenField backendUrl={URL_A} />
        <button type="button">elsewhere</button>
      </>,
    );
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer(401)));
    const toggle = screen.getByRole("button", { name: "settings.syncTokenShow" });
    act(() => { fireEvent.blur(field(), { relatedTarget: toggle }); });
    expect(getBackendAuthState(URL_A)).toBe("rejected");
    act(() => { fireEvent.blur(toggle, { relatedTarget: screen.getByRole("button", { name: "elsewhere" }) }); });
    expect(getBackendAuthState(URL_A)).toBe("unknown");
  });

  it("a click on show/hide keeps the focus in the field", async () => {
    const user = userEvent.setup();
    render(<SyncTokenField backendUrl={URL_A} />);
    await user.click(field());
    await user.click(screen.getByRole("button", { name: "settings.syncTokenShow" }));
    expect(field()).toHaveFocus();
    expect(field().type).toBe("text");
  });

  it("a token kept for another URL is not used; 'Use for this server' binds it", async () => {
    const user = userEvent.setup();
    setSyncToken(URL_B, "s3cret");
    render(<SyncTokenField backendUrl={URL_A} />);
    expect(status()).toHaveTextContent("settings.syncTokenOtherServer");
    expect(tokenFor(URL_A)).toBe("");
    act(() => { fireEvent.blur(field()); }); // leaving the field does not rebind it
    expect(tokenFor(URL_A)).toBe("");
    await user.click(screen.getByRole("button", { name: "settings.syncTokenUseHere" }));
    expect(getSyncTokenEntry()).toEqual({ url: URL_A, token: "s3cret" });
    expect(screen.queryByRole("button", { name: "settings.syncTokenUseHere" })).toBeNull();
  });
});

describe("TopBar sync status", () => {
  function Where() {
    const location = useLocation();
    return <p data-testid="where">{location.pathname + location.search}</p>;
  }
  const renderBar = (auth: string) => {
    vi.mocked(useBackendSync).mockReturnValue({ connected: true, syncing: false, outcome: { kind: auth === "ok" ? "pushed" : "failed" }, auth, pullFromBackend: vi.fn() } as never);
    useStore.setState({ backendUrl: URL_A } as never);
    return render(
      <MemoryRouter>
        <TopBar onMenuClick={() => {}} onSearchClick={() => {}} />
        <Routes><Route path="*" element={<Where />} /></Routes>
      </MemoryRouter>,
    );
  };
  afterEach(() => useStore.setState({ backendUrl: null } as never));

  it.each([
    ["rejected", "shell.sync.tokenRejected"],
    ["required", "shell.sync.tokenRequired"],
  ])("auth %s: a 44 px link to the sync settings labelled %s", async (auth, label) => {
    const user = userEvent.setup();
    renderBar(auth);
    const link = screen.getByRole("link", { name: label });
    expect(link.className).toContain("size-11");
    await user.click(link);
    expect(screen.getByTestId("where")).toHaveTextContent("/settings?section=sync");
  });

  it("a failed sync while connected says so instead of 'connected'", () => {
    vi.mocked(useBackendSync).mockReturnValue({ connected: true, syncing: false, outcome: { kind: "failed" }, auth: "ok", pullFromBackend: vi.fn() } as never);
    useStore.setState({ backendUrl: URL_A } as never);
    render(<MemoryRouter><TopBar onMenuClick={() => {}} onSearchClick={() => {}} /></MemoryRouter>);
    expect(screen.getByRole("status", { name: "shell.sync.failed" })).toBeInTheDocument();
  });

  it("connected: a status, no link", () => {
    renderBar("ok");
    expect(screen.getByRole("status", { name: "shell.sync.connected" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /shell\.sync/ })).toBeNull();
  });
});
