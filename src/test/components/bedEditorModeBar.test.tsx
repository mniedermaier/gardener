import { describe, it, expect, vi, beforeAll } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { BedEditor } from "@/components/planner/BedEditor";
import type { Bed } from "@/types/garden";
import type { Plant } from "@/types/plant";
import plants from "@/data/plants.json";

beforeAll(() => {
  // jsdom has no matchMedia (BedEditor reads sm / fine pointer).
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

const bed: Bed = { id: "b1", name: "Beet 1", x: 0, y: 0, width: 4, height: 4, cells: [], plantings: [], environmentType: "outdoor_bed" };
const basil = (plants as Plant[]).find((p) => p.id === "basil")!;
const plantMap = new Map((plants as Plant[]).map((p) => [p.id, p]));

type EditorProps = Parameters<typeof BedEditor>[0];

function renderEditor(over: Partial<EditorProps> = {}) {
  const props: EditorProps = {
    gardenId: "g1", bed, plantMap, gridCellSizeCm: 30, mode: "inspect", placingPlant: null,
    conflicts: [], conflictMap: new Map(), companionPairs: 0, selectedKey: null, zoom: 1, feedback: null,
    onZoom: vi.fn(), onActivate: vi.fn(), onBack: vi.fn(), onStopMode: vi.fn(), onSelectCell: vi.fn(), onEdit: vi.fn(),
    onAutoFill: vi.fn(), onPathMode: vi.fn(), onClear: vi.fn(), onDuplicate: vi.fn(), onDelete: vi.fn(),
    ...over,
  };
  const ui = (p: EditorProps) => <MemoryRouter><BedEditor {...p} /></MemoryRouter>;
  const r = render(ui(props));
  return { ...r, rerenderWith: (more: Partial<EditorProps>) => r.rerender(ui({ ...props, ...more })) };
}

const bar = (c: HTMLElement) => c.querySelector<HTMLElement>("[data-mode-bar]")!;

describe("BedEditor mode bar", () => {
  it("mode bar has the same fixed height class in every mode", () => {
    for (const over of [{ mode: "inspect" as const }, { mode: "place" as const, placingPlant: basil }, { mode: "path" as const }]) {
      const { container, unmount } = renderEditor(over);
      const el = bar(container);
      expect(el).not.toBeNull();
      // Phones 72 px (name + two hint lines), from sm 64 px.
      expect(el).toHaveClass("h-[4.5rem]", "sm:h-16");
      expect(el).not.toHaveClass("min-h-12");
      expect(el).not.toHaveClass("flex-wrap");
      unmount();
    }
  });

  it("feedback shows inside the mode bar, not below", () => {
    const { container } = renderEditor({ mode: "place", placingPlant: basil, feedback: "Kein Platz" });
    const msg = bar(container).querySelector("[data-feedback]");
    expect(msg).toHaveTextContent("Kein Platz");
    expect(msg).toHaveAttribute("role", "status");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(within(bar(container)).getByRole("button", { name: "planner.done" })).toBeInTheDocument();
    // The name stays ("Placing Basil"), only the hint gives way to the message.
    expect(bar(container)).toHaveTextContent("planner.placing");
    expect(bar(container).querySelector("[data-mode-text]")).toHaveAttribute("title", "Kein Platz");
  });

  it("feedback in inspect mode: only the warning sign, not the click icon of the hint", () => {
    const { container, rerenderWith } = renderEditor({ mode: "inspect", feedback: "Erst eine Pflanze wählen" });
    expect(bar(container).querySelector(".lucide-mouse-pointer-click")).toBeNull();
    expect(bar(container).querySelector("[data-feedback] .lucide-triangle-alert")).not.toBeNull();
    rerenderWith({ feedback: null });
    expect(bar(container).querySelector(".lucide-mouse-pointer-click")).not.toBeNull();
  });

  it("a planning message (info) carries the calendar sign, not the warning", () => {
    const { container } = renderEditor({ mode: "place", placingPlant: basil, planMonth: new Date(2027, 4, 1), feedback: "Geplant", feedbackTone: "info" });
    const msg = bar(container).querySelector("[data-feedback]")!;
    expect(msg.querySelector(".lucide-calendar-days")).not.toBeNull();
    expect(msg.querySelector(".lucide-triangle-alert")).toBeNull();
    expect(bar(container)).toHaveTextContent("planner.plan.planning");
  });

  it("no feedback → hint is back", () => {
    const { container, rerenderWith } = renderEditor({ mode: "place", placingPlant: basil, feedback: "Kein Platz" });
    rerenderWith({ feedback: null });
    expect(bar(container).querySelector("[data-feedback]")).toBeNull();
    expect(bar(container).querySelector("[data-mode-text]")).toHaveAttribute("title", expect.stringContaining("planner.placingHint"));
  });

  it("selection on phones keeps the bar's space", () => {
    const { container } = renderEditor({ mode: "inspect", selectedKey: "0-0" });
    expect(bar(container)).toHaveClass("max-md:invisible");
    expect(bar(container)).not.toHaveClass("max-md:hidden");
  });

  it("long name keeps button", () => {
    const long = { ...basil, id: "custom-long", name: "x".repeat(80), displayName: "x".repeat(80) } as Plant;
    const { container } = renderEditor({ mode: "place", placingPlant: long });
    const text = bar(container).querySelector("[data-mode-text]");
    expect(text).toHaveClass("sm:line-clamp-2");
    expect(text).toHaveAttribute("title");
    expect(within(bar(container)).getByRole("button", { name: "planner.done" })).toHaveClass("shrink-0");
  });
});
