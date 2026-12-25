import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import type { ReactNode } from "react";
import { useStore } from "@/store";
import type { ImportResult } from "@/lib/dataImport";
import { en, i18n, seedGarden, stubBrowser } from "./siteTestUtils";

/**
 * exportAllData / importAllData are async since the backup carries the
 * aerial images (docs/design/property-map.md §14): every caller toasts
 * success only once the promise resolved, and an error when it rejects.
 */

const toasts: Array<{ message: string; type: string }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string) => toasts.push({ message, type }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const calls = vi.hoisted(() => ({
  exportAllData: vi.fn<() => Promise<{ media: number; missing: number }>>(),
  importAllData: vi.fn<(...args: unknown[]) => Promise<ImportResult>>(),
}));
vi.mock("@/lib/dataExport", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/dataExport")>()), exportAllData: calls.exportAllData }));
vi.mock("@/lib/dataImport", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/dataImport")>()), importAllData: calls.importAllData }));

const store = vi.hoisted(() => ({
  keys: [] as string[],
  getPhoto: vi.fn(async (_ref: string) => new Blob(["0123456789"])),
}));
vi.mock("@/lib/photoStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/photoStore")>()),
  listPhotoKeys: async () => store.keys,
  getPhoto: store.getPhoto,
}));

const { BackupHint } = await import("@/components/dashboard/BackupHint");
const { CommandPalette } = await import("@/components/layout/CommandPalette");
const { DataManagement } = await import("@/components/settings/DataManagement");
const { OnboardingWizard } = await import("@/components/dashboard/OnboardingWizard");

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const wrap = (ui: ReactNode) => render(<I18nextProvider i18n={i18n}><MemoryRouter>{ui}</MemoryRouter></I18nextProvider>);
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
const types = () => toasts.map((t) => t.type);

const okResult = (over: Partial<ImportResult["stats"]> = {}): ImportResult => ({
  success: true,
  stats: { gardens: 1, media: 0, mediaExisting: 0, mediaSkipped: 0, ...over } as ImportResult["stats"],
});

beforeEach(() => {
  stubBrowser();
  toasts.length = 0;
  calls.exportAllData.mockReset();
  calls.importAllData.mockReset();
  localStorage.clear();
  seedGarden();
  // Old enough to be worth a backup on "Heute".
  useStore.setState({ gardens: useStore.getState().gardens.map((g) => ({ ...g, createdAt: "2025-01-01T00:00:00.000Z" })), lastBackupDate: null });
});

describe("export callers", () => {
  const cases: Array<[string, () => Promise<void>]> = [
    ["BackupHint", async () => {
      wrap(<BackupHint now={new Date("2026-12-25T12:00:00Z")} />);
      await userEvent.click(screen.getByRole("button", { name: en.dashboard.backup.action }));
    }],
    ["DataManagement", async () => {
      wrap(<DataManagement />);
      await userEvent.click(screen.getByRole("button", { name: new RegExp(en.dataManagement.exportAll) }));
    }],
    ["CommandPalette", async () => {
      wrap(<CommandPalette open onClose={() => {}} />);
      await userEvent.click(await screen.findByText(en.shell.command.backup));
    }],
  ];

  for (const [name, run] of cases) {
    it(`${name}: the success toast waits for the export; a rejection shows the error`, async () => {
      const d = deferred<{ media: number; missing: number }>();
      calls.exportAllData.mockReturnValueOnce(d.promise);
      await run();
      expect(calls.exportAllData).toHaveBeenCalledTimes(1);
      await flush();
      expect(toasts).toEqual([]);
      d.resolve({ media: 1, missing: 0 });
      await flush();
      expect(toasts).toEqual([{ message: en.dataManagement.exportSuccess, type: "success" }]);

      cleanup();
      toasts.length = 0;
      calls.exportAllData.mockImplementationOnce(() => Promise.reject(new Error("quota")));
      await run();
      await flush();
      expect(toasts).toContainEqual({ message: en.dataManagement.exportError, type: "error" });
      expect(types()).not.toContain("success");
    });
  }
});

const backupFile = () => new File([JSON.stringify({ app: "gardener", version: 2, exportDate: "", data: { gardens: [] } })], "backup.json", { type: "application/json" });

describe("DataManagement size line", () => {
  it("takes the image size from the record and reads only the thumbnail's blob", async () => {
    const gid = useStore.getState().gardens[0].id;
    useStore.getState().setSiteImage(gid, {
      ref: "photo:site-aaaaaaaa11", sourceHash: "s".repeat(21), processing: 1, mime: "image/jpeg", bytes: 2_000_000,
      widthPx: 3000, heightPx: 2000, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 0.85,
    });
    store.keys = ["site-aaaaaaaa11", "site-aaaaaaaa11-t", "1abc-1"];
    store.getPhoto.mockClear();
    wrap(<DataManagement />);
    await flush();
    await flush();
    const line = document.querySelector("[data-backup-media]")!;
    expect(line).toHaveTextContent("1");
    expect(store.getPhoto.mock.calls.map(([ref]) => ref)).toEqual(["photo:site-aaaaaaaa11-t"]);
    // An edit elsewhere in the garden does not ask IndexedDB again.
    act(() => { useStore.getState().updateBed(gid, useStore.getState().gardens[0].beds[0].id, { name: "Renamed" }); });
    expect(useStore.getState().gardens[0].beds[0].name).toBe("Renamed");
    await flush();
    expect(store.getPhoto).toHaveBeenCalledTimes(1);
  });
});

describe("BackupHint", () => {
  it("a second tap while the export runs starts no second download", async () => {
    const d = deferred<{ media: number; missing: number }>();
    calls.exportAllData.mockReturnValueOnce(d.promise);
    wrap(<BackupHint now={new Date("2026-12-25T12:00:00Z")} />);
    const button = screen.getByRole("button", { name: en.dashboard.backup.action });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(calls.exportAllData).toHaveBeenCalledTimes(1);
    d.resolve({ media: 0, missing: 0 });
    await flush();
  });
});

describe("import callers", () => {
  it("DataManagement: success after the import resolved, a warning for skipped images, an error on rejection", async () => {
    wrap(<DataManagement />);
    const d = deferred<ImportResult>();
    calls.importAllData.mockReturnValueOnce(d.promise);
    fireEvent.change(screen.getByLabelText(en.dataManagement.importBackup), { target: { files: [backupFile()] } });
    await userEvent.click(await screen.findByRole("button", { name: new RegExp(en.dataManagement.overwriteTitle) }));
    await flush();
    expect(calls.importAllData).toHaveBeenCalledTimes(1);
    expect(toasts).toEqual([]);
    d.resolve(okResult({ media: 2, mediaSkipped: 1 }));
    await flush();
    expect(types()).toEqual(["success", "warning"]);
    expect(toasts[1].message).toBe(en.dataManagement.mediaSkipped_one.replace("{{count}}", "1"));

    toasts.length = 0;
    calls.importAllData.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    fireEvent.change(screen.getByLabelText(en.dataManagement.importBackup), { target: { files: [backupFile()] } });
    await userEvent.click(await screen.findByRole("button", { name: new RegExp(en.dataManagement.overwriteTitle) }));
    await flush();
    expect(toasts).toEqual([{ message: en.dataManagement.importError, type: "error" }]);
  });

  it("OnboardingWizard: the restore completes only after the import resolved", async () => {
    useStore.setState({ gardens: [] });
    const done = vi.fn();
    wrap(<OnboardingWizard onComplete={done} />);
    const d = deferred<ImportResult>();
    calls.importAllData.mockReturnValueOnce(d.promise);
    await userEvent.click(screen.getByRole("button", { name: en.onboarding.getStarted }));
    await userEvent.click(screen.getByRole("button", { name: en.onboarding.skip }));
    await userEvent.click(screen.getByRole("button", { name: en.onboarding.next }));
    await userEvent.click(screen.getByRole("radio", { name: new RegExp(en.onboarding.modeImport) }));
    fireEvent.change(screen.getByLabelText(en.onboarding.chooseBackup, { selector: "input" }), { target: { files: [backupFile()] } });
    await flush();
    expect(calls.importAllData).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
    d.resolve(okResult({ mediaSkipped: 2 }));
    await flush();
    expect(toasts).toContainEqual({ message: en.dataManagement.importSuccess, type: "success" });
    expect(toasts).toContainEqual({ message: en.dataManagement.mediaSkipped_other.replace("{{count}}", "2"), type: "warning" });
    expect(done).toHaveBeenCalledTimes(1);
  });
});
