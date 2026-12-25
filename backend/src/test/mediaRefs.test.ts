import { test } from "node:test";
import assert from "node:assert/strict";
import { extractMediaIds } from "../media.js";

/** Tolerant ref extraction for the media GC (docs/design/property-map.md §15.3). */

const ref = "photo:site-abcdefgh12";

test("finds site.image.ref and keeps its thumbnail with it", () => {
  const ids = extractMediaIds([{ id: "g", site: { version: 1, image: { ref } } }]);
  assert.deepEqual([...ids].sort(), ["site-abcdefgh12", "site-abcdefgh12-t"]);
});

test("finds refs in an unknown layout of a newer app", () => {
  const ids = extractMediaIds([
    { id: "g", site: { version: 3, layers: [{ kind: "aerial", media: [{ src: "photo:site-zzzzzzzz99" }] }] } },
    { id: "h", somewhereElse: { deep: { deeper: ["photo:site-yyyyyyyy88-t"] } } },
  ]);
  assert.deepEqual([...ids].sort(), ["site-yyyyyyyy88-t", "site-zzzzzzzz99", "site-zzzzzzzz99-t"]);
});

test("survives malformed sites and ignores everything that is not a site-image ref", () => {
  const hostile: unknown[] = [
    null, 42, "x", [], { site: null }, { site: "broken" }, { site: { image: 7 } }, { site: { image: { ref: 42 } } },
    { site: { image: { ref: "photo:site-SHOUT12345" } } }, { site: { image: { ref: "photo:../../etc/passwd" } } },
    { site: { image: { ref: "photo:lzx3k-1" } } }, { site: { image: { ref: ` ${ref}` } } }, { site: { image: { ref: `${ref}\n` } } },
    { site: { image: { ref: "site-abcdefgh12" } } }, // no photo: prefix
  ];
  assert.deepEqual([...extractMediaIds(hostile)], []);
  // JSON.parse makes "__proto__" a plain own key; a ref under it still counts, and nothing is polluted.
  const parsed = JSON.parse(`[{"site":"broken"},{"__proto__":{"ref":"${ref}"}}]`);
  assert.deepEqual([...extractMediaIds(parsed)].sort(), ["site-abcdefgh12", "site-abcdefgh12-t"]);
  assert.equal(({} as { ref?: unknown }).ref, undefined);
  for (const input of [undefined, null, "photo:site-abcdefgh12", 5, {}]) assert.doesNotThrow(() => extractMediaIds(input));
});

test("deep nesting is bounded, not a stack overflow", () => {
  let deep: unknown = ref;
  for (let i = 0; i < 100_000; i++) deep = [deep];
  assert.deepEqual([...extractMediaIds([{ site: deep }])], []);
  let shallow: unknown = ref;
  for (let i = 0; i < 50; i++) shallow = { a: shallow };
  assert.equal(extractMediaIds([shallow]).size, 2);
});
