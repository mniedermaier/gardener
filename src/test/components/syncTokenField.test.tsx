import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { SyncTokenField, TOKEN_SAVE_DELAY_MS } from "@/components/settings/SyncTokenField";
import { TopBar } from "@/components/layout/TopBar";
import { getSyncToken, setSyncToken } from "@/lib/syncToken";
import { backendFetch, resetBackendAuth } from "@/lib/backendFetch";
import { useBackendSync } from "@/hooks/useBackendSync";
import { useStore } from "@/store";

/** Settings → Sync: the token field, its status, and the top bar's sync status. */

vi.mock("@/hooks/useBackendSync", () => ({ useBackendSync: vi.fn() }));

const URL_A = "http://backend-a";

const answer401 = (() => Promise.resolve(new Response("{}", { status: 401 }))) as unknown as typeof fetch;
const answer200 = (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;

beforeEach(() => {
  setSyncToken("");
  resetBackendAuth();
});

afterEach(() => {
  vi.useRealTimers();
  setSyncToken("");
});

const field = () => screen.getByLabelText(/settings\.syncToken/, { selector: "input" }) as HTMLInputElement;

describe("SyncTokenField", () => {
  it("is a labelled password field without autocomplete, described by its hint", () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    const input = field();
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input).toHaveAccessibleDescription("settings.syncTokenHint");
  });

  it("the show/hide toggle has an aria-label, aria-pressed and a 44 px target", async () => {
    const user = userEvent.setup();
    render(<SyncTokenField backendUrl={URL_A} />);
    const toggle = screen.getByRole("button", { name: "settings.syncTokenShow" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.className).toContain("size-11");
    await user.click(toggle);
    expect(field().type).toBe("text");
    const hide = screen.getByRole("button", { name: "settings.syncTokenHide" });
    expect(hide).toHaveAttribute("aria-pressed", "true");
  });

  it("saves after a typing pause, not per keystroke", () => {
    vi.useFakeTimers();
    render(<SyncTokenField backendUrl={URL_A} />);
    fireEvent.change(field(), { target: { value: "s3c" } });
    act(() => { vi.advanceTimersByTime(TOKEN_SAVE_DELAY_MS - 100); });
    fireEvent.change(field(), { target: { value: "s3cret " } });
    act(() => { vi.advanceTimersByTime(TOKEN_SAVE_DELAY_MS - 100); });
    expect(getSyncToken()).toBe("");
    act(() => { vi.advanceTimersByTime(200); });
    expect(getSyncToken()).toBe("s3cret");
  });

  it("saves on blur at once", () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    fireEvent.change(field(), { target: { value: "s3cret" } });
    fireEvent.blur(field());
    expect(getSyncToken()).toBe("s3cret");
  });

  it("the clear button removes the token and only shows with one", async () => {
    const user = userEvent.setup();
    setSyncToken("s3cret");
    render(<SyncTokenField backendUrl={URL_A} />);
    expect(field().value).toBe("s3cret");
    await user.click(screen.getByRole("button", { name: "settings.syncTokenClear" }));
    expect(getSyncToken()).toBe("");
    expect(field().value).toBe("");
    expect(field()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "settings.syncTokenClear" })).toBeNull();
  });

  it("shows what the server said: required, rejected, accepted", async () => {
    render(<SyncTokenField backendUrl={URL_A} />);
    expect(screen.queryByRole("status")).toBeNull();

    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer401));
    expect(screen.getByRole("status")).toHaveTextContent("settings.syncTokenRequired");

    act(() => setSyncToken("wrong"));
    expect(screen.queryByRole("status")).toBeNull(); // a new token: nothing known yet
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer401));
    expect(screen.getByRole("status")).toHaveTextContent("settings.syncTokenRejected");
    expect(field()).toHaveAttribute("aria-invalid", "true");

    act(() => setSyncToken("s3cret"));
    await act(() => backendFetch(URL_A, "/api/sync", undefined, answer200));
    expect(screen.getByRole("status")).toHaveTextContent("settings.syncTokenAccepted");
  });
});

describe("TopBar sync status", () => {
  const renderBar = (auth: string) => {
    vi.mocked(useBackendSync).mockReturnValue({ connected: true, syncing: false, outcome: { kind: "failed" }, auth, pullFromBackend: vi.fn() } as never);
    useStore.setState({ backendUrl: URL_A } as never);
    return render(<MemoryRouter><TopBar onMenuClick={() => {}} onSearchClick={() => {}} /></MemoryRouter>);
  };
  afterEach(() => useStore.setState({ backendUrl: null } as never));

  it.each([
    ["rejected", "shell.sync.tokenRejected"],
    ["required", "shell.sync.tokenRequired"],
    ["ok", "shell.sync.connected"],
  ])("auth %s → %s", (auth, label) => {
    renderBar(auth);
    expect(screen.getByRole("status", { name: label })).toBeInTheDocument();
  });
});
