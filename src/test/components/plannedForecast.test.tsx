/**
 * Planned crops on the self-sufficiency page and the food plan (seasonal
 * planning PR 7, §6.1): shown apart from the forecast, as text (never colour
 * alone), with the chart's accessible caption naming the planned series.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { Bed, Garden, Planting } from "@/types/garden";
import { EPOCH, withPlantings } from "@/lib/plantings";
import type { PlannedForecast } from "@/lib/sufficiency";
import { PlannedYieldNote } from "@/components/sufficiency/PlannedYieldNote";
import { SufficiencyDashboard } from "@/components/sufficiency/SufficiencyDashboard";
import { FoodPlan } from "@/components/foodplan/FoodPlan";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const initialState = useStore.getState();
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

let n = 0;
const pl = (plantId: string, cells: string[], fields: Partial<Planting>): Planting => ({ id: `p${++n}`, plantId, cells, status: "growing", updatedAt: EPOCH, ...fields });

function gardenWith(plantings: Planting[]): Garden {
  const bed = withPlantings({ id: "b", name: "Beet", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, plantings);
  return { id: "g", name: "G", season: "2027", createdAt: "2026-01-01", updatedAt: EPOCH, beds: [bed] };
}

function wrap(ui: React.ReactNode) {
  return render(<I18nextProvider i18n={i18n}><MemoryRouter>{ui}</MemoryRouter></I18nextProvider>);
}

const forecast = (season: number, totalKg: number): PlannedForecast => ({ season, totalKg, byPlant: {} });

describe("PlannedYieldNote", () => {
  beforeEach(() => {
    useStore.setState(initialState, true);
    useStore.setState({ unitSystem: "metric" });
  });

  it("names the planned kg per season in text", () => {
    const { container } = wrap(<PlannedYieldNote forecasts={[forecast(2027, 1.24), forecast(2028, 4)]} />);
    const note = container.querySelector("[data-planned-yield]");
    expect(plain(note?.textContent)).toBe("Planned, not yet planted: 1.2 kg in season 2027 · 4 kg in season 2028");
    // The icon is decoration: the sentence carries the meaning.
    expect(note?.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("leaves out seasons without plans and renders nothing when none has any", () => {
    const { container, rerender } = wrap(<PlannedYieldNote forecasts={[forecast(2027, 0), forecast(2028, 2)]} />);
    expect(plain(container.textContent)).toBe("Planned, not yet planted: 2 kg in season 2028");
    rerender(<I18nextProvider i18n={i18n}><MemoryRouter><PlannedYieldNote forecasts={[forecast(2027, 0.01)]} /></MemoryRouter></I18nextProvider>);
    expect(container.querySelector("[data-planned-yield]")).toBeNull();
  });

  it("follows the unit system", () => {
    useStore.setState({ unitSystem: "imperial" });
    const { container } = wrap(<PlannedYieldNote forecasts={[forecast(2027, 1)]} />);
    expect(plain(container.textContent)).toBe("Planned, not yet planted: 2.2 lb in season 2027");
  });
});

describe("planned crops on the pages", () => {
  beforeEach(() => {
    useStore.setState(initialState, true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 2, 15, 10));
    useStore.setState({
      locale: "en",
      unitSystem: "metric",
      lastFrostDate: "2026-05-15",
      gridCellSizeCm: 30,
      locationLat: 48,
      gardens: [gardenWith([
        pl("tomato", ["0-0"], { plantedDate: "2027-03-01", plannedDate: "2027-03-01" }),
        // Two cells of lettuce this season (0,54 kg) and one next season (0,27 kg).
        pl("lettuce", ["1-0", "2-0"], { status: "planned", plannedDate: "2027-04-15" }),
        pl("lettuce", ["3-0"], { status: "planned", plannedDate: "2028-04-15" }),
      ])],
    });
  });
  afterEach(() => vi.useRealTimers());

  it("self-sufficiency: the note under the figures, the planned chart series and the crop row's planned part", () => {
    const { container } = wrap(<SufficiencyDashboard />);
    expect(plain(container.querySelector("[data-planned-yield]")?.textContent)).toBe("Planned, not yet planted: 0.5 kg in season 2027 · 0.3 kg in season 2028");
    // The chart's accessible name says that plans are a series of their own.
    expect(screen.getByRole("slider", { name: /planned but not yet planted are stacked on top/ })).toBeInTheDocument();
    // The hidden data table lists the series by name, not by colour.
    expect(screen.getAllByRole("columnheader", { name: "Planned (not yet planted)" }).length).toBeGreaterThan(0);
  });

  it("crops tab: the row of a crop that grows and is planned again shows \"+ x planned\"", () => {
    const g = useStore.getState().gardens[0];
    const bed = g.beds[0];
    useStore.setState({ gardens: [gardenWith([...bed.plantings, pl("lettuce", ["0-1"], { plantedDate: "2027-03-10", plannedDate: "2027-03-10" })])] });
    wrap(<SufficiencyDashboard />);
    fireEvent.click(screen.getByRole("tab", { name: /By crop/ }));
    const list = screen.getByRole("region", { name: "Yield by plant" });
    const row = within(list).getAllByRole("listitem").find((li) => /Lettuce/.test(li.textContent ?? ""))!;
    expect(row).toBeDefined();
    // Same unit choice as the row's own figures (grams below 1 kg): 0,54 kg of plans.
    expect(plain(row.textContent)).toContain("+540 g planned");
    // The tomato has no plan: no planned part.
    const tomato = within(list).getAllByRole("listitem").find((li) => /Tomato/.test(li.textContent ?? ""))!;
    expect(plain(tomato.textContent)).not.toContain("planned");
  });

  it("crops tab with plans only: the empty state says planned crops show once planted", () => {
    useStore.setState({ gardens: [gardenWith([pl("lettuce", ["1-0"], { status: "planned", plannedDate: "2027-04-15" })])] });
    wrap(<SufficiencyDashboard />);
    fireEvent.click(screen.getByRole("tab", { name: /By crop/ }));
    expect(screen.getByText(/Planned crops show here once you mark them planted/)).toBeInTheDocument();
  });

  it("food plan: the note and \"+ x planned\" on the crop's row, while its forecast stays 0", () => {
    const { container } = wrap(<FoodPlan />);
    expect(plain(container.querySelector("[data-planned-yield]")?.textContent)).toContain("0.5 kg in season 2027");
    const list = screen.getAllByRole("region", { name: "Crop plan" }).at(-1)!;
    const row = within(list).getAllByRole("listitem").find((li) => /Lettuce/.test(li.textContent ?? ""))!;
    expect(row).toBeDefined();
    expect(plain(row.textContent)).toContain("+0.5 kg planned");
    expect(plain(row.textContent)).toMatch(/\d+ kg short/);
  });
});
