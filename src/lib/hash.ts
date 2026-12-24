/**
 * Small non-cryptographic hashes shared by the normaliser (lib/plantings.ts)
 * and the property map (lib/site.ts, docs/design/property-map.md §3.3).
 *
 * cyrb53 is fast and well distributed but NOT collision-resistant: no security
 * decision may rest on it. Refs derived from it are guarded by the
 * never-overwrite rule instead (photoStore.putPhotoWithId).
 */

/** cyrb53: a fast 53-bit string hash (public domain). */
export function cyrb53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** cyrb53 over bytes instead of UTF-16 code units. */
function cyrb53Bytes(bytes: Uint8Array, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const SEED_A = 0;
const SEED_B = 0x9e3779b9;
const SHIFT_53 = BigInt(2) ** BigInt(53);

/** Two 53-bit halves as one 106-bit number in base36, always 21 characters. */
function join106(a: number, b: number): string {
  return (BigInt(a) * SHIFT_53 + BigInt(b)).toString(36).padStart(21, "0");
}

/** cyrb53 with two seeds over bytes: 106 bits, 21 base36 characters. */
export function hashBytes(bytes: Uint8Array): string {
  return join106(cyrb53Bytes(bytes, SEED_A), cyrb53Bytes(bytes, SEED_B));
}

/** cyrb53 with two seeds over a string: 106 bits, 21 base36 characters. */
export function hashString(str: string): string {
  return join106(cyrb53(str, SEED_A), cyrb53(str, SEED_B));
}

const MIB = 1024 * 1024;

async function readBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  // Older WebViews: Blob.arrayBuffer arrived late.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * The source hash of an image file (design §3.3): hashBytes over
 * size ‖ width ‖ height ‖ first 1 MiB ‖ last 1 MiB, with width × height from
 * the file header. Reads at most 2 MiB (head and tail never overlap), so a
 * 40 MB file costs a few milliseconds. The middle of the file is not hashed.
 */
export async function sampleHash(file: Blob, dims: { w: number; h: number }): Promise<string> {
  const size = file.size;
  const headEnd = Math.min(size, MIB);
  const tailStart = Math.max(headEnd, size - MIB);
  const [head, tail] = await Promise.all([readBytes(file.slice(0, headEnd)), readBytes(file.slice(tailStart, size))]);
  // 16-byte prefix: size as uint64, width and height as uint32, little-endian.
  const prefix = new DataView(new ArrayBuffer(16));
  prefix.setUint32(0, size % 4294967296, true);
  prefix.setUint32(4, Math.floor(size / 4294967296), true);
  prefix.setUint32(8, dims.w >>> 0, true);
  prefix.setUint32(12, dims.h >>> 0, true);
  const all = new Uint8Array(16 + head.length + tail.length);
  all.set(new Uint8Array(prefix.buffer), 0);
  all.set(head, 16);
  all.set(tail, 16 + head.length);
  return hashBytes(all);
}
