/**
 * A snapshot the server refuses with 413 (backend BODY_LIMITS.sync) is its own
 * sync outcome: the top bar names it and a toast says why, once.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { ToastProvider } from "@/components/ui/Toast";
import type { SyncOutcome } from "@/hooks/useBackendSync";

const sync = vi.hoisted(() => ({ outcome: { kind: "idle" } as SyncOutcome }));
vi.mock("@/hooks/useBackendSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useBackendSync")>()),
  useBackendSync: () => ({ connected: true, syncing: false, auth: "ok", outcome: sync.outcome, pullFromBackend: vi.fn() }),
}));

const { canRetryPush, failedPush } = await import("@/hooks/useBackendSync");
const { TopBar } = await import("@/components/layout/TopBar");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const ui = () => (
  <I18nextProvider i18n={i18n}>
    <ToastProvider>
      <MemoryRouter><TopBar onMenuClick={() => {}} onSearchClick={() => {}} /></MemoryRouter>
    </ToastProvider>
  </I18nextProvider>
);

describe("a snapshot too large for the server", () => {
  beforeEach(() => {
    useStore.setState({ backendUrl: "http://backend.test" });
    sync.outcome = { kind: "idle" };
  });

  it("413 maps to its own outcome; other errors stay a plain failure", () => {
    expect(failedPush(413)).toEqual({ kind: "failed", reason: "too-large" });
    expect(failedPush(500)).toEqual({ kind: "failed" });
    expect(failedPush(429)).toEqual({ kind: "failed" });
  });

  it("after a 413 only a smaller snapshot is sent again", () => {
    expect(canRetryPush(5_000_000, null)).toBe(true);
    expect(canRetryPush(5_000_000, 5_000_000)).toBe(false);
    expect(canRetryPush(5_000_001, 5_000_000)).toBe(false);
    expect(canRetryPush(4_999_999, 5_000_000)).toBe(true);
  });

  it("the top bar names it and a toast explains it once, not on every failed retry", () => {
    const view = render(ui());
    expect(screen.queryByText(en.shell.sync.tooLargeToast)).toBeNull();

    sync.outcome = { kind: "failed", reason: "too-large" };
    view.rerender(ui());
    expect(screen.getByRole("status", { name: en.shell.sync.tooLarge })).toBeTruthy();
    expect(screen.getAllByText(en.shell.sync.tooLargeToast)).toHaveLength(1);

    // The next edit is refused again: a new outcome object, no second toast.
    sync.outcome = { kind: "failed", reason: "too-large" };
    act(() => view.rerender(ui()));
    expect(screen.getAllByText(en.shell.sync.tooLargeToast)).toHaveLength(1);
  });

  it("a plain failure keeps the generic label and no toast", () => {
    sync.outcome = { kind: "failed" };
    render(ui());
    expect(screen.getByRole("status", { name: en.shell.sync.failed })).toBeTruthy();
    expect(screen.queryByText(en.shell.sync.tooLargeToast)).toBeNull();
  });
});
