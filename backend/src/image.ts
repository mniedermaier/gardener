/**
 * Image checks for uploaded media (docs/design/property-map.md §15.3).
 *
 * The type comes from the magic bytes, never from the Content-Type header or
 * a name; the pixel size from the JPEG SOF, the PNG IHDR or the WebP
 * VP8/VP8L/VP8X chunk. Nothing is decoded. SVG, HTML, HEIC and every other
 * type are rejected.
 *
 * This is a port of `sniffBytes` in the app's `src/lib/image.ts` (without the
 * EXIF orientation and the alpha flag, which the server does not need). The
 * backend is built on its own (the Docker stage copies `backend/` only), so it
 * cannot import the app's code; `src/test/imageParity.test.ts` runs both over
 * the same files and fails when they disagree. Keep the file free of imports
 * so that test can load it.
 */

export type ServerImageMime = "image/jpeg" | "image/png" | "image/webp";

export interface ServerImageHeader {
  mime: ServerImageMime;
  width: number;
  height: number;
}

/**
 * Why bytes are refused: "type" = not JPEG, PNG or WebP; "heic" = HEIC/HEIF
 * (a type the app rejects with its own message); "header" = the header does
 * not parse or claims a 0 px side; "pixels" = over 60 MP or a side over
 * 20,000 px (the app's import caps).
 */
export type ServerImageRejection = "type" | "heic" | "header" | "pixels";

/** The app's header caps (src/lib/image.ts IMAGE_LIMITS.side / .pixels). */
export const HEADER_LIMITS = { side: 20_000, pixels: 60_000_000 } as const;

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
  for (let at = 8; at + 4 <= boxSize; at += 4) {
    if (at === 12) continue; // minor version
    if (HEIC_BRANDS.has(ascii(b, at, 4))) return true;
  }
  return false;
}

/** JPEG: walks the segments by their lengths to the first SOF (SOF4/8/12 = DHT/JPG/DAC are not frames). */
function jpegSize(b: Uint8Array): { width: number; height: number } | "header" {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return "header";
    let m = b[i + 1];
    while (m === 0xff && i + 2 < b.length) {
      i += 1;
      m = b[i + 1];
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    if (m === 0xd9 || m === 0xda || m === 0x00) return "header";
    if (i + 4 > b.length) return "header";
    const len = u16be(b, i + 2);
    if (len < 2) return "header";
    const isSof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (isSof) {
      if (i + 9 > b.length) return "header";
      return { height: u16be(b, i + 5), width: u16be(b, i + 7) };
    }
    i += 2 + len;
  }
  // The whole body is here: a frame header that is not in it does not exist.
  return "header";
}

function pngSize(b: Uint8Array): { width: number; height: number } | "header" {
  if (b.length < 33 || u32be(b, 8) !== 13 || ascii(b, 12, 4) !== "IHDR") return "header";
  return { width: u32be(b, 16), height: u32be(b, 20) };
}

function webpSize(b: Uint8Array): { width: number; height: number } | "header" {
  if (b.length < 30) return "header";
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return "header";
    return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) return "header";
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  return "header";
}

/** The type and pixel size of a complete image held in memory, or why it is refused. Never decodes. */
export function sniffImageBytes(b: Uint8Array): ServerImageHeader | ServerImageRejection {
  let header: ServerImageHeader;
  if (isJpeg(b)) {
    const size = jpegSize(b);
    if (typeof size === "string") return size;
    header = { mime: "image/jpeg", ...size };
  } else if (isPng(b)) {
    const size = pngSize(b);
    if (typeof size === "string") return size;
    header = { mime: "image/png", ...size };
  } else if (isWebp(b)) {
    const size = webpSize(b);
    if (typeof size === "string") return size;
    header = { mime: "image/webp", ...size };
  } else {
    return isHeic(b) ? "heic" : "type";
  }
  if (!(header.width >= 1 && header.height >= 1)) return "header";
  if (header.width > HEADER_LIMITS.side || header.height > HEADER_LIMITS.side || header.width * header.height > HEADER_LIMITS.pixels) return "pixels";
  return header;
}
