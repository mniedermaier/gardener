import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within, fireEvent, cleanup } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { useStore } from "@/store";
import type { Garden } from "@/types/garden";
import type { SiteImage, SiteObject } from "@/types/site";
import type { HarvestReadyItem } from "@/lib/season";
import { i18n, seedGarden, STAMP, stubBrowser } from "./siteTestUtils";

/**
 * The dashboard map in both modes (docs/design/property-map.md §11, §18 PR 5):
 * the packed plan without a map, the site plan once a bed is placed.
 */

// The blobs on "this device": ref → blob; every ref asked for is recorded.
const media = vi.hoisted(() => ({ blobs: new Map<string, Blob>(), asked: [] as string[], thumbs: 0 }));
vi.mock("@/lib/siteMedia", () => ({
  loadSiteImageBlob: async (ref: string) => {
    media.asked.push(ref);
    return media.blobs.get(ref) ?? null;
  },
  markSiteImageWritten: () => {},
  onSiteImageStored: () => () => {},
}));
vi.mock("@/lib/image", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/image")>()),
  makeThumbnail: async () => {
    media.thumbs += 1;
    return { blob: new Blob(["thumb"], { type: "image/jpeg" }), mime: "image/jpeg", width: 768, height: 512 };
  },
}));
vi.mock("@/lib/photoStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/photoStore")>()),
  putPhotoWithId: async (ref: string, blob: Blob) => {
    media.blobs.set(ref, blob);
    return true;
  },
}));
vi.mock("@/lib/nativeMedia", () => ({ mirrorSiteImage: async () => {} }));

const { GardenMap } = await import("@/components/dashboard/GardenMap");
const { resetThumbnailBackfill } = await import("@/components/site/useSiteImage");

const REF = "photo:site-aaaaaaaa11";
const NOW = new Date(2026, 5, 10, 12);

const image = (over: Partial<SiteImage> = {}): SiteImage => ({
  ref: REF, sourceHash: "s".repeat(21), processing: 1, mime: "image/jpeg", bytes: 1000, widthPx: 1200, heightPx: 800,
  cmPerPx: 2, x: -100, y: -100, rotationDeg: 0, opacity: 0.85, locked: true, ...over,
});

const garden = () => useStore.getState().gardens[0];

/** Changes the first garden's map (or removes it). */
function editSite(fn: (g: Garden) => Garden["site"]) {
  useStore.setState({ gardens: useStore.getState().gardens.map((g, i) => (i === 0 ? { ...g, site: fn(g) } : g)) });
}

function renderMap(opts: { harvestReady?: HarvestReadyItem[] } = {}) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <GardenMap garden={garden()} now={NOW} harvestReady={opts.harvestReady ?? []} frost={null} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const overview = () => document.querySelector<SVGSVGElement>("[data-site-overview]");
const bedLinks = () => [...document.querySelectorAll<SVGAElement>("[data-site-overview-bed]")];
const num = (el: Element, attr: string) => Number(el.getAttribute(attr));

beforeEach(() => {
  stubBrowser();
  media.blobs.clear();
  media.asked.length = 0;
  media.thumbs = 0;
  resetThumbnailBackfill();
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:test-${++n}`);
  URL.revokeObjectURL = vi.fn();
  useStore.setState({ showSiteImageOnDashboard: true, siteHintDismissed: false });
});

describe("mode", () => {
  it("without a map: the packed plan (packBeds), Open planner, and the dismissible Create map hint", () => {
    seedGarden({ map: false });
    renderMap();
    expect(overview()).toBeNull();
    expect(screen.getByRole("list", { name: "Beds in the garden" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Planner/ })).toHaveAttribute("href", "/planner");
    const hint = document.querySelector<HTMLElement>("[data-site-hint]")!;
    expect(within(hint).getByRole("link", { name: "Create map" })).toHaveAttribute("href", "/map");
    fireEvent.click(within(hint).getByRole("button", { name: "Hide the map hint" }));
    expect(useStore.getState().siteHintDismissed).toBe(true);
    expect(document.querySelector("[data-site-hint]")).toBeNull();
  });

  it("a map without a placed bed keeps the packed plan (and no Create map hint)", () => {
    seedGarden();
    editSite((g) => ({ ...g.site!, objects: [] }));
    renderMap();
    expect(overview()).toBeNull();
    expect(screen.getByRole("list", { name: "Beds in the garden" })).toBeInTheDocument();
    expect(document.querySelector("[data-site-hint]")).toBeNull();
  });

  it("a placed bed: the site plan, Open map, and the beds as links to the planner", () => {
    seedGarden();
    renderMap();
    expect(overview()).not.toBeNull();
    expect(screen.queryByRole("list", { name: "Beds in the garden" })).toBeNull();
    expect(screen.getByRole("link", { name: /^Map/ })).toHaveAttribute("href", "/map");
    expect(bedLinks().map((a) => a.getAttribute("href")).sort()).toEqual([
      `/planner?bed=${garden().beds[0].id}`, `/planner?bed=${garden().beds[1].id}`,
    ].sort());
  });

  it("the plan background, the image and the other objects are not links", () => {
    seedGarden({ objects: [{ id: "so-shed", kind: "building", x: 800, y: 0, rotationDeg: 0, z: 250, widthCm: 300, heightCm: 200, updatedAt: STAMP } as SiteObject] });
    renderMap();
    const svg = overview()!;
    expect(svg.closest("a")).toBeNull();
    // Every link inside the plan is a bed; the decoration group is aria-hidden and takes no pointer.
    const links = [...svg.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    expect(links.every((a) => a.hasAttribute("data-site-overview-bed"))).toBe(true);
    const decoration = svg.querySelector("g[aria-hidden='true']")!;
    expect(decoration.getAttribute("class")).toContain("pointer-events-none");
    expect(decoration.querySelector("a")).toBeNull();
  });

  it("lists the beds not on the map as links to the planner", () => {
    const { b2 } = seedGarden();
    editSite((g) => ({ ...g.site!, objects: g.site!.objects.filter((o) => o.kind !== "bed" || o.bedId !== b2) }));
    renderMap();
    const row = document.querySelector<HTMLElement>("[data-site-overview-unplaced]")!;
    expect(row).toHaveTextContent("Not on the map:");
    expect(within(row).getByRole("link", { name: "Roots" })).toHaveAttribute("href", `/planner?bed=${b2}`);
  });
});

describe("accessible names", () => {
  it("are the same in both modes for the same garden (one builder)", () => {
    const { gid, b1 } = seedGarden({ map: false });
    useStore.setState({ tasks: [{ id: "t1", gardenId: gid, bedId: b1, type: "watering", title: "Water", dueDate: "2026-06-10" } as never] });
    const harvestReady = [{ key: "k", plantId: "tomato", bedId: b1, gardenId: gid, bedName: "Tomatoes", cells: 1, late: false, end: NOW }];
    renderMap({ harvestReady });
    const packed = [...screen.getByRole("list", { name: "Beds in the garden" }).querySelectorAll("a")].map((a) => a.getAttribute("aria-label")).sort();
    cleanup();
    useStore.getState().initSite(gid);
    renderMap({ harvestReady });
    const site = bedLinks().map((a) => a.getAttribute("aria-label")).sort();
    expect(site).toEqual(packed);
    expect(site.find((l) => l!.startsWith("Tomatoes"))).toBe("Tomatoes · 2 plants · ready to harvest: Tomato · 1 task due");
  });
});

describe("pins and targets", () => {
  it("pins sit above a rotated bed's bounds and do not turn with it", () => {
    const { gid, b1 } = seedGarden();
    const id = `so-bed-${b1}`;
    editSite((g) => ({ ...g.site!, objects: g.site!.objects.map((o) => (o.id === id ? { ...o, rotationDeg: 30 } : o)) }));
    useStore.setState({ tasks: [{ id: "t1", gardenId: gid, bedId: b1, type: "watering", title: "Water", dueDate: "2026-06-10" } as never] });
    renderMap();
    const link = document.querySelector<SVGAElement>(`[data-site-overview-bed="${b1}"]`)!;
    const ring = link.querySelectorAll("rect")[1];
    const pins = link.querySelector("[data-site-overview-pins]")!;
    // The ring is the rotated bounds + 3 px: the bed 4 × 8 cells (120 × 240 cm) turned by 30°.
    const ratio = (num(ring, "width") - 6) / (num(ring, "height") - 6);
    const w = 120 * Math.cos(Math.PI / 6) + 240 * Math.sin(Math.PI / 6);
    const h = 120 * Math.sin(Math.PI / 6) + 240 * Math.cos(Math.PI / 6);
    expect(ratio).toBeCloseTo(w / h, 2);
    const top = num(ring, "y") + 3;
    expect(num(pins, "y") + num(pins, "height")).toBeLessThanOrEqual(top);
    expect(num(pins, "x") + num(pins, "width") / 2).toBeCloseTo(num(ring, "x") + num(ring, "width") / 2, 5);
    expect(pins.hasAttribute("transform")).toBe(false);
    expect(pins.closest("[transform]")).toBeNull();
  });

  it("every bed link's hit rect is at least 44 × 44 px; a small bed lies on top of a big one", () => {
    const { gid } = seedGarden();
    const s = useStore.getState();
    const tiny = s.addBed(gid, { name: "Pot", x: 0, y: 2, width: 1, height: 1, environmentType: "container" })!;
    s.placeBed(gid, tiny, [2000, 2000]);
    renderMap();
    const links = bedLinks();
    expect(links).toHaveLength(3);
    for (const a of links) {
      const hit = a.querySelector("[data-hit]")!;
      expect(num(hit, "width")).toBeGreaterThanOrEqual(44);
      expect(num(hit, "height")).toBeGreaterThanOrEqual(44);
    }
    // A 30 cm pot on a 20 m plan is a few px: its target is exactly 44 px, centred on it, and drawn last.
    const pot = links.at(-1)!;
    expect(pot.getAttribute("data-site-overview-bed")).toBe(tiny);
    expect(num(pot.querySelector("[data-hit]")!, "width")).toBe(44);
  });
});

describe("aerial image (thumbnail, setting)", () => {
  it("asks for ref + -t, not the image, when the thumbnail is on this device", async () => {
    seedGarden();
    editSite((g) => ({ ...g.site!, image: image() }));
    media.blobs.set(`${REF}-t`, new Blob(["t"], { type: "image/jpeg" }));
    media.blobs.set(REF, new Blob(["full"], { type: "image/jpeg" }));
    renderMap();
    await waitFor(() => expect(overview()!.querySelector("image")).not.toBeNull());
    expect(media.asked).toEqual([`${REF}-t`]);
    expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toBe(media.blobs.get(`${REF}-t`));
    // At 40 % on Heute, whatever the map's own opacity.
    expect(overview()!.querySelector("image")!.getAttribute("opacity")).toBe("0.4");
  });

  it("falls back to the image when the thumbnail is missing, and makes the thumbnail once", async () => {
    seedGarden();
    editSite((g) => ({ ...g.site!, image: image() }));
    const full = new Blob(["full"], { type: "image/jpeg" });
    media.blobs.set(REF, full);
    renderMap();
    await waitFor(() => expect(overview()!.querySelector("image")).not.toBeNull());
    expect(media.asked).toEqual([`${REF}-t`, REF]);
    expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toBe(full);
    await waitFor(() => expect(media.blobs.has(`${REF}-t`)).toBe(true));
    expect(media.thumbs).toBe(1);
  });

  it("showSiteImageOnDashboard = false hides the image and loads nothing", async () => {
    seedGarden();
    editSite((g) => ({ ...g.site!, image: image() }));
    media.blobs.set(`${REF}-t`, new Blob(["t"], { type: "image/jpeg" }));
    useStore.setState({ showSiteImageOnDashboard: false });
    renderMap();
    await new Promise((r) => setTimeout(r, 20));
    expect(overview()!.querySelector("image")).toBeNull();
    expect(media.asked).toEqual([]);
  });
});

describe("the two new settings", () => {
  it("survive a persist round trip (both in PERSISTED_KEYS, so partialize keeps them)", async () => {
    const partialize = useStore.persist.getOptions().partialize!;
    useStore.setState({ showSiteImageOnDashboard: false, siteHintDismissed: true });
    const saved = partialize(useStore.getState()) as Record<string, unknown>;
    expect(saved.showSiteImageOnDashboard).toBe(false);
    expect(saved.siteHintDismissed).toBe(true);
    // Back from storage: the defaults are overwritten by what was stored.
    useStore.setState({ showSiteImageOnDashboard: true, siteHintDismissed: false });
    localStorage.setItem("gardener-storage", JSON.stringify({ state: saved, version: useStore.persist.getOptions().version }));
    await useStore.persist.rehydrate();
    expect(useStore.getState().showSiteImageOnDashboard).toBe(false);
    expect(useStore.getState().siteHintDismissed).toBe(true);
  });
});
