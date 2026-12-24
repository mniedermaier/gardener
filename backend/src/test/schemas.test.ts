import { test } from "node:test";
import assert from "node:assert/strict";
import { HarvestSyncSchema, MAX_PLANTING_ID, SyncPayloadSchema } from "../schemas.js";

const harvest = { id: "harvest-1", gardenId: "g", bedId: "b", plantId: "tomato", date: "2026-08-01", weightGrams: 500 };

test("a harvest keeps a valid plantingId and every other field", () => {
  const parsed = HarvestSyncSchema.parse({ ...harvest, plantingId: "pl-1" });
  assert.deepEqual(parsed, { ...harvest, plantingId: "pl-1" });
});

test("a harvest without plantingId stays as it is", () => {
  assert.deepEqual(HarvestSyncSchema.parse(harvest), harvest);
});

test("an over-long, empty or non-string plantingId is dropped, not rejected", () => {
  for (const bad of ["x".repeat(MAX_PLANTING_ID + 1), "", 42, { id: "pl" }, null]) {
    const parsed = HarvestSyncSchema.parse({ ...harvest, plantingId: bad });
    assert.deepEqual(parsed, harvest);
    assert.equal("plantingId" in parsed, false);
  }
  const longest = HarvestSyncSchema.parse({ ...harvest, plantingId: "x".repeat(MAX_PLANTING_ID) }) as { plantingId?: string };
  assert.equal(longest.plantingId?.length, MAX_PLANTING_ID);
});

test("the sync payload accepts harvests with links and keeps unknown collections", () => {
  const result = SyncPayloadSchema.safeParse({
    gardens: [{ id: "g", name: "Garten" }],
    harvests: [{ ...harvest, plantingId: "pl-1" }, { ...harvest, id: "harvest-2", plantingId: "y".repeat(500) }],
    journalEntries: [{ id: "j" }],
  });
  assert.equal(result.success, true);
  if (!result.success) return;
  assert.equal(result.data.harvests?.[0].plantingId, "pl-1");
  assert.equal("plantingId" in (result.data.harvests?.[1] ?? {}), false);
  assert.deepEqual(result.data.journalEntries, [{ id: "j" }]);
});

test("a payload without harvests is still valid (older clients)", () => {
  const result = SyncPayloadSchema.safeParse({ gardens: [], tasks: [] });
  assert.equal(result.success, true);
  assert.equal(result.success && result.data.harvests, undefined);
});
