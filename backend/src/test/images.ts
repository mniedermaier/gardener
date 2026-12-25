/**
 * Minimal image files built byte by byte: just enough header for the magic
 * bytes and the pixel size, padded to a chosen length. Nothing here decodes,
 * and neither does the server.
 */

const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

function pad(bytes: number[], length: number | undefined, fill = 0): Buffer {
  const out = Buffer.alloc(Math.max(bytes.length, length ?? 0), fill);
  Buffer.from(bytes).copy(out);
  return out;
}

/** A baseline JPEG: SOI, an APP0 segment, a DQT segment, SOF0 with the size, then filler. */
export function jpeg(width: number, height: number, length?: number, fill = 0): Buffer {
  return pad([
    0xff, 0xd8,
    0xff, 0xe0, ...be16(16), ...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xdb, ...be16(67), 0, ...Array.from({ length: 64 }, () => 1),
    0xff, 0xc0, ...be16(17), 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, ...be16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0,
  ], length, fill);
}

/** A PNG signature and IHDR chunk with the size (RGB, no alpha). */
export function png(width: number, height: number, length?: number): Buffer {
  return pad([
    0x89, ...ascii("PNG"), 0x0d, 0x0a, 0x1a, 0x0a,
    ...be32(13), ...ascii("IHDR"), ...be32(width), ...be32(height), 8, 2, 0, 0, 0, 0, 0, 0, 0,
    ...be32(0), ...ascii("IEND"), 0xae, 0x42, 0x60, 0x82,
  ], length);
}

/** An extended WebP (VP8X) with the canvas size. */
export function webp(width: number, height: number, length?: number): Buffer {
  return pad([
    ...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"),
    ...ascii("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1),
  ], length);
}

export const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
export const html = Buffer.from("<!doctype html><html><body><script>alert(1)</script></body></html>");
/** An ISO-BMFF file with the HEIC brand. */
export const heic = Buffer.from([...be32(24), ...ascii("ftypheic"), 0, 0, 0, 0, ...ascii("mif1heic")]);
