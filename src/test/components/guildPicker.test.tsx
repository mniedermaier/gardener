import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useStore } from "@/store";
import { GUILDS } from "@/data/guilds";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, opts?: { count?: number }) => (opts?.count === undefined ? key : `${key}:${opts.count}`) }),
}));

const { GuildPicker } = await import("@/components/planner/GuildPicker");

describe("GuildPicker", () => {
  beforeEach(() => {
    toast.mockClear();
    useStore.setState({ gardens: [], seasonArchives: [] });
  });

  it("counts only the plants that were placed: path cells are skipped", async () => {
    const s = useStore.getState();
    const gid = s.addGarden("G");
    s.addBed(gid, { name: "B", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" });
    const bid = useStore.getState().gardens[0].beds[0].id;
    const guild = GUILDS.find((g) => g.id === "three-sisters")!;
    const onPath = guild.plants[0];
    s.togglePath(gid, bid, onPath.offsetX, onPath.offsetY);

    render(<GuildPicker gardenId={gid} bedId={bid} bedWidth={3} bedHeight={3} />);
    await userEvent.click(screen.getByRole("button", { name: new RegExp(guild.nameKey.replace(/\./g, "\\.")) }));

    const cells = useStore.getState().gardens[0].beds[0].cells;
    const inBed = guild.plants.filter((p) => p.offsetX < 3 && p.offsetY < 3);
    expect(cells).toHaveLength(inBed.length - 1);
    expect(toast.mock.calls[0][0]).toBe(`planner.autoFillDone:${cells.length}`);
  });
});
