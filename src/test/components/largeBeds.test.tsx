import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import plants from "@/data/plants.json";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useStore } from "@/store";

/**
 * Large beds (design plant-counts §9): the bed editor holds a bed above
 * largeBedCells until the user asks for it, and a shared link leaves beds above
 * linkBedCells out with a warning.
 */

const toasts: Array<{ message: string; type: string }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: (message: string, type: string) => toasts.push({ message, type }), confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { BedEditor } = await import("@/components/planner/BedEditor");
const { ImportPage } = await import("@/components/planner/ImportPage");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

beforeAll(() => {
  // jsdom has no matchMedia (BedEditor reads sm / fine pointer).
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => { toasts.length = 0; });

const plantMap = new Map((plants as Plant[]).map((p) => [p.id, p]));
const bedOf = (id: string, width: number, height: number): Bed =>
  ({ id, name: `Bed ${id}`, x: 0, y: 0, width, height, cells: [], plantings: [], environmentType: "outdoor_bed" });

type EditorProps = Parameters<typeof BedEditor>[0];
function renderEditor(bed: Bed) {
  const props = (b: Bed): EditorProps => ({
    gardenId: "g1", bed: b, plantMap, gridCellSizeCm: 30, mode: "inspect", placingPlant: null,
    conflicts: [], conflictMap: new Map(), companionPairs: 0, selectedKey: null, zoom: 1, feedback: null,
    onZoom: vi.fn(), onActivate: vi.fn(), onBack: vi.fn(), onStopMode: vi.fn(), onSelectCell: vi.fn(), onEdit: vi.fn(),
    onAutoFill: vi.fn(), onPathMode: vi.fn(), onClear: vi.fn(), onDuplicate: vi.fn(), onDelete: vi.fn(),
  });
  const ui = (b: Bed) => <I18nextProvider i18n={i18n}><MemoryRouter><BedEditor {...props(b)} /></MemoryRouter></I18nextProvider>;
  const r = render(ui(bed));
  return { ...r, show: (b: Bed) => r.rerender(ui(b)) };
}
const grid = (c: HTMLElement) => c.querySelector("[data-x]");

describe("BedEditor: large beds", () => {
  it("a bed up to 10,000 cells shows its grid at once", () => {
    const { container } = renderEditor(bedOf("small", 4, 4));
    expect(grid(container)).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Show bed" })).toBeNull();
  });

  it("holds a bed above 10,000 cells until asked; another large bed is held again", () => {
    const { container, show } = renderEditor(bedOf("big", 101, 100));
    expect(screen.getByText("This bed has 10,100 cells and may be slow to show. Show it anyway?")).toBeInTheDocument();
    expect(grid(container)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show bed" }));
    expect(screen.queryByRole("button", { name: "Show bed" })).toBeNull();
    expect(grid(container)).not.toBeNull();

    show(bedOf("other", 100, 101));
    expect(screen.getByRole("button", { name: "Show bed" })).toBeInTheDocument();
    expect(grid(container)).toBeNull();
  }, 30_000);
});

describe("ImportPage: beds above the link limit", () => {
  it("leaves the oversize bed out and warns once", () => {
    const template = {
      v: 1, name: "Shared",
      beds: [
        { name: "Huge", w: 1e7, h: 0, env: "outdoor_bed", cells: [] },
        { name: "Fine", w: 4, h: 2, env: "outdoor_bed", cells: [[0, 0, "carrot"]] },
      ],
    };
    const token = btoa(JSON.stringify(template));
    const before = useStore.getState().gardens.length;
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={[`/import?t=${encodeURIComponent(token)}`]}><ImportPage /></MemoryRouter>
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add as new garden" }));
    const gardens = useStore.getState().gardens;
    expect(gardens).toHaveLength(before + 1);
    expect(gardens[gardens.length - 1].beds.map((b) => b.name)).toEqual(["Fine"]);
    expect(toasts.filter((t) => t.type === "warning")).toEqual([
      { message: "1 bed was left out: a shared bed may have at most 10,000 cells.", type: "warning" },
    ]);
  });
});
