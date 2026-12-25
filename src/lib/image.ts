import type { SiteImageMime } from "@/types/site";
import { hashString, sampleHash } from "./hash";

/**
 * Image files from the user (docs/design/property-map.md §5.1): checked by
 * their bytes before anything decodes them, then always re-encoded.
 *
 * - `sniffImage` reads the header only: the type comes from the magic bytes
 *   (never from `file.type` or the name), the pixel size from the JPEG SOF,
 *   the PNG IHDR or the WebP VP8/VP8L/VP8X chunk. SVG, HEIC and everything
 *   else are rejected, as are headers that cannot be parsed and sizes over
 *   the caps, without decoding a single pixel.
 * - `resizeImage` / `processSiteImage` decode through `createImageBitmap`
 *   (resized on decode where the browser supports it, else through a canvas
 *   with a lower pixel cap) and encode a new file. The original bytes are
 *   never stored, so EXIF, GPS positions, camera serials and XMP are gone.
 */

export const PROCESSING_VERSION = 1;

const MB = 1024 * 1024;

export const IMAGE_LIMITS = {
  /** Largest file accepted at all. */
  fileBytes: 40 * MB,
  /** Largest header pixel count and side (resize-on-decode path). */
  pixels: 60_000_000,
  side: 20_000,
  /** The canvas fallback decodes at full size: iOS caps a canvas at about 16.7 MP. */
  canvasPixels: 16_000_000,
  /** Stored site image: long edge, JPEG quality, hard cap (re-encoded at `retryQuality` above it). */
  edge: 3072,
  quality: 0.82,
  retryQuality: 0.7,
  storedBytes: 6 * MB,
  /** A PNG with transparency stays PNG below this size. */
  pngBytes: 3 * MB,
  /** Thumbnail (dashboard, list view): always JPEG, retried at `thumbRetryQuality`, never stored above `thumbBytes`. */
  thumbEdge: 768,
  thumbQuality: 0.8,
  thumbRetryQuality: 0.6,
  thumbBytes: 512 * 1024,
} as const;

/** What the header says. `width` × `height` are as stored (before the EXIF orientation). */
export interface ImageHeader {
  mime: SiteImageMime;
  width: number;
  height: number;
  /** PNG with an alpha channel or a tRNS chunk. */
  alpha: boolean;
  /** EXIF orientation of a JPEG (1–8; 5–8 swap width and height on display). */
  orientation: number;
}

export type ImageRejection =
  /** Over 40 MB. */
  | "tooBig"
  /** Still over the stored-size cap (6 MB) after re-encoding: a picture too detailed to store. */
  | "encodedTooBig"
  /** Not JPEG, PNG or WebP (SVG included). */
  | "type"
  /** HEIC/HEIF: rejected with its own message (§5.1). */
  | "heic"
  /** The header does not parse (or claims a 0 px side). */
  | "header"
  /** Over 60 MP or a side over 20,000 px. */
  | "pixels"
  /** Over 16 MP on a device that decodes through a canvas. */
  | "canvasPixels"
  /** The browser could not decode or encode it. */
  | "decode";

export class ImageError extends Error {
  constructor(public readonly reason: ImageRejection) {
    super(`image rejected: ${reason}`);
    this.name = "ImageError";
  }
}

export const imageRejection = (e: unknown): ImageRejection | null => (e instanceof ImageError ? e.reason : null);

// --- header ----------------------------------------------------------------------------------

/** The bytes `sniffImage` reads first (and backup media are sniffed over). */
export const HEAD_BYTES = 64 * 1024;
/** A JPEG whose APPn segments (EXIF thumbnail, ICC profile) push the SOF past 64 KB is read this far. */
const JPEG_SCAN_BYTES = 1024 * 1024;
const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1"]);

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const u16be = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32be = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const u24le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);

function isJpeg(b: Uint8Array) {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}
function isPng(b: Uint8Array) {
  return b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
}
function isWebp(b: Uint8Array) {
  return b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP";
}
function isHeic(b: Uint8Array) {
  if (b.length < 12 || ascii(b, 4, 4) !== "ftyp") return false;
  const boxSize = Math.min(u32be(b, 0), b.length, 256);
  // The major brand, then the compatible brands.
  for (let at = 8; at + 4 <= boxSize; at += 4) {
    if (at === 12) continue; // minor version
    if (HEIC_BRANDS.has(ascii(b, at, 4))) return true;
  }
  return false;
}

/** EXIF orientation from an APP1 "Exif\0\0" segment's IFD0, else 1. */
function exifOrientation(b: Uint8Array, start: number, end: number): number {
  if (end - start < 14 || ascii(b, start, 4) !== "Exif" || b[start + 4] !== 0 || b[start + 5] !== 0) return 1;
  const tiff = start + 6;
  const le = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  if (!le && !(b[tiff] === 0x4d && b[tiff + 1] === 0x4d)) return 1;
  const r16 = (at: number) => (le ? b[at] | (b[at + 1] << 8) : u16be(b, at));
  const r32 = (at: number) => (le ? (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 16777216 : u32be(b, at));
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const count = r16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) break;
    if (r16(entry) === 0x0112) {
      const v = r16(entry + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

/** JPEG: walks the segments by their lengths to the first SOF (SOF4/8/12 = DHT/JPG/DAC are not frames). */
function jpegHeader(b: Uint8Array): { width: number; height: number; orientation: number } | "header" | "more" {
  let i = 2;
  let orientation = 1;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return "header";
    let m = b[i + 1];
    // Fill bytes.
    while (m === 0xff && i + 2 < b.length) {
      i += 1;
      m = b[i + 1];
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    // End of image or start of scan before a frame header: nothing to measure.
    if (m === 0xd9 || m === 0xda || m === 0x00) return "header";
    if (i + 4 > b.length) return "more";
    const len = u16be(b, i + 2);
    if (len < 2) return "header";
    const isSof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (isSof) {
      if (i + 9 > b.length) return "more";
      return { height: u16be(b, i + 5), width: u16be(b, i + 7), orientation };
    }
    if (m === 0xe1) {
      const end = i + 2 + len;
      if (end > b.length) return "more";
      const o = exifOrientation(b, i + 4, end);
      if (o !== 1) orientation = o;
    }
    i += 2 + len;
  }
  return "more";
}

function pngHeader(b: Uint8Array): { width: number; height: number; alpha: boolean } | "header" {
  // The IHDR chunk must come first: length 13, type IHDR.
  if (b.length < 33 || u32be(b, 8) !== 13 || ascii(b, 12, 4) !== "IHDR") return "header";
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  const colourType = b[25];
  let alpha = colourType === 4 || colourType === 6;
  // A tRNS chunk before the image data makes a palette or grey image transparent.
  for (let at = 33; !alpha && at + 8 <= b.length;) {
    const len = u32be(b, at);
    const type = ascii(b, at + 4, 4);
    if (type === "IDAT" || type === "IEND") break;
    if (type === "tRNS") alpha = true;
    at += 12 + len;
  }
  return { width, height, alpha };
}

function webpHeader(b: Uint8Array): { width: number; height: number; alpha: boolean } | "header" {
  if (b.length < 30) return "header";
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 ") {
    // Key frame start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return "header";
    return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff, alpha: false };
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) return "header";
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alpha: ((bits >>> 28) & 1) === 1 };
  }
  if (chunk === "VP8X") return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, alpha: (b[20] & 0x10) !== 0 };
  return "header";
}

/**
 * The header of an image held in memory (a backup's media item, the first
 * bytes of a file), or why it is rejected. Never decodes. "more" = a JPEG
 * whose frame header lies past the bytes given.
 */
export function sniffBytes(b: Uint8Array): ImageHeader | Exclude<ImageRejection, "tooBig" | "canvasPixels" | "decode"> | "more" {
  let header: ImageHeader;
  if (isJpeg(b)) {
    const h = jpegHeader(b);
    if (typeof h === "string") return h;
    header = { mime: "image/jpeg", width: h.width, height: h.height, alpha: false, orientation: h.orientation };
  } else if (isPng(b)) {
    const h = pngHeader(b);
    if (typeof h === "string") return h;
    header = { mime: "image/png", ...h, orientation: 1 };
  } else if (isWebp(b)) {
    const h = webpHeader(b);
    if (typeof h === "string") return h;
    header = { mime: "image/webp", ...h, orientation: 1 };
  } else {
    return isHeic(b) ? "heic" : "type";
  }
  if (!(header.width >= 1 && header.height >= 1)) return "header";
  if (header.width > IMAGE_LIMITS.side || header.height > IMAGE_LIMITS.side || header.width * header.height > IMAGE_LIMITS.pixels) return "pixels";
  return header;
}

async function readBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Validates a file before anything decodes it (§5.1): size ≤ 40 MB, the type
 * by magic bytes, the pixel size from the header (≤ 60 MP, ≤ 20,000 px per
 * side; `canvasPath` adds the 16 MP cap of the canvas fallback). Reads the
 * first 64 KB (a JPEG with large metadata segments up to 1 MiB). Throws an
 * ImageError.
 */
export async function sniffImage(file: Blob, opts: { canvasPath?: boolean } = {}): Promise<ImageHeader> {
  if (file.size > IMAGE_LIMITS.fileBytes) throw new ImageError("tooBig");
  let result = sniffBytes(await readBytes(file.slice(0, HEAD_BYTES)));
  if (result === "more" && file.size > HEAD_BYTES) result = sniffBytes(await readBytes(file.slice(0, JPEG_SCAN_BYTES)));
  if (result === "more") throw new ImageError("header");
  if (typeof result === "string") throw new ImageError(result);
  if (opts.canvasPath && result.width * result.height > IMAGE_LIMITS.canvasPixels) throw new ImageError("canvasPixels");
  return result;
}

// --- decoding path ----------------------------------------------------------------------------

/** A 2 × 2 PNG: the probe for resize-on-decode (a Blob, the same kind of input as a real file). */
const PROBE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4z8DwnwGM/zMwAAAf7gP9NRsAMwAAAABJRU5ErkJggg==";

let resizeProbe: Promise<boolean> | null = null;

/**
 * Does `createImageBitmap` honour `resizeWidth`/`resizeHeight` for a Blob?
 * Decodes the embedded 2 × 2 PNG at 1 × 1, once per session. Browsers that
 * ignore the option return 2 × 2, browsers without the options bag throw:
 * both mean the canvas path.
 */
export function supportsResizeOnDecode(): Promise<boolean> {
  if (!resizeProbe) {
    resizeProbe = (async () => {
      if (typeof createImageBitmap !== "function") return false;
      try {
        const bin = atob(PROBE_PNG);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { resizeWidth: 1, resizeHeight: 1 });
        const ok = bitmap.width === 1 && bitmap.height === 1;
        bitmap.close?.();
        return ok;
      } catch {
        return false;
      }
    })();
  }
  return resizeProbe;
}

/** Tests only: forget the probe result. */
export function resetImagePipeline(): void {
  resizeProbe = null;
}

/** The largest size within `maxW` × `maxH` with the same aspect ratio (never enlarged). */
function fitSize(w: number, h: number, maxW: number, maxH: number): { width: number; height: number } {
  const k = Math.min(1, maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function makeCanvas(width: number, height: number): { canvas: Canvas; ctx: Ctx } {
  let canvas: Canvas;
  if (typeof OffscreenCanvas !== "undefined") canvas = new OffscreenCanvas(width, height);
  else {
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d") as Ctx | null;
  if (!ctx) throw new ImageError("decode");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return { canvas, ctx };
}

function encode(canvas: Canvas, mime: "image/jpeg" | "image/png", quality: number): Promise<Blob> {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type: mime, quality });
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new ImageError("decode"))), mime, quality);
  });
}

/** Frees a canvas's backing store at once (Safari keeps it until GC and caps the total). */
function release(canvas: Canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Halves until within 2× of the target, then the last step: a smooth
 * downscale where resize-on-decode is missing (Safari). The largest canvas
 * this creates (the first step) is checked against the canvas cap; every
 * intermediate canvas is released as soon as the next one is drawn.
 */
function downscale(source: CanvasImageSource & { width: number; height: number }, width: number, height: number): Canvas {
  let w = source.width;
  let h = source.height;
  const steps: { w: number; h: number }[] = [];
  while (w / 2 >= width * 1.5 && h / 2 >= height * 1.5) {
    w = Math.round(w / 2);
    h = Math.round(h / 2);
    steps.push({ w, h });
  }
  const largest = steps[0] ?? { w: width, h: height };
  if (largest.w * largest.h > IMAGE_LIMITS.canvasPixels) throw new ImageError("canvasPixels");
  let src: CanvasImageSource & { width: number; height: number } = source;
  let prev: Canvas | null = null;
  for (const step of steps) {
    const next = makeCanvas(step.w, step.h);
    next.ctx.drawImage(src, 0, 0, step.w, step.h);
    if (prev) release(prev);
    prev = next.canvas;
    src = next.canvas;
  }
  const out = makeCanvas(width, height);
  out.ctx.drawImage(src, 0, 0, width, height);
  if (prev) release(prev);
  return out.canvas;
}

/** Display size: EXIF orientations 5–8 turn the picture by 90°. */
const oriented = (h: ImageHeader) => (h.orientation >= 5 ? { w: h.height, h: h.width } : { w: h.width, h: h.height });

/**
 * Decodes `file` to a canvas of at most `maxW` × `maxH` (EXIF orientation
 * applied). The resize path decodes at the target size; a bitmap larger than
 * asked for (a browser that ignored the options) is closed at once, the
 * session switches to the canvas path and the file goes through it. On the
 * canvas path the decoded bitmap must match the header (turned or not) and
 * every canvas stays under the 16 MP cap. Bitmaps are closed in every case.
 */
async function decodeFitted(file: Blob, header: ImageHeader, maxW: number, maxH: number, canvasCap = true): Promise<Canvas> {
  if (typeof createImageBitmap !== "function") throw new ImageError("decode");
  const { w, h } = oriented(header);
  const target = fitSize(w, h, maxW, maxH);
  if (await supportsResizeOnDecode()) {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: target.width, resizeHeight: target.height, resizeQuality: "high" });
    } catch {
      throw new ImageError("decode");
    }
    try {
      const aspectOff = Math.abs(bitmap.width / bitmap.height - target.width / target.height) > 0.01 * (target.width / target.height);
      if (bitmap.width <= target.width + 1 && bitmap.height <= target.height + 1 && !aspectOff) {
        const out = makeCanvas(bitmap.width, bitmap.height);
        out.ctx.drawImage(bitmap, 0, 0);
        return out.canvas;
      }
    } finally {
      bitmap.close?.();
    }
    // Belt and braces (§5.1): never drawn at the unexpected size.
    resizeProbe = Promise.resolve(false);
  }
  // Site images: the canvas path's header cap (§5.1); the journal relies on downscale's cap on what it creates.
  if (canvasCap && header.width * header.height > IMAGE_LIMITS.canvasPixels) throw new ImageError("canvasPixels");
  let full: ImageBitmap;
  try {
    full = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // Engines without the options bag (older Safari) apply the EXIF orientation by default.
    try {
      full = await createImageBitmap(file);
    } catch {
      throw new ImageError("decode");
    }
  }
  try {
    // Belt and braces: the pixels decoded are the pixels the header announced (either way round).
    const matches = (full.width === header.width && full.height === header.height) || (full.width === header.height && full.height === header.width);
    if (!matches) throw new ImageError("decode");
    const t = fitSize(full.width, full.height, maxW, maxH);
    return downscale(full, t.width, t.height);
  } finally {
    full.close?.();
  }
}

/**
 * Journal photos in formats the site pipeline does not take (GIF, BMP, …):
 * decoded by an <img> as the journal always did and drawn straight into a
 * canvas of the target size (the only canvas created). SVG stays refused.
 */
function decodeWithImageElement(file: Blob, maxW: number, maxH: number): Promise<Canvas> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        // The decoded size gets the same caps as a header (HEIC has none we read): nothing over them is drawn.
        if (!(w >= 1 && h >= 1)) throw new ImageError("header");
        if (w > IMAGE_LIMITS.side || h > IMAGE_LIMITS.side || w * h > IMAGE_LIMITS.pixels) throw new ImageError("pixels");
        const t = fitSize(w, h, maxW, maxH);
        const out = makeCanvas(t.width, t.height);
        out.ctx.drawImage(img, 0, 0, t.width, t.height);
        resolve(out.canvas);
      } catch (e) {
        reject(e instanceof ImageError ? e : new ImageError("decode"));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new ImageError("decode"));
    };
    img.src = url;
  });
}

/**
 * The path a file will take: the canvas fallback adds its pixel cap to the
 * header check (site images, strict). `canvasCap: false` (journal) leaves the
 * cap to the canvases actually created (downscale's first step).
 */
async function checkedHeader(file: Blob, canvasCap = true): Promise<ImageHeader> {
  return sniffImage(file, { canvasPath: canvasCap && !(await supportsResizeOnDecode()) });
}

export interface EncodedImage {
  blob: Blob;
  mime: SiteImageMime;
  width: number;
  height: number;
}

async function encodeJpegCapped(canvas: Canvas, quality: number, capBytes: number): Promise<Blob> {
  let blob = await encode(canvas, "image/jpeg", quality);
  if (blob.size > capBytes) blob = await encode(canvas, "image/jpeg", IMAGE_LIMITS.retryQuality);
  if (blob.size > capBytes) throw new ImageError("encodedTooBig");
  return blob;
}

/**
 * The shared resize (journal photos, site images): header checks, decode
 * within `maxW` × `maxH`, re-encode as JPEG (`keepPng`: a transparent PNG
 * stays PNG while under 3 MB). Throws an ImageError.
 *
 * `journal`: what the journal took before the shared pipeline still goes in —
 * no 16 MP header cap on the canvas path (the canvases created are capped
 * instead, so a 24 MP phone photo passes), and GIF, BMP and HEIC (where the
 * browser decodes it, Safari) through an <img>, as before. SVG stays refused.
 */
export async function resizeImage(file: Blob, maxW: number, maxH: number, quality: number, opts: { keepPng?: boolean; journal?: boolean } = {}): Promise<Blob> {
  const journal = opts.journal === true;
  let header: ImageHeader;
  try {
    header = await checkedHeader(file, !journal);
  } catch (e) {
    const reason = imageRejection(e);
    if (!journal || (reason !== "heic" && reason !== "type")) throw e;
    // GIF / BMP: by magic bytes, with their header dimensions under the same caps before anything decodes.
    let mime = "image/heic";
    if (reason === "type") {
      const extra = journalHeader(await readBytes(file.slice(0, 64)));
      if (extra === null) throw e;
      if (typeof extra === "string") throw new ImageError(extra);
      mime = extra.mime;
    }
    // HEIC: Safari decodes it (as the journal's <img> always did); elsewhere the HEIC message stays.
    let canvas: Canvas;
    try {
      // Typed by what the bytes are, not by what the file claims.
      canvas = await decodeWithImageElement(new Blob([file], { type: mime }), maxW, maxH);
    } catch (decodeError) {
      throw reason === "heic" && imageRejection(decodeError) === "decode" ? e : decodeError;
    }
    try {
      return await encodeJpegCapped(canvas, quality, IMAGE_LIMITS.storedBytes);
    } finally {
      release(canvas);
    }
  }
  const canvas = await decodeFitted(file, header, maxW, maxH, !journal);
  try {
    return (await encodeCanvas(canvas, header, quality, opts.keepPng === true)).blob;
  } finally {
    release(canvas);
  }
}

/**
 * The journal's extra formats by magic bytes, with their header dimensions:
 * GIF (logical screen, bytes 6–9 LE) and BMP (BITMAPCOREHEADER 16-bit or a
 * 40+ byte info header with 32-bit width and |height|). Null when the bytes
 * are neither; a rejection when the header is cut short, invalid or over the
 * pixel caps. Never throws.
 */
export function journalHeader(b: Uint8Array): { mime: "image/gif" | "image/bmp"; width: number; height: number } | "header" | "pixels" | null {
  let mime: "image/gif" | "image/bmp";
  let width: number;
  let height: number;
  if (b.length >= 6 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) {
    if (b.length < 10) return "header";
    mime = "image/gif";
    width = b[6] | (b[7] << 8);
    height = b[8] | (b[9] << 8);
  } else if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) {
    if (b.length < 26) return "header";
    mime = "image/bmp";
    const dib = (b[14] | (b[15] << 8) | (b[16] << 16)) + b[17] * 16777216;
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (dib === 12) {
      width = view.getUint16(18, true);
      height = view.getUint16(20, true);
    } else if (dib >= 40 && dib <= 124) {
      width = view.getInt32(18, true);
      height = Math.abs(view.getInt32(22, true));
    } else {
      return "header";
    }
  } else {
    return null;
  }
  if (!(width >= 1 && height >= 1)) return "header";
  if (width > IMAGE_LIMITS.side || height > IMAGE_LIMITS.side || width * height > IMAGE_LIMITS.pixels) return "pixels";
  return { mime, width, height };
}

async function encodeCanvas(canvas: Canvas, header: ImageHeader, quality: number, keepPng: boolean): Promise<EncodedImage> {
  if (keepPng && header.mime === "image/png" && header.alpha) {
    const png = await encode(canvas, "image/png", 1);
    if (png.size <= IMAGE_LIMITS.pngBytes) return { blob: png, mime: "image/png", width: canvas.width, height: canvas.height };
  }
  return { blob: await encodeJpegCapped(canvas, quality, IMAGE_LIMITS.storedBytes), mime: "image/jpeg", width: canvas.width, height: canvas.height };
}

/**
 * The thumbnail (§5.1 item 3): always JPEG at 0.8 (0.6 when that is over
 * 512 KB), whatever the main image's type, so it always fits the backup's
 * thumbnail cap. Null when even that is too big: the image itself serves.
 */
async function thumbnailOf(canvas: Canvas): Promise<EncodedImage | null> {
  const t = fitSize(canvas.width, canvas.height, IMAGE_LIMITS.thumbEdge, IMAGE_LIMITS.thumbEdge);
  const same = t.width === canvas.width && t.height === canvas.height;
  const small = same ? canvas : downscale(canvas, t.width, t.height);
  try {
    let blob = await encode(small, "image/jpeg", IMAGE_LIMITS.thumbQuality);
    if (blob.size > IMAGE_LIMITS.thumbBytes) blob = await encode(small, "image/jpeg", IMAGE_LIMITS.thumbRetryQuality);
    if (blob.size > IMAGE_LIMITS.thumbBytes) return null;
    return { blob, mime: "image/jpeg", width: small.width, height: small.height };
  } finally {
    if (!same) release(small);
  }
}

// --- site images ---------------------------------------------------------------------------

/** The ref of a site image (§5.1): from the ORIGINAL file's source hash and the pipeline version, so every device derives the same one. */
export function siteImageRefOf(sourceHash: string, processing = PROCESSING_VERSION): string {
  return `photo:site-${hashString(`${sourceHash}|p${processing}`)}`;
}

export interface ProcessedSiteImage {
  /** "photo:site-<h>" for this file and PROCESSING_VERSION. */
  ref: string;
  sourceHash: string;
  header: ImageHeader;
  /** ≤ 3072 px, metadata-free. */
  main: EncodedImage;
  /** ≤ 768 px JPEG, stored under ref + "-t"; null when it would not fit its cap. */
  thumb: EncodedImage | null;
}

/**
 * An aerial image file → its ref, source hash and the two re-encoded blobs
 * (§5.1). The header is checked before anything decodes; the original bytes
 * go nowhere but into the hash. Throws an ImageError.
 */
export async function processSiteImage(file: Blob): Promise<ProcessedSiteImage> {
  const header = await checkedHeader(file);
  const sourceHash = await sampleHash(file, { w: header.width, h: header.height });
  const canvas = await decodeFitted(file, header, IMAGE_LIMITS.edge, IMAGE_LIMITS.edge);
  try {
    const main = await encodeCanvas(canvas, header, IMAGE_LIMITS.quality, true);
    const thumb = await thumbnailOf(canvas);
    return { ref: siteImageRefOf(sourceHash), sourceHash, header, main, thumb };
  } finally {
    release(canvas);
  }
}

/** A thumbnail for a stored site image that has none (old data, a backup without it): JPEG, as on import. */
export async function makeThumbnail(stored: Blob): Promise<EncodedImage | null> {
  const header = await checkedHeader(stored);
  const canvas = await decodeFitted(stored, header, IMAGE_LIMITS.thumbEdge, IMAGE_LIMITS.thumbEdge);
  try {
    return await thumbnailOf(canvas);
  } finally {
    release(canvas);
  }
}

// --- base64 (backup media) -----------------------------------------------------------------

/** Base64 in 32 KB chunks (a 2 MB string through one String.fromCharCode would overflow the stack). */
export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Strict base64 → bytes, or null (wrong alphabet, padding or length). */
export function base64ToBytes(data: string): Uint8Array | null {
  if (data.length % 4 !== 0 || !BASE64_RE.test(data)) return null;
  try {
    const bin = atob(data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export { readBytes as readBlobBytes };
