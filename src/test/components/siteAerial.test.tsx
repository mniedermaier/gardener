import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useStore } from "@/store";
import type { ProcessedSiteImage } from "@/lib/image";
import type { SiteImage } from "@/types/site";
import { en, renderAt, seedGarden, site, stubBrowser } from "./siteTestUtils";

/** The aerial image on the map page (docs/design/property-map.md §5.6, §18 PR 4, component tests). */

const toasts: Array<{ message: string; type: string }> = [];
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string) => toasts.push({ message, type }),
    confirm: () => Promise.resolve(true),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

// The blobs on "this device": ref → blob. Resolution and storage go through these stubs.
const media = vi.hoisted(() => ({
  blobs: new Map<string, Blob>(),
  stored: [] as string[],
  listeners: new Set<(ref: string) => void>(),
  processed: null as ProcessedSiteImage | null,
  thumbs: 0,
  puts: [] as string[],
}));
vi.mock("@/lib/siteMedia", () => ({
  loadSiteImageBlob: async (ref: string) => media.blobs.get(ref) ?? null,
  storeSiteImage: async (ref: string, main: { blob: Blob }, thumb: { blob: Blob }) => {
    media.stored.push(ref);
    if (!media.blobs.has(ref)) media.blobs.set(ref, main.blob);
    if (!media.blobs.has(`${ref}-t`)) media.blobs.set(`${ref}-t`, thumb.blob);
    for (const fn of media.listeners) fn(ref);
  },
  onSiteImageStored: (fn: (ref: string) => void) => {
    media.listeners.add(fn);
    return () => media.listeners.delete(fn);
  },
  notifySiteImageStored: (ref: string) => { for (const fn of media.listeners) fn(ref); },
}));
vi.mock("@/lib/image", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/image")>()),
  processSiteImage: async () => media.processed!,
  makeThumbnail: async () => {
    media.thumbs += 1;
    return { blob: new Blob(["thumb"], { type: "image/jpeg" }), mime: "image/jpeg", width: 768, height: 512 };
  },
}));
vi.mock("@/lib/photoStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/photoStore")>()),
  putPhotoWithId: async (ref: string, blob: Blob) => {
    media.puts.push(ref);
    if (media.blobs.has(ref)) return false;
    media.blobs.set(ref, blob);
    return true;
  },
}));

const { SiteMapPage } = await import("@/components/site/SiteMapPage");
const { useSiteImage, resetThumbnailBackfill } = await import("@/components/site/useSiteImage");

const REF = "photo:site-aaaaaaaa11";
const SOURCE = "s".repeat(21);

const record = (over: Partial<SiteImage> = {}): SiteImage => ({
  ref: REF, sourceHash: SOURCE, processing: 1, mime: "image/jpeg", bytes: 1000, widthPx: 1200, heightPx: 800,
  cmPerPx: 2, calibration: { a: [300, 400], b: [800, 400], distanceCm: 1000 }, x: -100, y: -50, rotationDeg: 5, opacity: 0.85, locked: true, ...over,
});

function seedWithImage(image: SiteImage) {
  const { gid } = seedGarden();
  useStore.getState().setSiteImage(gid, image);
  return gid;
}

const processed = (over: Partial<ProcessedSiteImage> = {}): ProcessedSiteImage => ({
  ref: REF, sourceHash: SOURCE,
  header: { mime: "image/jpeg", width: 4000, height: 2667, alpha: false, orientation: 1 },
  main: { blob: new Blob(["main"], { type: "image/jpeg" }), mime: "image/jpeg", width: 1200, height: 800 },
  thumb: { blob: new Blob(["thumb"], { type: "image/jpeg" }), mime: "image/jpeg", width: 768, height: 512 },
  ...over,
});

const chooseFile = () =>
  act(async () => {
    fireEvent.change(document.querySelector("[data-site-image-input]")!, { target: { files: [new File(["x"], "aerial.jpg", { type: "image/jpeg" })] } });
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  stubBrowser();
  toasts.length = 0;
  media.blobs.clear();
  media.stored.length = 0;
  media.puts.length = 0;
  media.listeners.clear();
  media.thumbs = 0;
  media.processed = null;
  resetThumbnailBackfill();
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:test-${++n}`);
  URL.revokeObjectURL = vi.fn();
});

describe("an image that is not on this device", () => {
  it("shows the banner with Choose image and Remove image, and a hatched placeholder", async () => {
    seedWithImage(record());
    renderAt(<SiteMapPage />);
    const banner = await waitFor(() => {
      const el = document.querySelector("[data-site-image-missing]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(banner).toHaveTextContent(en.site.image.missingBanner);
    expect(banner.querySelectorAll("button")).toHaveLength(2);
    expect(document.querySelector('[data-site-image-placeholder="missing"]')).not.toBeNull();
    expect(document.querySelector("[data-site-image] image")).toBeNull();
  });

  it("re-picking the same file (equal sourceHash) shows it again: no dialog, no store write, calibration kept", async () => {
    seedWithImage(record());
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(document.querySelector("[data-site-image-missing]")).not.toBeNull());
    const gardens = useStore.getState().gardens;
    const before = site().image;
    // Another device's browser encodes differently, but the source hash (and so the ref) is the same.
    media.processed = processed({ main: { blob: new Blob(["other encoder"], { type: "image/jpeg" }), mime: "image/jpeg", width: 1200, height: 800 } });
    await chooseFile();
    expect(media.stored).toEqual([REF]);
    expect(useStore.getState().gardens).toBe(gardens);
    expect(site().image).toBe(before);
    expect(document.querySelector("dialog[open]")).toBeNull();
    await waitFor(() => expect(document.querySelector("[data-site-image] image")).not.toBeNull());
    expect(document.querySelector("[data-site-image-missing]")).toBeNull();
    expect(toasts).toContainEqual({ message: en.site.image.restored, type: "success" });
  });

  it("a different picture asks: Keep placement is the default when only the format changed", async () => {
    media.blobs.set(REF, new Blob(["main"]));
    seedWithImage(record());
    renderAt(<SiteMapPage />);
    media.processed = processed({ ref: "photo:site-bbbbbbbb22", sourceHash: "t".repeat(21), main: { blob: new Blob(["half"]), mime: "image/jpeg", width: 600, height: 400 } });
    await chooseFile();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(en.site.image.replaceSimilar);
    const keep = screen.getByRole("button", { name: en.site.image.keepPlacement });
    await userEvent.click(keep);
    const img = site().image!;
    expect(img).toMatchObject({ ref: "photo:site-bbbbbbbb22", widthPx: 600, cmPerPx: 4, x: -100, y: -50, rotationDeg: 5 });
    expect(img.calibration).toEqual({ a: [150, 200], b: [400, 200], distanceCm: 1000 });
  });
});

describe("uncalibrated image", () => {
  it("says the map is not to scale and offers Calibrate", async () => {
    media.blobs.set(REF, new Blob(["main"]));
    seedWithImage(record({ cmPerPx: null, calibration: undefined, locked: undefined }));
    renderAt(<SiteMapPage />);
    const row = await waitFor(() => {
      const el = document.querySelector("[data-site-image-uncalibrated]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(row).toHaveTextContent(en.site.image.notToScale);
    await userEvent.click(screen.getByRole("button", { name: en.site.image.calibrate }));
    expect(screen.getByTestId("location").textContent).toContain("mode=calibrate");
    expect(document.querySelector("[data-site-calibrate-bar]")).not.toBeNull();
  });
});

describe("thumbnail resolution (§5.1 item 3)", () => {
  it("uses ref + -t when it is there", async () => {
    media.blobs.set(REF, new Blob(["main"]));
    media.blobs.set(`${REF}-t`, new Blob(["thumb"]));
    const { result } = renderHook(() => useSiteImage(REF, { thumb: true }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0]).toBe(media.blobs.get(`${REF}-t`));
    expect(media.thumbs).toBe(0);
  });

  it("falls back to the image and makes the thumbnail once", async () => {
    media.blobs.set(REF, new Blob(["main"]));
    const a = renderHook(() => useSiteImage(REF, { thumb: true }));
    const b = renderHook(() => useSiteImage(REF, { thumb: true }));
    await waitFor(() => expect(a.result.current.status).toBe("ready"));
    await waitFor(() => expect(b.result.current.status).toBe("ready"));
    expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toBe(media.blobs.get(REF));
    await waitFor(() => expect(media.blobs.has(`${REF}-t`)).toBe(true));
    expect(media.thumbs).toBe(1);
    expect(media.puts).toEqual([`${REF}-t`]);
  });

  it("is missing when neither is on this device, and none without a ref", async () => {
    const { result } = renderHook(() => useSiteImage(REF, { thumb: true }));
    expect(result.current.status).toBe("loading");
    await waitFor(() => expect(result.current.status).toBe("missing"));
    expect(renderHook(() => useSiteImage(null)).result.current).toEqual({ status: "none", src: null });
  });
});
