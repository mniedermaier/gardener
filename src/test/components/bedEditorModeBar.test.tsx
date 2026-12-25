import { describe, it, expect, vi, beforeAll } from "vitest";
import { render, within } from "@testing-library/react";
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
  // Heights and clipping are checked where layout exists: e2e/planner-mode-bar.spec.ts (fixed height, nothing cut, every mode, phone to desktop) and garden-planner.spec.ts ("does not move").

  it("feedback shows inside the mode bar, not below; name and Done button stay", () => {
    const { container } = renderEditor({ mode: "place", placingPlant: basil, feedback: "Kein Platz" });
    expect(bar(container).querySelector("[data-feedback]")).toHaveTextContent("Kein Platz");
    expect(within(bar(container)).getByRole("button", { name: "planner.done" })).toBeInTheDocument();
    // The name stays ("Placing Basil"), only the hint gives way to the message.
    expect(bar(container)).toHaveTextContent("planner.placing");
    expect(bar(container).querySelector("[data-mode-text]")).toHaveAttribute("title", "Kein Platz");
  });

  it("has exactly one live region: the mode bar, no nested status inside it", () => {
    for (const mode of ["inspect", "place", "path"] as const) {
      const { container, unmount } = renderEditor({ mode, placingPlant: mode === "place" ? basil : null, feedback: "Kein Platz" });
      const live = container.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]');
      expect(live).toHaveLength(1);
      expect(live[0]).toBe(bar(container));
      expect(live[0]).toHaveTextContent("Kein Platz");
      unmount();
    }
  });

  it("the same message again is a new node, so the live region announces it again", () => {
    const { container, rerenderWith } = renderEditor({ mode: "place", placingPlant: basil, feedback: "Kein Platz", feedbackId: 1 });
    const first = bar(container).querySelector("[data-feedback]");
    rerenderWith({ feedback: "Kein Platz", feedbackId: 2 });
    const second = bar(container).querySelector("[data-feedback]");
    expect(second).toHaveTextContent("Kein Platz");
    expect(second).not.toBe(first);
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

  it("path mode: a short hint for phones, the full one in the title, Done keeps its accessible name", () => {
    const { container } = renderEditor({ mode: "path" });
    expect(bar(container)).toHaveTextContent("planner.pathModeHintShort");
    expect(bar(container).querySelector('[title="planner.pathModeHint"]')).not.toBeNull();
    expect(within(bar(container)).getByRole("button", { name: "planner.pathModeDone" })).toBeInTheDocument();
  });
});
