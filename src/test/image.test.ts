// @vitest-environment node
// jsdom Blobs do not survive structuredClone (fake-indexeddb stores them as {}); Node Blobs do.
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  IMAGE_LIMITS, ImageError, base64ToBytes, bytesToBase64, imageRejection, journalHeader, makeThumbnail, processSiteImage, resetImagePipeline, resizeImage,
  siteImageRefOf, sniffBytes, sniffImage, supportsResizeOnDecode,
} from "@/lib/image";
import { gcSiteImages, getPhoto, photoKeyOf, putPhoto, putPhotoWithId } from "@/lib/photoStore";
import { gcUnusedSiteImages, resetSiteMedia, storeSiteImage } from "@/lib/siteMedia";
import { collectMedia } from "@/lib/dataExport";
import { importMedia, MEDIA_DATA_MAX } from "@/lib/dataImport";
import { imageErrorKey } from "@/components/site/siteImageImport";
import type { Garden } from "@/types/garden";
import type { SiteImage } from "@/types/site";

/**
 * The aerial image pipeline (docs/design/property-map.md §5, §14, §18 PR 4):
 * header checks before any decode, re-encoding, source-addressed refs,
 * first write wins, strict backup media, GC that never touches journal photos.
 * createImageBitmap and the canvas are stubs: the decode calls are counted.
 */

const FIX = path.join(__dirname, "fixtures", "images");
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(FIX, name)));
const blobOf = (bytes: Uint8Array, type = "") => new Blob([bytes as BlobPart], { type });
const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const bytesOf = async (blob: Blob | null) => new Uint8Array(await blob!.arrayBuffer());

const PLAIN_JPEG = fixture("plain.jpg");
const TINY_PNG = fixture("tiny.png");

/** A copy of a JPEG with its SOF0 dimensions replaced (header-only: the fixtures for the pixel caps). */
function jpegWithSize(src: Uint8Array, w: number, h: number): Uint8Array {
  const b = src.slice();
  let i = 2;
  while (i < b.length) {
    const m = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m === 0xc0 || m === 0xc2) {
      b[i + 5] = h >> 8; b[i + 6] = h & 255; b[i + 7] = w >> 8; b[i + 8] = w & 255;
      return b;
    }
    i += 2 + len;
  }
  throw new Error("no SOF");
}

/** A PNG with its IHDR dimensions replaced (CRC not fixed: only the header is read before decoding). */
function pngWithSize(w: number, h: number): Uint8Array {
  const b = TINY_PNG.slice();
  const v = new DataView(b.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  return b;
}

interface Pipeline {
  bitmap: ReturnType<typeof vi.fn>;
  closes: number;
  /** Calls whose source is not the probe PNG. */
  fileCalls: () => unknown[][];
  encoded: { mime: string; quality?: number }[];
  /** Every canvas created (released ones have width and height 0). */
  canvases: { width: number; height: number }[];
  /** Pixel count of each canvas when it was created. */
  sizes: number[];
  /** drawImage calls on any canvas. */
  draws: number;
}

/**
 * Stubs createImageBitmap (probe: does it honour resizeWidth?) and an
 * OffscreenCanvas whose convertToBlob returns fixed bytes (`out`).
 */
function installPipeline(opts: {
  probe?: "resize" | "ignore" | "throw"; decodeIgnoresResize?: boolean; dims?: { w: number; h: number }; out?: Uint8Array;
  /** Bytes the JPEG encoder returns, by quality (default: `out`). */
  jpegOut?: (quality: number | undefined) => Uint8Array; noContext?: boolean;
} = {}): Pipeline {
  const probe = opts.probe ?? "resize";
  const dims = opts.dims ?? { w: 64, h: 48 };
  const out = opts.out ?? PLAIN_JPEG;
  const state: Pipeline = { bitmap: vi.fn(), closes: 0, fileCalls: () => [], encoded: [], canvases: [], sizes: [], draws: 0 };
  const close = () => { state.closes += 1; };
  state.bitmap = vi.fn(async (src: Blob, o?: ImageBitmapOptions) => {
    const isProbe = src.type === "image/png" && src.size < 100 && o?.resizeWidth === 1;
    if (isProbe) {
      if (probe === "throw") throw new Error("no options");
      return probe === "resize" ? { width: 1, height: 1, close } : { width: 2, height: 2, close };
    }
    if (o?.resizeWidth && !opts.decodeIgnoresResize) return { width: o.resizeWidth, height: o.resizeHeight, close };
    return { width: dims.w, height: dims.h, close };
  });
  state.fileCalls = () => state.bitmap.mock.calls.filter(([src, o]) => !((src as Blob).size < 100 && (o as ImageBitmapOptions | undefined)?.resizeWidth === 1));
  class FakeCanvas {
    constructor(public width: number, public height: number) {
      state.canvases.push(this);
      state.sizes.push(width * height);
    }
    getContext() {
      if (opts.noContext) return null;
      return { drawImage() { state.draws += 1; }, imageSmoothingEnabled: true, imageSmoothingQuality: "high" };
    }
    async convertToBlob(o: { type: string; quality?: number }) {
      state.encoded.push({ mime: o.type, quality: o.quality });
      if (o.type === "image/png") return blobOf(TINY_PNG, o.type);
      return blobOf(opts.jpegOut ? opts.jpegOut(o.quality) : out, o.type);
    }
  }
  vi.stubGlobal("createImageBitmap", state.bitmap);
  vi.stubGlobal("OffscreenCanvas", FakeCanvas);
  return state;
}

/** Empties the photo store (the module keeps its connection open, so the database is cleared, not deleted). */
async function clearPhotos() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("gardener-photos", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("photos");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const req = db.transaction("photos", "readwrite").objectStore("photos").clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  db.close();
}

beforeEach(async () => {
  resetImagePipeline();
  resetSiteMedia();
  await clearPhotos();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("header sniffing (§5.1: never decode before these pass)", () => {
  it("reads type, dimensions and transparency from the magic bytes", () => {
    expect(sniffBytes(fixture("gps.jpg"))).toMatchObject({ mime: "image/jpeg", width: 64, height: 48, alpha: false, orientation: 1 });
    expect(sniffBytes(TINY_PNG)).toMatchObject({ mime: "image/png", width: 8, height: 6, alpha: false });
    expect(sniffBytes(fixture("alpha.png"))).toMatchObject({ mime: "image/png", width: 8, height: 6, alpha: true });
    expect(sniffBytes(fixture("lossy.webp"))).toMatchObject({ mime: "image/webp", width: 40, height: 30 });
    expect(sniffBytes(fixture("lossless.webp"))).toMatchObject({ mime: "image/webp", width: 41, height: 31 });
    expect(sniffBytes(fixture("alpha.webp"))).toMatchObject({ mime: "image/webp", width: 42, height: 32 });
  });

  it("rejects SVG, HEIC and truncated files by their bytes, whatever the name says", () => {
    expect(sniffBytes(fixture("image.svg"))).toBe("type");
    expect(sniffBytes(fixture("photo.heic"))).toBe("heic");
    expect(sniffBytes(TINY_PNG.subarray(0, 20))).toBe("header");
    // A JPEG cut before its frame header: "more" while bytes are left, "header" for the whole file.
    expect(sniffBytes(PLAIN_JPEG.subarray(0, 4))).toBe("more");
    expect(sniffBytes(new Uint8Array(0))).toBe("type");
  });

  it("rejects 100 MP by its header, before createImageBitmap is called at all", async () => {
    const p = installPipeline();
    const huge = blobOf(fixture("huge-sof.jpg"), "image/jpeg");
    expect(sniffBytes(fixture("huge-sof.jpg"))).toBe("pixels");
    const err = await processSiteImage(huge).catch((e: unknown) => e);
    expect(imageRejection(err)).toBe("pixels");
    expect(p.fileCalls()).toHaveLength(0);
  });

  it("on the canvas path a 20 MP header is refused (16 MP cap), on the resize path it is not", async () => {
    const twenty = blobOf(jpegWithSize(PLAIN_JPEG, 5000, 4000), "image/jpeg");
    await expect(sniffImage(twenty)).resolves.toMatchObject({ width: 5000, height: 4000 });
    expect(imageRejection(await sniffImage(twenty, { canvasPath: true }).catch((e: unknown) => e))).toBe("canvasPixels");
    const p = installPipeline({ probe: "ignore" });
    expect(imageRejection(await processSiteImage(twenty).catch((e: unknown) => e))).toBe("canvasPixels");
    expect(p.fileCalls()).toHaveLength(0);
  });

  it("an SVG renamed to .jpg and a HEIC are refused without a decode, with their own messages", async () => {
    const p = installPipeline();
    const svg = new File([fixture("image.svg") as BlobPart], "garden.jpg", { type: "image/jpeg" });
    const svgErr = await processSiteImage(svg).catch((e: unknown) => e);
    expect(imageRejection(svgErr)).toBe("type");
    const heic = new File([fixture("photo.heic") as BlobPart], "IMG_0001.HEIC", { type: "image/heic" });
    const heicErr = await processSiteImage(heic).catch((e: unknown) => e);
    expect(imageRejection(heicErr)).toBe("heic");
    expect(imageErrorKey(heicErr)).toBe("imageFile.error.heic");
    expect(imageErrorKey(new Error("quota"))).toBe("site.image.storeFailed");
    expect(p.fileCalls()).toHaveLength(0);
    // The journal shares the pipeline and its checks.
    expect(imageRejection(await resizeImage(svg, 1200, 900, 0.75).catch((e: unknown) => e))).toBe("type");
  });

  it("a JPEG that ends before its frame header is damaged", async () => {
    expect(imageRejection(await sniffImage(blobOf(PLAIN_JPEG.subarray(0, 30))).catch((e: unknown) => e))).toBe("header");
  });

  it("refuses a file over 40 MB without reading it", async () => {
    const big = new Blob([new Uint8Array(IMAGE_LIMITS.fileBytes + 1)]);
    const slice = vi.spyOn(Blob.prototype, "slice");
    expect(imageRejection(await sniffImage(big).catch((e: unknown) => e))).toBe("tooBig");
    expect(slice).not.toHaveBeenCalled();
  });
});

describe("resize-on-decode probe (§5.1)", () => {
  it("decodes a tiny PNG to 1 × 1 and caches the answer", async () => {
    const p = installPipeline({ probe: "resize" });
    expect(await supportsResizeOnDecode()).toBe(true);
    expect(await supportsResizeOnDecode()).toBe(true);
    expect(p.bitmap).toHaveBeenCalledTimes(1);
    const [src, o] = p.bitmap.mock.calls[0] as [Blob, ImageBitmapOptions];
    expect(src.type).toBe("image/png");
    expect(o).toMatchObject({ resizeWidth: 1, resizeHeight: 1 });
    expect(p.closes).toBe(1);
  });

  it("is false when the options are ignored or throw", async () => {
    installPipeline({ probe: "ignore" });
    expect(await supportsResizeOnDecode()).toBe(false);
    resetImagePipeline();
    vi.unstubAllGlobals();
    installPipeline({ probe: "throw" });
    expect(await supportsResizeOnDecode()).toBe(false);
  });

  it("belt and braces: a bitmap larger than asked for is closed, the file goes the canvas way and the probe is not repeated", async () => {
    const p = installPipeline({ probe: "resize", decodeIgnoresResize: true, dims: { w: 6000, h: 2000 } });
    const file = blobOf(jpegWithSize(PLAIN_JPEG, 6000, 2000), "image/jpeg");
    const out = await processSiteImage(file);
    // First the resize call (ignored, closed), then the plain decode of the canvas path.
    const calls = p.fileCalls();
    expect(calls).toHaveLength(2);
    expect((calls[0][1] as ImageBitmapOptions).resizeWidth).toBe(3072);
    expect((calls[1][1] as ImageBitmapOptions | undefined)?.resizeWidth).toBeUndefined();
    expect(p.closes).toBeGreaterThanOrEqual(3);
    expect(out.main).toMatchObject({ width: 3072, height: 1024 });
    // The session now takes the canvas path straight away; no second probe.
    expect(await supportsResizeOnDecode()).toBe(false);
    const probes = p.bitmap.mock.calls.length - p.fileCalls().length;
    await processSiteImage(file);
    expect(p.bitmap.mock.calls.length - p.fileCalls().length).toBe(probes);
  });
});

describe("the journal keeps what it took before (§5.1, shared resizeImage)", () => {
  /** An <img> that "decodes" to `w` × `h` (node has none). */
  const images = { created: 0 };
  function stubImageElement(w: number, h: number) {
    images.created = 0;
    class FakeImage {
      constructor() {
        images.created += 1;
      }
      naturalWidth = w;
      naturalHeight = h;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  }
  const gif = (w: number, h: number) => new Uint8Array([...new TextEncoder().encode("GIF89a"), w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0, 0x3b]);
  /** A BMP header: `dib` 40 (32-bit width, signed height) or 12 (16-bit core header). */
  const bmp = (w: number, h: number, dib = 40) => {
    const b = new Uint8Array(54);
    const v = new DataView(b.buffer);
    b[0] = 0x42;
    b[1] = 0x4d;
    v.setUint32(14, dib, true);
    if (dib === 12) {
      v.setUint16(18, w, true);
      v.setUint16(20, h, true);
    } else {
      v.setInt32(18, w, true);
      v.setInt32(22, h, true);
    }
    return b;
  };
  const GIF = gif(10, 8);
  const BMP = bmp(10, -8);

  it("reads GIF and BMP dimensions by header and caps them; cut or invalid headers never throw", () => {
    expect(journalHeader(GIF)).toEqual({ mime: "image/gif", width: 10, height: 8 });
    expect(journalHeader(BMP)).toEqual({ mime: "image/bmp", width: 10, height: 8 });
    expect(journalHeader(bmp(30, 20, 12))).toEqual({ mime: "image/bmp", width: 30, height: 20 });
    expect(journalHeader(gif(65535, 65535))).toBe("pixels");
    expect(journalHeader(bmp(20000, 20000))).toBe("pixels");
    expect(journalHeader(bmp(30000, 1))).toBe("pixels");
    expect(journalHeader(bmp(10, 8, 7))).toBe("header");
    expect(journalHeader(gif(0, 8))).toBe("header");
    expect(journalHeader(PLAIN_JPEG)).toBeNull();
    for (const src of [GIF, BMP, bmp(5, 5, 12)]) for (let cut = 0; cut <= src.length; cut++) expect(() => journalHeader(src.subarray(0, cut))).not.toThrow();
  });

  it("a GIF or BMP with huge header dimensions is refused before any <img> is created", async () => {
    const p = installPipeline();
    stubImageElement(10, 8);
    for (const bytes of [gif(65535, 65535), bmp(20000, 20000), bmp(10, 8, 7)]) {
      const err = await resizeImage(blobOf(bytes, "image/png"), 1200, 900, 0.75, { journal: true }).catch((e: unknown) => e);
      expect(["pixels", "header"]).toContain(imageRejection(err));
    }
    expect(images.created).toBe(0);
    expect(p.draws).toBe(0);
  });

  it("the <img> decodes a Blob typed by the bytes, not by the file's claim", async () => {
    installPipeline();
    stubImageElement(10, 8);
    await resizeImage(blobOf(GIF, "image/png"), 1200, 900, 0.75, { journal: true });
    expect((vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob).type).toBe("image/gif");
  });

  it("an <img> that decodes to 20000 × 20000 (HEIC on Safari: no header we read) is refused with 'pixels' and never drawn", async () => {
    const p = installPipeline();
    stubImageElement(20000, 20000);
    const err = await resizeImage(blobOf(fixture("photo.heic"), "image/heic"), 1200, 900, 0.75, { journal: true }).catch((e: unknown) => e);
    expect(imageRejection(err)).toBe("pixels");
    expect(images.created).toBe(1);
    expect(p.draws).toBe(0);
    stubImageElement(4000, 0);
    expect(imageRejection(await resizeImage(blobOf(fixture("photo.heic"), "image/heic"), 1200, 900, 0.75, { journal: true }).catch((e: unknown) => e))).toBe("header");
  });

  it("a 24 MP photo passes on the canvas path for the journal (its canvases stay under 16 MP); a site image is refused", async () => {
    const p = installPipeline({ probe: "ignore", dims: { w: 6000, h: 4000 } });
    const photo = blobOf(jpegWithSize(PLAIN_JPEG, 6000, 4000), "image/jpeg");
    const blob = await resizeImage(photo, 1200, 900, 0.75, { journal: true });
    expect(await bytesOf(blob)).toEqual(PLAIN_JPEG);
    // Created canvases were recorded before release; none was ever over the cap (largest: the first halving step).
    expect(p.sizes.length).toBeGreaterThan(0);
    expect(Math.max(...p.sizes)).toBeLessThanOrEqual(IMAGE_LIMITS.canvasPixels);
    expect(imageRejection(await processSiteImage(photo).catch((e: unknown) => e))).toBe("canvasPixels");
    expect(imageRejection(await resizeImage(photo, 1200, 900, 0.75).catch((e: unknown) => e))).toBe("canvasPixels");
  });

  it("GIF and BMP go in through an <img> for the journal, never for site images; SVG stays refused", async () => {
    installPipeline();
    stubImageElement(2400, 1800);
    const gif = await resizeImage(blobOf(GIF, "image/gif"), 1200, 900, 0.75, { journal: true });
    expect(await bytesOf(gif)).toEqual(PLAIN_JPEG);
    expect(await bytesOf(await resizeImage(blobOf(BMP, "image/bmp"), 1200, 900, 0.75, { journal: true }))).toEqual(PLAIN_JPEG);
    expect(imageRejection(await processSiteImage(blobOf(GIF, "image/gif")).catch((e: unknown) => e))).toBe("type");
    const svg = new File([fixture("image.svg") as BlobPart], "x.jpg", { type: "image/jpeg" });
    expect(imageRejection(await resizeImage(svg, 1200, 900, 0.75, { journal: true }).catch((e: unknown) => e))).toBe("type");
  });

  it("HEIC: decoded where the browser can (Safari), else the HEIC message", async () => {
    installPipeline();
    stubImageElement(4032, 3024);
    const heic = blobOf(fixture("photo.heic"), "image/heic");
    expect(await bytesOf(await resizeImage(heic, 1200, 900, 0.75, { journal: true }))).toEqual(PLAIN_JPEG);
    class Broken {
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal("Image", Broken);
    expect(imageRejection(await resizeImage(heic, 1200, 900, 0.75, { journal: true }).catch((e: unknown) => e))).toBe("heic");
  });
});

describe("re-encoding and refs (§5.1)", () => {
  it("stores only re-encoded bytes: no EXIF, no GPS, never the original", async () => {
    installPipeline();
    const original = fixture("gps.jpg");
    expect(text(original)).toContain("Exif");
    expect(text(original)).toContain("GardenerTestCam");
    const file = new File([original as BlobPart], "drone.jpg", { type: "image/jpeg" });
    const p = await processSiteImage(file);
    expect(p.main.blob).not.toBe(file);
    await storeSiteImage(p.ref, p.main, p.thumb);
    // Everything written for this image (image and thumbnail) is encoder output.
    for (const ref of [p.ref, `${p.ref}-t`]) {
      const stored = await bytesOf(await getPhoto(ref));
      for (const marker of ["Exif", "GardenerTestCam", "GPS"]) expect(text(stored)).not.toContain(marker);
      expect(stored).toEqual(PLAIN_JPEG);
    }
    expect(p.main).toMatchObject({ mime: "image/jpeg", width: 64, height: 48 });
    expect(p.thumb?.mime).toBe("image/jpeg");
  });

  it("a transparent PNG stays PNG, an opaque one becomes JPEG; the thumbnail is always JPEG 0.8", async () => {
    const p = installPipeline({ dims: { w: 8, h: 6 } });
    const alpha = await processSiteImage(blobOf(fixture("alpha.png"), "image/png"));
    expect(alpha.main.mime).toBe("image/png");
    expect(alpha.thumb?.mime).toBe("image/jpeg");
    expect(await bytesOf(alpha.thumb!.blob)).toEqual(PLAIN_JPEG);
    expect((await processSiteImage(blobOf(TINY_PNG, "image/png"))).main.mime).toBe("image/jpeg");
    expect(p.encoded.some((e) => e.mime === "image/jpeg" && e.quality === IMAGE_LIMITS.quality)).toBe(true);
    expect(p.encoded.filter((e) => e.quality === IMAGE_LIMITS.thumbQuality).every((e) => e.mime === "image/jpeg")).toBe(true);
  });

  it("a thumbnail over 512 KB is retried at 0.6 and dropped when still too big; the backfill makes JPEG too", async () => {
    const big = new Uint8Array(IMAGE_LIMITS.thumbBytes + 1);
    big.set(PLAIN_JPEG);
    installPipeline({ jpegOut: (q) => (q === IMAGE_LIMITS.thumbQuality ? big : PLAIN_JPEG) });
    const retried = await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg"));
    expect(retried.thumb?.blob.size).toBe(PLAIN_JPEG.length);
    vi.unstubAllGlobals();
    resetImagePipeline();
    installPipeline({ jpegOut: (q) => (q === IMAGE_LIMITS.thumbQuality || q === IMAGE_LIMITS.thumbRetryQuality ? big : PLAIN_JPEG) });
    expect((await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg"))).thumb).toBeNull();
    vi.unstubAllGlobals();
    resetImagePipeline();
    const p = installPipeline({ dims: { w: 8, h: 6 } });
    const backfilled = await makeThumbnail(blobOf(fixture("alpha.png"), "image/png"));
    expect(backfilled?.mime).toBe("image/jpeg");
    expect(p.encoded.every((e) => e.mime === "image/jpeg")).toBe(true);
  });

  it("an image still over 6 MB after re-encoding says so (not \"40 MB at most\")", async () => {
    const huge = new Uint8Array(IMAGE_LIMITS.storedBytes + 1);
    huge.set(PLAIN_JPEG);
    installPipeline({ jpegOut: () => huge });
    const err = await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg")).catch((e: unknown) => e);
    expect(imageRejection(err)).toBe("encodedTooBig");
    expect(imageErrorKey(err)).toBe("imageFile.error.encodedTooBig");
  });

  it("releases every canvas it created and closes the bitmap even when drawing fails", async () => {
    const p = installPipeline({ probe: "ignore", dims: { w: 8000, h: 2000 } });
    await processSiteImage(blobOf(jpegWithSize(PLAIN_JPEG, 8000, 2000), "image/jpeg"));
    expect(p.canvases.length).toBeGreaterThan(2);
    expect(p.canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    vi.unstubAllGlobals();
    resetImagePipeline();
    const q = installPipeline({ noContext: true });
    expect(imageRejection(await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg")).catch((e: unknown) => e))).toBe("decode");
    expect(q.closes).toBe(2); // the probe's bitmap and the file's
  });

  it("canvas path: a decoded bitmap that is not what the header said is closed and refused", async () => {
    const p = installPipeline({ probe: "ignore", dims: { w: 4000, h: 4000 } });
    const err = await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg")).catch((e: unknown) => e);
    expect(imageRejection(err)).toBe("decode");
    expect(p.closes).toBe(2);
    expect(p.encoded).toEqual([]);
  });

  it("the ref is the same whatever the encoder makes of it, and a second device's re-pick leaves the stored blob alone", async () => {
    installPipeline({ out: PLAIN_JPEG });
    const file = blobOf(fixture("gps.jpg"), "image/jpeg");
    const first = await processSiteImage(file);
    expect(first.ref).toMatch(/^photo:site-[0-9a-z]{21}$/);
    expect(first.ref).toBe(siteImageRefOf(first.sourceHash, 1));
    expect(siteImageRefOf(first.sourceHash, 2)).not.toBe(first.ref);
    await storeSiteImage(first.ref, first.main, first.thumb);
    const before = await getPhoto(first.ref);

    // Another browser encodes differently: same ref, first write wins.
    vi.unstubAllGlobals();
    resetImagePipeline();
    installPipeline({ out: fixture("gps.jpg") });
    const second = await processSiteImage(file);
    expect(second.ref).toBe(first.ref);
    expect(await bytesOf(second.main.blob)).not.toEqual(await bytesOf(first.main.blob));
    await storeSiteImage(second.ref, second.main, second.thumb);
    expect(await bytesOf(await getPhoto(first.ref))).toEqual(await bytesOf(before));
  });

  it("putPhotoWithId never overwrites an existing key", async () => {
    expect(await putPhotoWithId("photo:site-abcdefgh12", blobOf(PLAIN_JPEG))).toBe(true);
    expect(await putPhotoWithId("photo:site-abcdefgh12", blobOf(TINY_PNG))).toBe(false);
    expect(await bytesOf(await getPhoto("photo:site-abcdefgh12"))).toEqual(PLAIN_JPEG);
  });
});

const REF = "photo:site-aaaaaaaa11";
const REF2 = "photo:site-bbbbbbbb22";

function imageRecord(ref: string, over: Partial<SiteImage> = {}): SiteImage {
  return { ref, sourceHash: "x".repeat(21), processing: 1, mime: "image/jpeg", bytes: 676, widthPx: 64, heightPx: 48, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 0.85, ...over };
}

function gardenWith(image: SiteImage | null, id = "g1"): Garden {
  return {
    id, name: id, season: "2026", createdAt: "", updatedAt: "", beds: [],
    site: { version: 1, objects: [], tombstones: {}, image, northDeg: 0, snap: true, gridCm: 50 },
  } as unknown as Garden;
}

describe("start-up GC (§5.5)", () => {
  it("keeps a live ref's thumbnail, deletes orphans and never touches journal photos", async () => {
    const journal = await putPhoto(blobOf(PLAIN_JPEG));
    for (const r of [REF, `${REF}-t`, `${REF2}-t`, "photo:site-cccccccc33"]) await putPhotoWithId(r, blobOf(PLAIN_JPEG));
    const deleted = await gcUnusedSiteImages(() => [gardenWith(imageRecord(REF))]);
    expect(deleted.sort()).toEqual(["site-bbbbbbbb22-t", "site-cccccccc33"]);
    expect(await getPhoto(REF)).not.toBeNull();
    expect(await getPhoto(`${REF}-t`)).not.toBeNull();
    expect(await getPhoto(journal)).not.toBeNull();
    // Even with no live ref at all, the journal photo stays.
    expect(await gcSiteImages(new Set())).toEqual(expect.arrayContaining(["site-aaaaaaaa11"]));
    expect(await getPhoto(journal)).not.toBeNull();
  });

  it("does nothing on an empty store or with a map from a newer build", async () => {
    await putPhotoWithId(REF, blobOf(PLAIN_JPEG));
    expect(await gcUnusedSiteImages(() => [])).toEqual([]);
    const newer = gardenWith(null);
    (newer.site as unknown as { version: number }).version = 2;
    expect(await gcUnusedSiteImages(() => [newer, gardenWith(null, "g2")])).toEqual([]);
    expect(await getPhoto(REF)).not.toBeNull();
  });

  it("never deletes a blob written this session before the store refers to it", async () => {
    installPipeline();
    const p = await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg"));
    await storeSiteImage(p.ref, p.main, p.thumb);
    // The store does not refer to it yet (the setSiteImage that follows has not run).
    expect(await gcUnusedSiteImages(() => [gardenWith(null)])).toEqual([]);
    expect(await getPhoto(p.ref)).not.toBeNull();
    expect(await getPhoto(`${p.ref}-t`)).not.toBeNull();
    // A backup's media item, written before the store is replaced: kept too.
    expect((await importMedia([{ ref: REF, mime: "image/jpeg", data: bytesToBase64(PLAIN_JPEG) }], new Set([REF]))).media).toBe(1);
    expect(await gcUnusedSiteImages(() => [gardenWith(null)])).toEqual([]);
    // Another session: unreferenced, so gone.
    resetSiteMedia();
    expect((await gcUnusedSiteImages(() => [gardenWith(null)])).sort()).toEqual([photoKeyOf(REF), photoKeyOf(p.ref), `${photoKeyOf(p.ref)}-t`].sort());
  });

  it("reads the gardens after listing the keys: a ref the store gains meanwhile is kept", async () => {
    await putPhotoWithId(REF, blobOf(PLAIN_JPEG));
    let gardens = [gardenWith(null)];
    const gc = gcUnusedSiteImages(() => gardens);
    // The store write lands while the keys are being listed.
    gardens = [gardenWith(imageRecord(REF))];
    expect(await gc).toEqual([]);
    expect(await getPhoto(REF)).not.toBeNull();
  });
});

describe("backup media (§14: untrusted)", () => {
  const referenced = new Set([REF, `${REF}-t`, REF2, `${REF2}-t`]);
  const GIF_REF = "photo:site-eeeeeeee55";
  const item = (ref: string, bytes: Uint8Array, mime = "image/jpeg") => ({ ref, mime, data: bytesToBase64(bytes) });

  it("accepts a valid image, counts one already present and skips everything that does not fit", async () => {
    const p = installPipeline();
    await putPhotoWithId(REF2, blobOf(PLAIN_JPEG));
    const stats = await importMedia([
      item(REF, PLAIN_JPEG),
      item(`${REF}-t`, TINY_PNG, "image/png"),
      item(REF2, PLAIN_JPEG),
      item(`${REF2}-t`, fixture("image.svg")), // wrong magic
      item("photo:site-dddddddd44", PLAIN_JPEG), // no garden refers to it
      item(REF, PLAIN_JPEG), // duplicate in the file
      { ref: "__proto__", mime: "image/jpeg", data: "" },
      { ref: "photo:site-../../x", mime: "image/jpeg", data: "" },
      null,
    ], referenced);
    expect(stats).toEqual({ media: 2, mediaExisting: 1, mediaSkipped: 6 });
    expect(await bytesOf(await getPhoto(REF))).toEqual(PLAIN_JPEG);
    expect(await bytesOf(await getPhoto(`${REF}-t`))).toEqual(TINY_PNG);
    // Only the items that passed every header check were decoded.
    expect(p.bitmap).toHaveBeenCalledTimes(3);
  });

  it("rejects a mime that is not what the bytes say, oversized data before decoding it, and dimensions over the cap", async () => {
    const p = installPipeline();
    const atob = vi.spyOn(globalThis, "atob");
    const oversize = { ref: REF, mime: "image/jpeg", data: "A".repeat(MEDIA_DATA_MAX.image + 4) };
    expect(await importMedia([oversize], referenced)).toEqual({ media: 0, mediaExisting: 0, mediaSkipped: 1 });
    expect(atob).not.toHaveBeenCalled();
    const bigThumb = { ref: `${REF}-t`, mime: "image/jpeg", data: "A".repeat(MEDIA_DATA_MAX.thumb + 4) };
    expect((await importMedia([bigThumb], referenced)).mediaSkipped).toBe(1);
    expect(atob).not.toHaveBeenCalled();

    const stats = await importMedia([
      item(REF, TINY_PNG, "image/jpeg"), // declared JPEG, is a PNG
      item(REF2, jpegWithSize(PLAIN_JPEG, 4000, 100)), // over 3072 px
      item(`${REF}-t`, pngWithSize(1000, 10), "image/png"), // over 768 px for a thumbnail
      { ref: `${REF2}-t`, mime: "image/jpeg", data: "not base64!" },
      // Its own referenced ref: refused for the mime alone (valid JPEG bytes).
      { ref: GIF_REF, mime: "image/gif", data: bytesToBase64(PLAIN_JPEG) },
    ], new Set([...referenced, GIF_REF]));
    expect(stats).toEqual({ media: 0, mediaExisting: 0, mediaSkipped: 5 });
    expect(p.bitmap).not.toHaveBeenCalled();
    // The same item with its real mime is accepted: the mime was the only reason.
    expect((await importMedia([{ ref: GIF_REF, mime: "image/jpeg", data: bytesToBase64(PLAIN_JPEG) }], new Set([GIF_REF]))).media).toBe(1);
    expect(await getPhoto(REF)).toBeNull();
  });

  it("an image the browser cannot decode is skipped; a list over 2000 items is cut", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("corrupt"); }));
    expect((await importMedia([item(REF, PLAIN_JPEG)], referenced)).mediaSkipped).toBe(1);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1, height: 1, close() {} })));
    // 2003 valid items, all referenced: exactly the first 2000 are processed, the rest is skipped unread.
    const refs = Array.from({ length: 2003 }, (_, i) => `photo:site-${i.toString(36).padStart(8, "0")}`);
    const data = bytesToBase64(PLAIN_JPEG);
    const decode = vi.fn(async () => ({ width: 1, height: 1, close() {} }));
    vi.stubGlobal("createImageBitmap", decode);
    const stats = await importMedia(refs.map((ref) => ({ ref, mime: "image/jpeg", data })), new Set(refs));
    expect(stats).toEqual({ media: 2000, mediaExisting: 0, mediaSkipped: 3 });
    expect(decode).toHaveBeenCalledTimes(2000);
    expect(await getPhoto(refs[2000])).toBeNull();
    expect(await importMedia("nope", referenced)).toEqual({ media: 0, mediaExisting: 0, mediaSkipped: 0 });
  });

  it("the caps are what the encoder can store: an image of exactly 6 MiB and a 512 KiB thumbnail survive export → import", async () => {
    installPipeline();
    expect(MEDIA_DATA_MAX.image).toBe(Math.ceil(IMAGE_LIMITS.storedBytes / 3) * 4);
    expect(MEDIA_DATA_MAX.thumb).toBe(Math.ceil(IMAGE_LIMITS.thumbBytes / 3) * 4);
    const atLimit = new Uint8Array(IMAGE_LIMITS.storedBytes);
    atLimit.set(PLAIN_JPEG);
    const thumbAtLimit = new Uint8Array(IMAGE_LIMITS.thumbBytes);
    thumbAtLimit.set(PLAIN_JPEG);
    await putPhotoWithId(REF, blobOf(atLimit, "image/jpeg"));
    await putPhotoWithId(`${REF}-t`, blobOf(thumbAtLimit, "image/jpeg"));
    const { media } = await collectMedia([gardenWith(imageRecord(REF))]);
    expect(media).toHaveLength(2);
    await clearPhotos();
    expect(await importMedia(JSON.parse(JSON.stringify(media)), new Set([REF, `${REF}-t`]))).toEqual({ media: 2, mediaExisting: 0, mediaSkipped: 0 });
    expect((await getPhoto(REF))!.size).toBe(IMAGE_LIMITS.storedBytes);
    // One byte more than the encoder ever stores is refused.
    const over = new Uint8Array(IMAGE_LIMITS.thumbBytes + 1);
    over.set(PLAIN_JPEG);
    expect((await importMedia([{ ref: `${REF2}-t`, mime: "image/jpeg", data: bytesToBase64(over) }], referenced)).mediaSkipped).toBe(1);
  });

  it("strict base64: wrong alphabet, padding or length is null", () => {
    expect(base64ToBytes("QUJD")).toEqual(new Uint8Array([65, 66, 67]));
    expect(base64ToBytes("QUJ")).toBeNull();
    expect(base64ToBytes("QU=D")).toBeNull();
    expect(base64ToBytes("QUJD\n")).toBeNull();
    const big = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(base64ToBytes(bytesToBase64(big))).toEqual(big);
  });

  it("export → import restores the image and its thumbnail under the same refs", async () => {
    installPipeline();
    await putPhotoWithId(REF, blobOf(PLAIN_JPEG, "image/jpeg"));
    await putPhotoWithId(`${REF}-t`, blobOf(TINY_PNG, "image/png"));
    const gardens = [gardenWith(imageRecord(REF)), gardenWith(imageRecord(REF2), "g2")];
    const { media, missing, bytes } = await collectMedia(gardens);
    expect(media.map((m) => m.ref)).toEqual([REF, `${REF}-t`]);
    expect(media.map((m) => m.mime)).toEqual(["image/jpeg", "image/png"]);
    expect(missing).toBe(2); // REF2 and its thumbnail are not on this device
    expect(bytes).toBe(PLAIN_JPEG.length + TINY_PNG.length);

    const backup = JSON.parse(JSON.stringify(media)) as unknown;
    await clearPhotos();
    expect(await getPhoto(REF)).toBeNull();
    expect(await importMedia(backup, new Set([REF, `${REF}-t`]))).toEqual({ media: 2, mediaExisting: 0, mediaSkipped: 0 });
    expect(await bytesOf(await getPhoto(REF))).toEqual(PLAIN_JPEG);
    expect(await bytesOf(await getPhoto(`${REF}-t`))).toEqual(TINY_PNG);
  });
});

it("ImageError carries its reason", () => {
  expect(imageRejection(new ImageError("heic"))).toBe("heic");
  expect(imageRejection(new Error("x"))).toBeNull();
});
