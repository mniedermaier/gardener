import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { useStore } from "@/store";
import { SeedInventory } from "@/components/seeds/SeedInventory";
import type { SeedItem } from "@/types/seed";

const template: SeedItem = {
  id: "s1", plantId: "tomato", variety: "Ochsenherz", quantity: 2, unit: "packets",
  yearAcquired: 2025, source: "shop", shopName: "Bingenheimer", cost: 3.5, notes: "Bio",
};

const renderPage = () => render(<MemoryRouter><SeedInventory /></MemoryRouter>);
const dialog = () => screen.getByRole("dialog");
const field = (name: string) => within(dialog()).getByLabelText(new RegExp(name), { selector: "input, textarea" }) as HTMLInputElement;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
  useStore.setState({ seeds: [template], gardens: [] });
});

describe("copy a seed entry", () => {
  it("opens the add dialog with every value of the template and saves a new entry", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "common.moreActions" }));
    await user.click(screen.getByRole("menuitem", { name: "common.copy" }));

    expect(within(dialog()).getByText("seeds.add")).toBeInTheDocument();
    expect(field("planner.variety").value).toBe("Ochsenherz");
    expect(field("seeds.quantity").value).toBe("2");
    expect(field("seeds.year").value).toBe("2025");
    expect(field("seeds.shopName").value).toBe("Bingenheimer");
    expect(field("harvest.notes").value).toBe("Bio");

    await user.clear(field("planner.variety"));
    await user.type(field("planner.variety"), "Berner Rose");
    await user.click(within(dialog()).getByRole("button", { name: "common.save" }));

    const seeds = useStore.getState().seeds;
    expect(seeds).toHaveLength(2);
    expect(seeds[0]).toEqual(template);
    const { id, ...copy } = seeds[1];
    expect(id).not.toBe("s1");
    const { id: _templateId, ...values } = template;
    expect(copy).toEqual({ ...values, variety: "Berner Rose" });
  });

  it("copies the form from the edit dialog and leaves the template as saved", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: /Ochsenherz/ }));
    await user.clear(field("seeds.quantity"));
    await user.type(field("seeds.quantity"), "5");
    await user.click(within(dialog()).getByRole("button", { name: "common.copy" }));

    expect(within(dialog()).getByText("seeds.add")).toBeInTheDocument();
    expect(within(dialog()).queryByRole("button", { name: "common.delete" })).toBeNull();
    await user.click(within(dialog()).getByRole("button", { name: "common.save" }));

    const seeds = useStore.getState().seeds;
    expect(seeds).toHaveLength(2);
    expect(seeds[0].quantity).toBe(2);
    expect(seeds[1]).toMatchObject({ variety: "Ochsenherz", quantity: 5, shopName: "Bingenheimer" });
  });

  it("adds nothing when the copy is cancelled", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "common.moreActions" }));
    await user.click(screen.getByRole("menuitem", { name: "common.copy" }));
    await user.click(within(dialog()).getByRole("button", { name: "common.cancel" }));
    expect(useStore.getState().seeds).toEqual([template]);
  });
});
