// @vitest-environment node
// jsdom Blobs do not survive structuredClone (fake-indexeddb stores them as {}); Node Blobs do.
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  IMAGE_LIMITS, ImageError, base64ToBytes, bytesToBase64, imageRejection, processSiteImage, resetImagePipeline, resizeImage,
  siteImageRefOf, sniffBytes, sniffImage, supportsResizeOnDecode,
} from "@/lib/image";
import { gcSiteImages, getPhoto, putPhoto, putPhotoWithId } from "@/lib/photoStore";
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
}

/**
 * Stubs createImageBitmap (probe: does it honour resizeWidth?) and an
 * OffscreenCanvas whose convertToBlob returns fixed bytes (`out`).
 */
function installPipeline(opts: { probe?: "resize" | "ignore" | "throw"; decodeIgnoresResize?: boolean; dims?: { w: number; h: number }; out?: Uint8Array } = {}): Pipeline {
  const probe = opts.probe ?? "resize";
  const dims = opts.dims ?? { w: 64, h: 48 };
  const out = opts.out ?? PLAIN_JPEG;
  const state: Pipeline = { bitmap: vi.fn(), closes: 0, fileCalls: () => [], encoded: [] };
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
    constructor(public width: number, public height: number) {}
    getContext() {
      return { drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: "high" };
    }
    async convertToBlob(o: { type: string; quality?: number }) {
      state.encoded.push({ mime: o.type, quality: o.quality });
      return blobOf(o.type === "image/png" ? TINY_PNG : out, o.type);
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
    await processSiteImage(blobOf(PLAIN_JPEG, "image/jpeg"));
    expect(p.bitmap.mock.calls.length - p.fileCalls().length).toBe(probes);
  });
});

describe("re-encoding and refs (§5.1)", () => {
  it("stores only re-encoded bytes: no EXIF, no GPS, never the original", async () => {
    installPipeline();
    const original = fixture("gps.jpg");
    expect(text(original)).toContain("Exif");
    expect(text(original)).toContain("GardenerTestCam");
    const file = new File([original as BlobPart], "drone.jpg", { type: "image/jpeg" });
    const put = vi.spyOn(await import("@/lib/photoStore"), "putPhotoWithId");
    const p = await processSiteImage(file);
    expect(p.main.blob).not.toBe(file);
    await storeSiteImage(p.ref, p.main, p.thumb);
    const stored = await bytesOf(await getPhoto(p.ref));
    for (const marker of ["Exif", "GardenerTestCam", "GPS"]) expect(text(stored)).not.toContain(marker);
    expect(stored).toEqual(PLAIN_JPEG);
    for (const [, blob] of put.mock.calls) expect(blob).not.toBe(file);
    expect(p.main).toMatchObject({ mime: "image/jpeg", width: 64, height: 48 });
    expect(p.thumb.mime).toBe("image/jpeg");
  });

  it("a transparent PNG stays PNG, an opaque one becomes JPEG", async () => {
    const p = installPipeline({ dims: { w: 8, h: 6 } });
    expect((await processSiteImage(blobOf(fixture("alpha.png"), "image/png"))).main.mime).toBe("image/png");
    expect((await processSiteImage(blobOf(TINY_PNG, "image/png"))).main.mime).toBe("image/jpeg");
    expect(p.encoded.some((e) => e.mime === "image/jpeg" && e.quality === IMAGE_LIMITS.quality)).toBe(true);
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
    const deleted = await gcUnusedSiteImages([gardenWith(imageRecord(REF))]);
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
    expect(await gcUnusedSiteImages([])).toEqual([]);
    const newer = gardenWith(null);
    (newer.site as unknown as { version: number }).version = 2;
    expect(await gcUnusedSiteImages([newer, gardenWith(null, "g2")])).toEqual([]);
    expect(await getPhoto(REF)).not.toBeNull();
  });
});

describe("backup media (§14: untrusted)", () => {
  const referenced = new Set([REF, `${REF}-t`, REF2, `${REF2}-t`]);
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
      { ref: `${REF2}-t`, mime: "image/gif", data: bytesToBase64(PLAIN_JPEG) },
    ], referenced);
    expect(stats).toEqual({ media: 0, mediaExisting: 0, mediaSkipped: 5 });
    expect(p.bitmap).not.toHaveBeenCalled();
    expect(await getPhoto(REF)).toBeNull();
  });

  it("an image the browser cannot decode is skipped; a list over 2000 items is cut", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("corrupt"); }));
    expect((await importMedia([item(REF, PLAIN_JPEG)], referenced)).mediaSkipped).toBe(1);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1, height: 1, close() {} })));
    const many = Array.from({ length: 2003 }, () => null);
    expect((await importMedia(many, referenced)).mediaSkipped).toBe(2003);
    expect(await importMedia("nope", referenced)).toEqual({ media: 0, mediaExisting: 0, mediaSkipped: 0 });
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
