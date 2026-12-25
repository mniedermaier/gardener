import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { SiteLayer, SiteObject } from "@/types/garden";

/**
 * "Duplicate garden" with a property map (docs/design/property-map.md §3.4):
 * when the copied map would cross the 1 MB total of all maps, the planner
 * asks first and copies the garden without its map.
 */

type ConfirmCall = { message: string; options?: { confirmLabel?: string; danger?: boolean } };
const toasts: Array<{ message: string; type: string }> = [];
const confirms: ConfirmCall[] = [];
let confirmAnswer = true;
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string) => toasts.push({ message, type }),
    confirm: (message: string, options?: ConfirmCall["options"]) => { confirms.push({ message, options }); return Promise.resolve(confirmAnswer); },
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { GardenPlanner } = await import("@/components/planner/GardenPlanner");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

let gid = "";

const notePot = (id: string): SiteObject =>
  ({ id, kind: "pot", x: 0, y: 0, rotationDeg: 0, z: 300, diameterCm: 40, notes: "x".repeat(2000), updatedAt: "2026-01-01T00:00:00.000Z" });

/** Four other gardens whose maps take the 1 MB of all maps together. */
function fillTotal() {
  const s = useStore.getState();
  for (let i = 0; i < 4; i++) {
    const other = s.addGarden(`Other ${i}`);
    s.initSite(other);
  }
  useStore.setState({
    gardens: useStore.getState().gardens.map((g) =>
      g.id === gid || !g.site ? g : { ...g, site: { ...g.site, objects: Array.from({ length: 125 }, (_, j) => notePot(`${g.id}-${j}`)) } as SiteLayer },
    ),
    activeGardenId: gid,
  });
}

async function duplicate() {
  render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/planner"]}>
        <GardenPlanner />
      </MemoryRouter>
    </I18nextProvider>,
  );
  // One garden: an icon button named "Garden actions"; several: the visible label "Garden".
  const trigger = screen.queryByRole("button", { name: en.planner.gardenMenu }) ?? screen.getByRole("button", { name: en.planner.gardenMenuLabel });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: en.planner.duplicateGarden }));
  await act(async () => {});
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  toasts.length = 0;
  confirms.length = 0;
  confirmAnswer = true;
  useStore.setState({ gardens: [], seasonArchives: [], syncEpoch: 0, customPlants: [], locale: "en", gridCellSizeCm: 30 });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "Bed A", x: 0, y: 0, width: 4, height: 1, environmentType: "outdoor_bed" });
  s.initSite(gid);
});

describe("Duplicate garden with a map", () => {
  it("with room left: no question, the map is copied, the usual toast", async () => {
    await duplicate();
    expect(confirms).toEqual([]);
    const gardens = useStore.getState().gardens;
    expect(gardens).toHaveLength(2);
    expect(gardens[1].site!.objects).toHaveLength(1);
    expect(toasts).toEqual([{ message: en.planner.gardenDuplicated, type: "success" }]);
  });

  it("at the total cap: asks first; cancel creates nothing", async () => {
    fillTotal();
    confirmAnswer = false;
    const count = useStore.getState().gardens.length;
    await duplicate();
    expect(confirms).toEqual([{ message: en.site.duplicateWithoutMap, options: { confirmLabel: en.site.duplicateWithoutMapAction, danger: false } }]);
    expect(useStore.getState().gardens).toHaveLength(count);
    expect(toasts).toEqual([]);
  });

  it("at the total cap: confirming copies the garden without its map", async () => {
    fillTotal();
    const count = useStore.getState().gardens.length;
    await duplicate();
    expect(confirms).toHaveLength(1);
    const gardens = useStore.getState().gardens;
    expect(gardens).toHaveLength(count + 1);
    expect(gardens.at(-1)!.name).toBe("G (copy)");
    expect(gardens.at(-1)).not.toHaveProperty("site");
    expect(toasts).toEqual([{ message: "Garden duplicated without its map", type: "info" }]);
  });

  it("a garden without a map is duplicated as before", async () => {
    useStore.setState({ gardens: useStore.getState().gardens.map(({ site: _s, ...g }) => { void _s; return g; }) });
    fillTotal();
    await duplicate();
    expect(confirms).toEqual([]);
    expect(toasts).toEqual([{ message: en.planner.gardenDuplicated, type: "success" }]);
  });

  it("a map from a newer build: no size-limit question; the copy has no map and the toast says so", async () => {
    useStore.setState({ gardens: useStore.getState().gardens.map((g) => ({ ...g, site: { version: 2, objects: "opaque", updatedAt: "2026-01-01T00:00:00.000Z" } as unknown as SiteLayer })) });
    await duplicate();
    expect(confirms).toEqual([]);
    const gardens = useStore.getState().gardens;
    expect(gardens).toHaveLength(2);
    expect(gardens[1]).not.toHaveProperty("site");
    expect(toasts).toEqual([{ message: en.site.gardenDuplicatedWithoutMap, type: "info" }]);
  });
});
