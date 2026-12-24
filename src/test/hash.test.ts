import { describe, it, expect, vi, afterEach } from "vitest";
import { cyrb53, hashBytes, hashString, sampleHash } from "@/lib/hash";
import { h } from "@/lib/plantings";

/** Shared hashes (docs/design/property-map.md §3.3): pinned vectors, so refs stay stable across releases and devices. */

describe("hash", () => {
  afterEach(() => vi.restoreAllMocks());

  it("cyrb53 moved unchanged: plantings' content hashes keep their values", () => {
    expect(cyrb53("gardener")).toBe(7182398240256341);
    expect(h("gardener")).toBe((7182398240256341).toString(36));
  });

  it("hashBytes is 106 bits in 21 base36 characters and matches known vectors", () => {
    expect(hashBytes(new TextEncoder().encode("gardener"))).toBe("4u8499cd716ajvkhmnzqj");
    expect(hashBytes(new Uint8Array(0))).toBe("28zqqoc0y52nfhk0l8th7");
    // Over ASCII the byte and string variants agree.
    expect(hashString("gardener")).toBe("4u8499cd716ajvkhmnzqj");
    expect(hashBytes(new Uint8Array([1, 2, 3]))).toMatch(/^[0-9a-z]{21}$/);
  });

  it("sampleHash reads at most 2 MiB and depends on size and header dimensions", async () => {
    const MiB = 1024 * 1024;
    const big = new Uint8Array(5 * MiB);
    for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
    const file = new Blob([big]);
    const slice = vi.spyOn(Blob.prototype, "slice");
    const a = await sampleHash(file, { w: 4000, h: 3000 });
    const read = slice.mock.results.reduce((n, r) => n + (r.value as Blob).size, 0);
    expect(read).toBeLessThanOrEqual(2 * MiB);
    expect(a).toMatch(/^[0-9a-z]{21}$/);
    expect(await sampleHash(file, { w: 4000, h: 3000 })).toBe(a);
    // Other header dimensions, same bytes.
    expect(await sampleHash(file, { w: 3000, h: 4000 })).not.toBe(a);
    // Same first and last MiB, different size (the middle is not hashed, the size is).
    const longer = new Uint8Array(6 * MiB);
    longer.set(big.subarray(0, MiB), 0);
    longer.set(big.subarray(big.length - MiB), longer.length - MiB);
    const shorterSame = new Uint8Array(5 * MiB);
    shorterSame.set(big.subarray(0, MiB), 0);
    shorterSame.set(big.subarray(big.length - MiB), shorterSame.length - MiB);
    expect(await sampleHash(new Blob([shorterSame]), { w: 4000, h: 3000 })).toBe(a);
    expect(await sampleHash(new Blob([longer]), { w: 4000, h: 3000 })).not.toBe(a);
    // Small files: head and tail do not overlap.
    expect(await sampleHash(new Blob([new Uint8Array([1, 2, 3])]), { w: 1, h: 1 })).not.toBe(await sampleHash(new Blob([new Uint8Array([1, 2, 4])]), { w: 1, h: 1 }));
  });
});
