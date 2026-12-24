import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SeasonTimeline } from "@/components/calendar/SeasonTimeline";
import { useStore } from "@/store";
import type { Bed, Garden, Planting } from "@/types/garden";
import { EPOCH, withPlantings } from "@/lib/plantings";

const initialState = useStore.getState();

function gardenWith(plantId: string, plantedDate: string): Garden {
  return {
    id: "g", name: "G", season: "2026", createdAt: "2026-01-01", updatedAt: "2026-01-01",
    beds: [{ id: "b", name: "Beet", x: 0, y: 0, width: 2, height: 2, environmentType: "outdoor_bed", cells: [{ cellX: 0, cellY: 0, plantId, plantedDate }] }],
  } as Garden;
}

/** The crop's row in the mobile "Jetzt dran" list (plant names fall back to the id without translations), or null. */
function nowDueRow(plantId: string): HTMLElement | null {
  const section = screen.getByRole("heading", { name: /^calendar\.nowDue/ }).closest("section")!;
  return within(section).queryByText(plantId)?.closest("li") ?? null;
}

beforeEach(() => {
  useStore.setState(initialState, true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SeasonTimeline agenda", () => {
  // Last frost 30 Apr: estimated first frost 27 Sep.
  function renderOn(day: Date, plantId: string, plantedDate: string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day);
    useStore.setState({ gardens: [gardenWith(plantId, plantedDate)], lastFrostDate: "2026-04-30" });
    return render(<MemoryRouter><SeasonTimeline /></MemoryRouter>);
  }

  it("lists a frost-cut tomato until its end, then a week as late", () => {
    renderOn(new Date(2026, 8, 27, 10), "tomato", "2026-06-01");
    expect(nowDueRow("tomato")).not.toBeNull();
    expect(within(nowDueRow("tomato")!).queryByText("dashboard.harvestSoon")).toBeNull();
  });

  it("marks the frost-cut tomato late within the week after the frost", () => {
    renderOn(new Date(2026, 9, 4, 10), "tomato", "2026-06-01");
    expect(within(nowDueRow("tomato")!).getByText("dashboard.harvestSoon")).toBeInTheDocument();
  });

  it("drops the frost-cut tomato after that week (a one-off harvest would stay three weeks)", () => {
    renderOn(new Date(2026, 9, 5, 10), "tomato", "2026-06-01");
    expect(nowDueRow("tomato")).toBeNull();
  });

  it("keeps the three weeks' grace for a one-off harvest", () => {
    // Carrot sown 1 Jun: 60–80 days, own end 20 Aug; still listed (late) on 4 Sep.
    renderOn(new Date(2026, 8, 4, 10), "carrot", "2026-06-01");
    expect(within(nowDueRow("carrot")!).getByText("dashboard.harvestSoon")).toBeInTheDocument();
  });
});

describe("SeasonTimeline past years (from history)", () => {
  const pl = (id: string, plantId: string, fields: Partial<Planting>): Planting => ({ id, plantId, cells: ["0-0"], status: "cleared", updatedAt: EPOCH, ...fields });

  function renderWithHistory() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 1, 10));
    const bed = withPlantings({ id: "b", name: "Beet", x: 0, y: 0, width: 2, height: 2, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, [
      pl("old", "tomato", { plantedDate: "2025-05-20", plannedDate: "2025-05-20", clearedDate: "2025-09-30" }),
      pl("skip", "pea", { plannedDate: "2025-04-01", clearedDate: "2025-04-10" }), // a skipped plan: never in the bed
      pl("now", "lettuce", { status: "growing", cells: ["1-0"], plantedDate: "2026-04-20", plannedDate: "2026-04-20" }),
    ]);
    const garden = { id: "g", name: "G", season: "2026", createdAt: "2024-01-01", updatedAt: EPOCH, beds: [bed] } as Garden;
    useStore.setState({ gardens: [garden], lastFrostDate: "2026-04-30" });
    return render(<MemoryRouter><SeasonTimeline /></MemoryRouter>);
  }

  it("offers this year and the past years with history, and shows a past year's crops from cleared plantings", () => {
    renderWithHistory();
    // Mobile and desktop each have the year select (one is hidden by CSS).
    const select = screen.getAllByRole("combobox", { name: "calendar.yearSelect" })[0] as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["2026", "2025"]);
    expect(select.value).toBe("2026");
    // This year: the growing lettuce, not last year's tomato.
    expect(screen.getByRole("img", { name: /^lettuce:/ })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /^tomato:/ })).toBeNull();

    fireEvent.change(select, { target: { value: "2025" } });

    // Desktop Gantt: the tomato's days in the bed, planting and harvest; no today line in a past year.
    const row = screen.getByRole("img", { name: /^tomato:/ });
    expect(row.getAttribute("aria-label")).toMatch(/^tomato: calendar\.inBedRange, plants\.details\.transplant: .+, plants\.details\.harvest: .+$/);
    expect(screen.queryByRole("img", { name: /^lettuce:/ })).toBeNull();
    expect(screen.queryByRole("img", { name: /^pea:/ })).toBeNull();
    expect(screen.queryByText("calendar.today")).toBeNull();
    expect(screen.getByText("calendar.pastDesc")).toBeInTheDocument();
    // Mobile: the agenda gives way to a list of that year's crops.
    const section = screen.getByRole("heading", { name: "calendar.pastYear · 1" }).closest("section")!;
    expect(within(section).getByText("tomato")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /^calendar\.nowDue/ })).toBeNull();
  });
});

describe("SeasonTimeline past years: successions", () => {
  it("keeps two lettuce successions in one bed apart: one segment each, in the label and the mobile list", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 1, 10));
    const pl = (id: string, planted: string, clearedDate: string): Planting =>
      ({ id, plantId: "lettuce", cells: ["0-0"], status: "cleared", plantedDate: planted, plannedDate: planted, clearedDate, updatedAt: EPOCH });
    const bed = withPlantings({ id: "b", name: "Beet", x: 0, y: 0, width: 2, height: 2, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, [
      pl("l1", "2025-04-10", "2025-06-05"),
      pl("l2", "2025-07-15", "2025-09-10"),
    ]);
    useStore.setState({ gardens: [{ id: "g", name: "G", season: "2026", createdAt: "2024-01-01", updatedAt: EPOCH, beds: [bed] } as Garden], lastFrostDate: "2026-04-30" });
    render(<MemoryRouter><SeasonTimeline /></MemoryRouter>);
    fireEvent.change(screen.getAllByRole("combobox", { name: "calendar.yearSelect" })[0], { target: { value: "2025" } });

    // One row for the crop in the bed, two segments: the gap between the successions is not drawn as "in the bed".
    const row = screen.getByRole("img", { name: /^lettuce:/ });
    const segments = row.getAttribute("aria-label")!.replace(/^lettuce: /, "").split("; ");
    expect(segments).toHaveLength(2);
    for (const seg of segments) expect(seg).toMatch(/^calendar\.inBedRange, plants\.details\.\w+: .+, plants\.details\.harvest: .+$/);
    // Two neutral bands, one per planting.
    expect(row.querySelectorAll(".bg-gray-200")).toHaveLength(2);

    const section = screen.getByRole("heading", { name: "calendar.pastYear · 1" }).closest("section")!;
    const item = within(section).getByText("lettuce").closest("li")!;
    expect(within(item).getAllByText("calendar.inBedRange")).toHaveLength(2);
  });
});
