// @vitest-environment node
// jsdom Blobs do not survive structuredClone (fake-indexeddb stores them as {}); Node Blobs do.
import "fake-indexeddb/auto";
import { describe, it, expect } from "vitest";
import { getPhoto, putPhoto, putPhotoWithId } from "@/lib/photoStore";

/** First write wins for site images (docs/design/property-map.md §5.1): an existing key is never overwritten. */

const text = async (blob: Blob | null) => (blob ? new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer())) : null);

describe("putPhotoWithId", () => {
  it("stores under the ref without the photo: prefix and never overwrites an existing key", async () => {
    const ref = "photo:site-abcdefgh12";
    expect(await putPhotoWithId(ref, new Blob(["first"], { type: "image/jpeg" }))).toBe(true);
    expect(await putPhotoWithId(ref, new Blob(["second"], { type: "image/jpeg" }))).toBe(false);
    expect(await text(await getPhoto(ref))).toBe("first");
    // The thumbnail is a separate key.
    expect(await putPhotoWithId(`${ref}-t`, new Blob(["thumb"]))).toBe(true);
    expect(await text(await getPhoto(`${ref}-t`))).toBe("thumb");
    expect(await text(await getPhoto(ref))).toBe("first");
  });

  it("rejects strings that are not photo refs, and leaves journal photos alone", async () => {
    await expect(putPhotoWithId("site-abcdefgh12", new Blob(["x"]))).rejects.toThrow();
    await expect(putPhotoWithId("photo:", new Blob(["x"]))).rejects.toThrow();
    const journal = await putPhoto(new Blob(["journal"]));
    expect(await putPhotoWithId(journal, new Blob(["forged"]))).toBe(false);
    expect(await text(await getPhoto(journal))).toBe("journal");
  });
});
