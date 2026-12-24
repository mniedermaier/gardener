import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SeasonTimeline } from "@/components/calendar/SeasonTimeline";
import { useStore } from "@/store";
import type { Garden } from "@/types/garden";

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
