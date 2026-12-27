import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import { withPlantings } from "@/lib/plantings";
import { useStore } from "@/store";
import { BedCropList } from "@/components/planner/BedCropList";
import { PlantDetail } from "@/components/plants/PlantDetail";
import { EndSeasonDialog } from "@/components/planner/EndSeasonDialog";
import { PlantInfoPanel } from "@/components/planner/PlantInfoPanel";

/** Bedding flowers (lib/season isHarvested) show no harvest anywhere; cut flowers keep it. */

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const wrap = (ui: ReactNode) => <I18nextProvider i18n={i18n}><MemoryRouter>{ui}</MemoryRouter></I18nextProvider>;

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));
const P = (id: string) => plantMap.get(id)!;
const name = (id: string) => en.plants.catalog[id]?.name ?? id;
const year = new Date().getFullYear();

const growing = (id: string, key: string): Planting => ({ id: `pl-${id}`, plantId: id, cells: [key], status: "growing", plantedDate: `${year}-05-20`, updatedAt: `${year}-05-20T00:00:00.000Z` });
const bed: Bed = withPlantings(
  { id: "b1", name: "Border", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed", plantings: [], cells: [] },
  [growing("petunia", "0-0"), growing("zinnia", "1-0")],
);
const garden: Garden = { id: "g1", name: "Home", season: String(year), createdAt: `${year}-01-01T00:00:00.000Z`, updatedAt: `${year}-01-01T00:00:00.000Z`, beds: [bed] };

beforeEach(() => {
  useStore.setState({ locale: "en", gardens: [garden], activeGardenId: "g1", harvests: [], seeds: [], lastFrostDate: `${year}-05-15`, locationLat: 0, locationLon: 0, locationName: "" });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
});
afterEach(() => vi.unstubAllGlobals());

describe("bedding flowers", () => {
  it("the bed's crop list gives a zinnia a harvest status, a petunia none", () => {
    render(wrap(<BedCropList bed={bed} plantMap={plantMap} getPlantName={name} onSelectCell={() => {}} />));
    const row = (plant: string) => screen.getByText(plant).closest("button")!;
    expect(row("Zinnia").textContent).toMatch(/harvest/i);
    expect(row("Petunia").textContent).not.toMatch(/harvest/i);
  });

  it("the plant page of a petunia has no harvest phase, no harvest row and says 'Flowers after'", () => {
    render(wrap(<PlantDetail plant={P("petunia")} onBack={() => {}} onSelectPlant={() => {}} />));
    expect(screen.getByText("Flowers after")).toBeTruthy();
    expect(screen.queryByText("Ready to harvest after")).toBeNull();
    expect(screen.queryByText("Your harvests")).toBeNull();
    expect(screen.queryByRole("button", { name: "Log harvest" })).toBeNull();
    expect(screen.queryByText("Harvest", { selector: "li span" })).toBeNull();
  });

  it("the plant page of a zinnia keeps them", () => {
    render(wrap(<PlantDetail plant={P("zinnia")} onBack={() => {}} onSelectPlant={() => {}} />));
    expect(screen.getByText("Ready to harvest after")).toBeTruthy();
    expect(screen.getByText("Your harvests")).toBeTruthy();
    expect(screen.getAllByText("Harvest", { selector: "li span" }).length).toBeGreaterThan(0);
  });

  it("the planner's info panel says 'Flowers after' for a petunia", () => {
    const { unmount } = render(wrap(<PlantInfoPanel plant={P("petunia")} />));
    expect(screen.getByText("Flowers after")).toBeTruthy();
    unmount();
    render(wrap(<PlantInfoPanel plant={P("zinnia")} />));
    expect(screen.getByText("Ready to harvest after")).toBeTruthy();
  });

  it.each([
    ["while they bloom", new Date(year, 7, 15), "in the bed until", "harvest open until"],
    ["after the frost", new Date(year, 11, 31), "season over", "harvest over"],
  ])("ending the season words a petunia neutrally %s", (_label, today, petunia, zinnia) => {
    const ctx = { lastFrostDate: `${year}-05-15`, locationLat: 0, plantMap, today, gardenCreatedAt: garden.createdAt };
    render(wrap(<EndSeasonDialog garden={garden} ctx={ctx} onClose={() => {}} onConfirm={() => {}} onTurnIntoPlan={() => null} />));
    const reason = (crop: string) => {
      const box = within(screen.getByRole("dialog")).getByRole("checkbox", { name: `Clear ${crop}` });
      return document.getElementById(box.getAttribute("aria-describedby")!)!.textContent;
    };
    expect(reason("Petunia")).toContain(petunia);
    expect(reason("Zinnia")).toContain(zinnia);
  });
});
