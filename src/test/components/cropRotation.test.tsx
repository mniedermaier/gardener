/**
 * Crop rotation across seasons and the bed timeline (seasonal planning PR 5):
 * CropRotation on history and plans (north and south of the equator, on-track
 * and conflict, the planner link) and BedTimeline's list semantics and labels.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { OccupancyCtx } from "@/lib/occupancy";
import { EPOCH, withPlantings } from "@/lib/plantings";
import { CropRotation } from "@/components/planner/CropRotation";
import { BedTimeline } from "@/components/planner/BedTimeline";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const D = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

let n = 0;
const pl = (plantId: string, cells: string[], fields: Partial<Planting>): Planting =>
  ({ id: `p${++n}`, plantId, cells, status: "growing", updatedAt: EPOCH, ...fields });
const cleared = (plantId: string, cells: string[], planted: string, clearedDate: string) =>
  pl(plantId, cells, { status: "cleared", plantedDate: planted, plannedDate: planted, clearedDate });
const growing = (plantId: string, cells: string[], planted: string) => pl(plantId, cells, { status: "growing", plantedDate: planted, plannedDate: planted });
const planned = (plantId: string, cells: string[], date: string) => pl(plantId, cells, { status: "planned", plannedDate: date });

function bed(id: string, name: string, plantings: Planting[], extra: Partial<Bed> = {}): Bed {
  return withPlantings({ id, name, x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed", cells: [], plantings: [], ...extra } as Bed, plantings);
}
function garden(beds: Bed[]): Garden {
  return { id: "g", name: "Garden", season: "2026", createdAt: "2024-03-01", updatedAt: EPOCH, beds } as Garden;
}
function ctx(today: string, locationLat: number, lastFrostDate = "2026-05-15"): OccupancyCtx {
  return { lastFrostDate, today: D(today), plantMap, locationLat, gardenCreatedAt: "2024-03-01" };
}

function renderRotation(g: Garden, c: OccupancyCtx) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter><CropRotation garden={g} ctx={c} /></MemoryRouter>
    </I18nextProvider>,
  );
}
const bedRow = (name: string) => screen.getByRole("listitem", { name });

describe("CropRotation across seasons", () => {
  // Two seasons of history per bed: last season cleared, this season growing, and a plan for next season.
  const twoSeasons = () => garden([
    bed("bA", "Bed A", [
      cleared("tomato", ["0-0", "1-0"], "2025-05-20", "2025-09-30"),
      growing("bean", ["0-0", "1-0"], "2026-05-20"),
      planned("cabbage", ["0-0", "1-0"], "2027-04-15"),
    ]),
    bed("bB", "Bed B", [
      cleared("cabbage", ["0-0"], "2025-04-15", "2025-08-30"),
      growing("kale", ["0-0"], "2026-05-01"),
    ]),
  ]);

  it("north: last, this and next season per bed, on track and in conflict, by icon and text", () => {
    renderRotation(twoSeasons(), ctx("2026-06-01", 48));

    const a = bedRow("Bed A");
    expect(within(a).getByText("Last season · 2025")).toBeInTheDocument();
    expect(within(a).getByText("This season · 2026")).toBeInTheDocument();
    expect(within(a).getByText("Next season · 2027")).toBeInTheDocument();
    // Families and feeder groups of each season, in text (the colour bar is decorative).
    const terms = within(a).getAllByRole("term").map((dt) => dt.textContent);
    expect(terms).toEqual(["Last season · 2025", "This season · 2026", "Next season · 2027"]);
    const [last, now, next] = within(a).getAllByRole("definition");
    expect(last).toHaveTextContent("Heavy feeders");
    expect(last).toHaveTextContent("Nightshades");
    expect(now).toHaveTextContent("Soil improvers");
    expect(now).toHaveTextContent("Legumes");
    expect(next).toHaveTextContent("Medium feeders");
    expect(next).toHaveTextContent("Brassicas");
    expect(within(a).getByText("On track")).toBeInTheDocument();
    expect(a).toHaveAttribute("data-rotation-status", "onTrack");
    expect(within(a).queryByRole("list", { name: /Rotation advice/ })).toBeNull();

    // Bed B: kale this season in the cell where cabbage grew last season.
    const b = bedRow("Bed B");
    expect(within(b).getByText("Rotation conflict")).toBeInTheDocument();
    expect(b).toHaveAttribute("data-rotation-status", "conflict");
    const advice = within(b).getByRole("list", { name: "Rotation advice for Bed B" });
    const line = within(advice).getByRole("listitem");
    expect(line).toHaveTextContent("Kale (2026) after Cabbage (2025)");
    expect(line).toHaveTextContent("Cabbage grew here last season – same plant family, better rotate");
    // Nothing planned for next season yet: the recommendation follows this season's group.
    expect(within(b).getByText("Nothing planned yet")).toBeInTheDocument();
    expect(within(b).getByText(/Recommended for 2027/).parentElement).toHaveTextContent("Recommended for 2027: Light feeders");
  });

  it("links each bed into the planner at the next season's opening month", () => {
    renderRotation(twoSeasons(), ctx("2026-06-01", 48));
    const link = within(bedRow("Bed A")).getByRole("link", { name: "Plan 2027 · Bed A" });
    // The month of the 2027 last frost (15 May).
    expect(link).toHaveAttribute("href", "/planner?bed=bA&at=2027-05");
    expect(within(bedRow("Bed B")).getByRole("link", { name: "Plan 2027 · Bed B" })).toHaveAttribute("href", "/planner?bed=bB&at=2027-05");
  });

  // Tomato March–May 2026, pepper planned for October 2026, same cell:
  // north both are season 2026 (same family twice in a season: a hint);
  // south the tomato belongs to season 2025 (July 2025–June 2026), so the pepper follows it directly.
  const hemisphere = () => garden([
    bed("bS", "Bed S", [
      cleared("tomato", ["0-0"], "2026-03-01", "2026-05-01"),
      planned("pepper", ["0-0"], "2026-10-15"),
    ]),
  ]);

  it("north: the same seasons give only a hint (advice), not a conflict", () => {
    renderRotation(hemisphere(), ctx("2026-09-01", 48));
    const row = bedRow("Bed S");
    expect(row).toHaveAttribute("data-rotation-status", "advice");
    expect(within(row).getByText("Advice")).toBeInTheDocument();
    expect(within(row).getByRole("list", { name: "Rotation advice for Bed S" })).toHaveTextContent("Pepper (2026) after Tomato (2026)");
  });

  it("south: seasons run July to June, so the plan follows last season's nightshade (conflict)", () => {
    renderRotation(hemisphere(), ctx("2026-09-01", -35, "2026-09-20"));
    const row = bedRow("Bed S");
    expect(row).toHaveAttribute("data-rotation-status", "conflict");
    expect(within(row).getByText("Rotation conflict")).toBeInTheDocument();
    expect(within(row).getByText("Last season · 2025")).toBeInTheDocument();
    const [last, now] = within(row).getAllByRole("definition");
    expect(last).toHaveTextContent("Nightshades");
    expect(now).toHaveTextContent("Nightshades");
    expect(within(row).getByRole("list", { name: "Rotation advice for Bed S" })).toHaveTextContent("Pepper (2026) after Tomato (2025)");
    // Season 2027 opens at its last frost (20 Sep 2027).
    expect(within(row).getByRole("link", { name: "Plan 2027 · Bed S" })).toHaveAttribute("href", "/planner?bed=bS&at=2027-09");
  });

  it("south: an on-track bed across the July boundary", () => {
    const g = garden([bed("bT", "Bed T", [
      cleared("tomato", ["0-0"], "2025-10-01", "2026-03-15"), // season 2025
      growing("bean", ["0-0"], "2026-07-20"),                // season 2026
    ])]);
    renderRotation(g, ctx("2026-09-01", -35, "2026-09-20"));
    const row = bedRow("Bed T");
    expect(row).toHaveAttribute("data-rotation-status", "onTrack");
    expect(within(row).getByText("On track")).toBeInTheDocument();
  });

  it("a bed with a perennial still checks its annuals: asparagus stays, the kale conflict shows, with a neutral note", () => {
    const g = garden([bed("bM", "Mixed", [
      growing("asparagus", ["3-0", "3-1"], "2024-04-01"),
      cleared("cabbage", ["0-0"], "2025-04-15", "2025-08-30"),
      growing("kale", ["0-0"], "2026-05-01"),
    ])]);
    renderRotation(g, ctx("2026-06-01", 48));
    const row = bedRow("Mixed");
    expect(row).toHaveAttribute("data-rotation-status", "conflict");
    expect(within(row).getByRole("list", { name: "Rotation advice for Mixed" })).toHaveTextContent("Kale (2026) after Cabbage (2025)");
    expect(within(row).getByText("Perennials stay where they are; the rotation applies to the other crops.")).toBeInTheDocument();
    expect(within(row).queryByText("No rotation")).toBeNull();
  });

  it("a conflict of a crop already cleared this season says it already happened", () => {
    const g = garden([bed("bD", "Done", [
      cleared("cabbage", ["0-0"], "2025-04-15", "2025-08-30"),
      cleared("radish", ["0-0"], "2026-04-01", "2026-05-10"),
    ])]);
    renderRotation(g, ctx("2026-06-01", 48));
    const line = within(within(bedRow("Done")).getByRole("list", { name: "Rotation advice for Done" })).getByRole("listitem");
    expect(line).toHaveTextContent("Radish (2026) after Cabbage (2025)");
    expect(line).toHaveTextContent("Already happened – keep it in mind for next season.");
  });

  it("a conflict that still stands is never 'already happened': cleared spring kale and growing autumn kale give one line without the note", () => {
    const g = garden([bed("bK", "Kale bed", [
      cleared("cabbage", ["0-0"], "2025-04-15", "2025-08-30"),
      cleared("kale", ["0-0"], "2026-03-15", "2026-05-20"),
      growing("kale", ["1-0"], "2026-05-25"),
    ])]);
    renderRotation(g, ctx("2026-06-01", 48));
    const lines = within(within(bedRow("Kale bed")).getByRole("list", { name: "Rotation advice for Kale bed" })).getAllByRole("listitem");
    const pair = lines.filter((li) => li.textContent?.includes("Kale (2026) after Cabbage (2025)"));
    expect(pair).toHaveLength(1);
    expect(pair[0]).not.toHaveTextContent("Already happened");
  });

  it("pots do not rotate: exempt, with the reason in text", () => {
    const g = garden([bed("bP", "Pot", [
      cleared("tomato", ["0-0"], "2025-05-20", "2025-09-30"),
      growing("tomato", ["0-0"], "2026-05-20"),
    ], { environmentType: "container" })]);
    renderRotation(g, ctx("2026-06-01", 48));
    const row = bedRow("Pot");
    expect(within(row).getByText("No rotation")).toBeInTheDocument();
    expect(within(row).getByText(/renew the soil/)).toBeInTheDocument();
    expect(within(row).queryByRole("list", { name: /Rotation advice/ })).toBeNull();
  });

  it("renders nothing for a garden without crops in these three seasons", () => {
    const g = garden([bed("bX", "Old", [cleared("tomato", ["0-0"], "2022-05-20", "2022-09-30")])]);
    const { container } = renderRotation(g, ctx("2026-06-01", 48));
    expect(container).toBeEmptyDOMElement();
  });
});

describe("BedTimeline", () => {
  function renderTimeline(b: Bed, c: OccupancyCtx, props: { season?: number; month?: Date | null; defaultOpen?: boolean } = {}) {
    return render(
      <I18nextProvider i18n={i18n}>
        <BedTimeline bed={b} ctx={c} season={props.season ?? 2026} month={props.month ?? null} defaultOpen={props.defaultOpen ?? true} />
      </I18nextProvider>,
    );
  }
  const fixture = () => bed("b1", "Bed 1", [
    cleared("radish", ["0-0", "1-0"], "2026-03-20", "2026-05-05"),
    growing("lettuce", ["2-0"], "2026-05-10"),
    // Planned before the lettuce is expected to end: an overlap.
    planned("tomato", ["2-0", "3-0"], "2026-06-05"),
    // Another season: not in the 2026 timeline.
    cleared("pea", ["0-1"], "2025-04-01", "2025-07-01"),
  ]);

  it("is a closed disclosure by default, with the season and the crop count in its summary", () => {
    const { container } = renderTimeline(fixture(), ctx("2026-05-20", 48), { defaultOpen: false });
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(plain(details.querySelector("summary")!.textContent)).toMatch(/^Timeline · Season 2026\s*3 crops$/);
    expect(screen.queryByRole("list", { name: "Plantings in Bed 1" })).toBeNull();
    fireEvent.click(details.querySelector("summary")!);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByRole("list", { name: "Plantings in Bed 1" })).toBeInTheDocument();
  });

  it("lists the season's plantings in start order with status, cells and dates as text; bars are hidden from screen readers", () => {
    const { container } = renderTimeline(fixture(), ctx("2026-05-20", 48), { month: D("2026-06-01") });
    const list = screen.getByRole("list", { name: "Plantings in Bed 1" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);

    expect(items[0]).toHaveTextContent("Radish");
    expect(items[0]).toHaveTextContent("Cleared");
    expect(items[0]).toHaveTextContent("2 cells");
    // A formatted range (useFormat), not raw ISO days.
    expect(plain(items[0].textContent)).toMatch(/(20 Mar–5 May|Mar 20–May 5)/);
    expect(items[0].textContent).not.toContain("2026-03-20");
    expect(items[0]).toHaveAttribute("data-planting-status", "cleared");

    expect(items[1]).toHaveTextContent("Lettuce");
    expect(items[1]).toHaveTextContent("Growing");
    expect(items[1]).toHaveTextContent("1 cell");
    expect(items[1]).toHaveTextContent("(expected)");

    expect(items[2]).toHaveTextContent("Tomato");
    expect(items[2]).toHaveTextContent("Planned");
    // The overlap is said in words next to the red outline.
    expect(items[2]).toHaveTextContent(/Overlaps Lettuce by \d+ days?/);

    for (const item of items) {
      const track = item.querySelector(".relative.h-4")!;
      expect(track).toHaveAttribute("aria-hidden", "true");
    }
    // Month axis is decorative too; the legend names every look.
    const legend = screen.getByRole("list", { name: "Legend" });
    expect(within(legend).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Growing", "Planned", "Cleared", "Overlap", "Today"]);
    expect(container.querySelector("[data-bed-timeline] [aria-hidden='true'] .font-semibold")?.textContent).toBe("Jun");
  });

  it("south: the season runs July to June", () => {
    const b = bed("b2", "Bed 2", [
      growing("lettuce", ["0-0"], "2026-08-10"),  // season 2026
      cleared("radish", ["1-0"], "2026-03-01", "2026-04-20"), // season 2025
    ]);
    renderTimeline(b, ctx("2026-09-01", -35, "2026-09-20"));
    const items = within(screen.getByRole("list", { name: "Plantings in Bed 2" })).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Lettuce");
  });

  it("open-ended crops: a plan reads 'from', a growing crop 'since'", () => {
    const b = bed("b3", "", [
      growing("strawberry", ["0-0"], "2025-04-01"),
      planned("asparagus", ["1-0"], "2026-07-01"),
    ]);
    renderTimeline(b, ctx("2026-05-20", 48));
    // An unnamed bed falls back to "Bed".
    const items = within(screen.getByRole("list", { name: "Plantings in Bed" })).getAllByRole("listitem");
    const text = items.map((li) => plain(li.textContent));
    expect(text.find((x) => x.includes("Strawberr"))).toMatch(/since /);
    expect(text.find((x) => x.includes("Asparagus"))).toMatch(/from /);
    expect(text.find((x) => x.includes("Asparagus"))).not.toMatch(/since /);
  });

  it("says so when nothing stands in the bed that season", () => {
    renderTimeline(fixture(), ctx("2026-05-20", 48), { season: 2028 });
    expect(screen.getByText("Nothing stands in this bed in this season.")).toBeInTheDocument();
  });
});
