import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { useStore } from "@/store";
import { HarvestLog } from "@/components/harvest/HarvestLog";
import { todayISO } from "@/lib/format";
import { EPOCH, withPlantings } from "@/lib/plantings";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { HarvestEntry } from "@/types/harvest";

const template: HarvestEntry = {
  id: "h1", gardenId: "", bedId: "", plantId: "zucchini", date: "2026-08-01",
  weightGrams: 1500, quality: 4, notes: "Yellow",
};

const renderPage = () => render(<MemoryRouter><HarvestLog /></MemoryRouter>);
const dialog = () => screen.getByRole("dialog");
const field = (name: string) => within(dialog()).getByRole("textbox", { name: new RegExp(name) }) as HTMLInputElement;
const copyFromMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "common.moreActions" }));
  await user.click(screen.getByRole("menuitem", { name: "common.copy" }));
};

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
  useStore.setState({ locale: "en", unitSystem: "metric", harvests: [template], gardens: [] });
});

describe("copy a harvest entry", () => {
  it("opens the add dialog with the template's values, today's date and an empty amount", async () => {
    const user = userEvent.setup();
    renderPage();
    await copyFromMenu(user);

    expect(within(dialog()).getByText("harvest.add")).toBeInTheDocument();
    expect(within(dialog()).queryByRole("button", { name: "common.delete" })).toBeNull();
    expect(field("harvest.weight").value).toBe("");
    expect(field("harvest.notes").value).toBe("Yellow");
    expect(within(dialog()).queryByRole("textbox", { name: /harvest.count/ })).toBeNull();

    await user.type(field("harvest.weight"), "2");
    await user.click(within(dialog()).getByRole("button", { name: "common.save" }));

    const harvests = useStore.getState().harvests;
    expect(harvests).toHaveLength(2);
    expect(harvests[0]).toEqual(template);
    const { id, ...copy } = harvests[1];
    expect(id).not.toBe("h1");
    expect(copy).toEqual({
      gardenId: "", bedId: "", plantId: "zucchini", date: todayISO(),
      weightGrams: 2000, count: undefined, quality: 4, notes: "Yellow",
    });
  });

  it("keeps the count field open but empty when the template has a count", async () => {
    useStore.setState({ harvests: [{ ...template, weightGrams: undefined, count: 7 }] });
    const user = userEvent.setup();
    renderPage();
    await copyFromMenu(user);
    expect(field("harvest.count").value).toBe("");
  });

  it("copies the edit form and leaves the template as saved", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "common.moreActions" }));
    await user.click(screen.getByRole("menuitem", { name: "common.edit" }));
    await user.clear(field("harvest.notes"));
    await user.type(field("harvest.notes"), "Green");
    await user.click(within(dialog()).getByRole("button", { name: "common.copy" }));

    expect(within(dialog()).getByText("harvest.add")).toBeInTheDocument();
    expect(within(dialog()).queryByRole("button", { name: "common.delete" })).toBeNull();
    expect(field("harvest.weight").value).toBe("");
    await user.type(field("harvest.weight"), "0,5");
    await user.click(within(dialog()).getByRole("button", { name: "common.save" }));

    const harvests = useStore.getState().harvests;
    expect(harvests).toHaveLength(2);
    expect(harvests[0]).toEqual(template);
    expect(harvests[1]).toMatchObject({ plantId: "zucchini", notes: "Green", weightGrams: 500, date: todayISO(), quality: 4 });
  });

  it.each([
    ["menu", "growing", "p-early"], ["edit form", "growing", "p-early"],
    ["menu", "cleared", undefined], ["edit form", "cleared", undefined],
  ] as const)("from the %s, a link to a %s planting becomes %s", async (from, status, expected) => {
    // Two sowings of the crop in one bed: attribution by date would pick the later one.
    const planting = (id: string, x: number, plantedDate: string, s: Planting["status"]): Planting =>
      ({ id, plantId: "carrot", cells: [`${x}-0`], status: s, plantedDate, ...(s === "cleared" ? { clearedDate: "2026-09-01" } : {}), updatedAt: EPOCH });
    const bed = withPlantings(
      { id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed,
      [planting("p-early", 0, "2026-04-01", status), planting("p-late", 1, "2026-06-01", "growing")],
    );
    const garden: Garden = { id: "g", name: "G", season: "2026", createdAt: "2026-01-01", updatedAt: EPOCH, beds: [bed] };
    const linked: HarvestEntry = { ...template, gardenId: "g", bedId: "b", plantId: "carrot", plantingId: "p-early" };
    useStore.setState({ gardens: [garden], harvests: [linked] });
    const user = userEvent.setup();
    renderPage();
    if (from === "menu") await copyFromMenu(user);
    else {
      await user.click(screen.getByRole("button", { name: "common.moreActions" }));
      await user.click(screen.getByRole("menuitem", { name: "common.edit" }));
      await user.click(within(dialog()).getByRole("button", { name: "common.copy" }));
    }
    await user.type(field("harvest.weight"), "1");
    await user.click(within(dialog()).getByRole("button", { name: "common.save" }));
    const harvests = useStore.getState().harvests;
    expect(harvests).toHaveLength(2);
    expect(harvests[0]).toEqual(linked);
    expect(harvests[1]).toMatchObject({ plantId: "carrot", bedId: "b" });
    expect(harvests[1].plantingId).toBe(expected);
  });

  it("adds nothing when the copy is cancelled", async () => {
    const user = userEvent.setup();
    renderPage();
    await copyFromMenu(user);
    await user.click(within(dialog()).getByRole("button", { name: "common.cancel" }));
    expect(useStore.getState().harvests).toEqual([template]);
  });
});
