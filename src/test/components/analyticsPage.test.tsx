/**
 * Season review page (design §6.3): season switch, text equivalents for every
 * chart (the numbers are text, the tables have headers), empty states.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { HarvestEntry } from "@/types/harvest";
import { EPOCH, withPlantings } from "@/lib/plantings";
import { AnalyticsPage } from "@/components/analytics/AnalyticsPage";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const initialState = useStore.getState();
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

let n = 0;
const pl = (plantId: string, cells: string[], fields: Partial<Planting>): Planting => ({ id: `p${++n}`, plantId, cells, status: "cleared", updatedAt: EPOCH, ...fields });

function gardenWith(plantings: Planting[]): Garden {
  const bed = withPlantings({ id: "b", name: "Long bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, plantings);
  return { id: "g", name: "G", season: "2026", createdAt: "2024-01-01", updatedAt: EPOCH, beds: [bed] };
}
const harvest = (plantId: string, date: string, weightGrams: number, extra: Partial<HarvestEntry> = {}): HarvestEntry =>
  ({ id: `h${++n}`, gardenId: "g", bedId: "b", plantId, date, weightGrams, ...extra });

function wrap() {
  return render(<I18nextProvider i18n={i18n}><MemoryRouter><AnalyticsPage /></MemoryRouter></I18nextProvider>);
}

describe("AnalyticsPage", () => {
  beforeEach(() => {
    useStore.setState(initialState, true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 1, 10));
    useStore.setState({ locale: "en", unitSystem: "metric", lastFrostDate: "2026-05-15", gridCellSizeCm: 30, locationLat: 48 });
  });
  afterEach(() => vi.useRealTimers());

  it("without any season: an empty state with a way to the planner", () => {
    useStore.setState({ gardens: [] });
    wrap();
    expect(screen.getByRole("heading", { level: 1, name: "Season review" })).toBeInTheDocument();
    expect(screen.getByText("No season to review yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open planner" })).toBeInTheDocument();
  });

  describe("with two seasons", () => {
    beforeEach(() => {
      useStore.setState({
        gardens: [gardenWith([
          // 2 cells of lettuce each year: 0.54 kg forecast, 0.18 m².
          pl("lettuce", ["0-0", "1-0"], { plantedDate: "2025-04-01", plannedDate: "2025-04-01", clearedDate: "2025-06-01" }),
          pl("lettuce", ["0-0", "1-0"], { plantedDate: "2026-04-10", plannedDate: "2026-04-01", clearedDate: "2026-06-01" }),
          // A skipped plan in 2026.
          pl("carrot", ["2-0"], { plannedDate: "2026-04-01", clearedDate: "2026-04-20" }),
        ])],
        harvests: [harvest("lettuce", "2025-05-10", 360), harvest("lettuce", "2026-05-10", 720)],
      });
    });

    it("opens today's season with the recorded and forecast figures as text", () => {
      const { container } = wrap();
      expect(screen.getByRole("combobox", { name: "Season" })).toHaveValue("2026");
      expect(screen.getByText("Recorded in season 2026")).toBeInTheDocument();
      const text = plain(container.textContent);
      expect(text).toContain("720 g");
      expect(text).toContain("540 g");
      // kg per m² in text: 0.72 kg ÷ 0.18 m².
      expect(text).toContain("4 kg/m²");
      // Bed use and adherence key figures.
      expect(text).toContain("Planted on time");
      expect(text).toContain("The season is still running");
    });

    it("per crop and per bed: forecast and recorded as labelled text next to the bars", () => {
      wrap();
      const crops = screen.getByRole("list", { name: "Forecast and harvest per crop" });
      const row = within(crops).getAllByRole("listitem").find((li) => /Lettuce/.test(li.textContent ?? ""))!;
      expect(plain(row.textContent)).toMatch(/Forecast540 g/);
      expect(plain(row.textContent)).toMatch(/Recorded720 g/);
      expect(plain(row.textContent)).toContain("1 harvest");
      const beds = screen.getByRole("list", { name: "Forecast and harvest per bed" });
      expect(within(beds).getByRole("heading", { name: "Long bed" })).toBeInTheDocument();
    });

    it("bed use has an accessible table with a caption; adherence counts in text", () => {
      wrap();
      expect(screen.getByRole("table", { name: /Bed use per month in season 2026, .* on average/ })).toBeInTheDocument();
      expect(screen.getByRole("rowheader", { name: "May 2026" })).toBeInTheDocument();
      expect(screen.getByText("2 plans this season")).toBeInTheDocument();
      expect(screen.getByText("Planted later")).toBeInTheDocument();
      expect(screen.getByText("Skipped")).toBeInTheDocument();
      expect(screen.getByText("Planted 9 days later than planned on average.")).toBeInTheDocument();
    });

    it("ranking table with column and row headers", () => {
      wrap();
      const table = screen.getByRole("table", { name: "Crops by average harvest per area" });
      const headers = within(table).getAllByRole("columnheader").map((th) => th.textContent);
      expect(headers).toEqual(["Rank", "Crop", "Average per area", "Best season", "Latest", "Seasons"]);
      const row = within(table).getByRole("rowheader", { name: /Lettuce/ });
      expect(row).toBeInTheDocument();
      // The running season is shown as "so far" and takes no part in the change (one finished season: no badge).
      const text = plain(within(table).getAllByRole("row")[1].textContent);
      expect(text).toContain("2025: 2 kg/m²");
      expect(text).toContain("2026: 4 kg/m² so far");
      expect(text).not.toMatch(/more|less/);
    });

    it("once both seasons are over, the change is a text badge", () => {
      vi.setSystemTime(new Date(2027, 1, 1, 10));
      wrap();
      const table = screen.getByRole("table", { name: "Crops by average harvest per area" });
      const text = plain(within(table).getAllByRole("row")[1].textContent);
      expect(text).toContain("2026: 4 kg/m²");
      expect(text).toContain("2 kg/m² more");
      expect(text).not.toContain("so far");
    });

    it("months not begun yet are marked as planned in the bed-use table", () => {
      wrap();
      expect(screen.getByRole("rowheader", { name: "December 2026 (planned)" })).toBeInTheDocument();
      expect(screen.getByRole("rowheader", { name: "October 2026" })).toBeInTheDocument();
    });

    it("switching the season shows that season's figures", () => {
      wrap();
      fireEvent.change(screen.getByRole("combobox", { name: "Season" }), { target: { value: "2025" } });
      expect(screen.getByText("Recorded in season 2025")).toBeInTheDocument();
      expect(screen.queryByText("The season is still running: more harvests will follow.")).toBeNull();
      expect(screen.getByText("67% of the forecast")).toBeInTheDocument();
      expect(screen.getByRole("table", { name: /season 2025/ })).toBeInTheDocument();
    });
  });

  it("a season without harvests: the crop card offers to log one; one season explains the ranking", () => {
    useStore.setState({
      gardens: [gardenWith([pl("lettuce", ["0-0"], { status: "growing", plantedDate: "2026-04-01", plannedDate: "2026-04-01", clearedDate: undefined })])],
      harvests: [],
    });
    wrap();
    expect(screen.getByText("No harvests this season yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Log harvest" })).toBeInTheDocument();
    expect(screen.getByText("A ranking needs harvests from at least two seasons. So far 0 seasons count.")).toBeInTheDocument();
  });

  it("follows the unit system", () => {
    useStore.setState({
      unitSystem: "imperial",
      gardens: [gardenWith([pl("lettuce", ["0-0", "1-0"], { plantedDate: "2026-04-01", plannedDate: "2026-04-01", clearedDate: "2026-06-01" })])],
      harvests: [harvest("lettuce", "2026-05-10", 720)],
    });
    const { container } = wrap();
    expect(plain(container.textContent)).toContain("lb/sq ft");
    expect(plain(container.textContent)).not.toContain("kg/m²");
  });
});
