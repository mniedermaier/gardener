import { test } from "node:test";
import assert from "node:assert/strict";
import { SyncPayloadSchema, TaskPatchSchema, TaskSchema } from "./schemas.js";

const planTask = {
  id: "pl-1:transplant:0",
  gardenId: "g1",
  bedId: "b1",
  plantId: "tomato",
  type: "transplant",
  title: "Transplant: Tomato",
  dueDate: "2027-05-20",
  source: "plan",
  plantingId: "pl-1",
  generatedKey: "pl-1:transplant:0",
  userEdited: false,
};

test("a plan task keeps source, plantingId, generatedKey and userEdited", () => {
  const parsed = TaskSchema.parse(planTask);
  assert.deepEqual(parsed, planTask);
});

test("a recurring task keeps its recurrence", () => {
  const task = { ...planTask, source: "user", recurring: { interval: "weekly" } };
  assert.deepEqual(TaskSchema.parse(task).recurring, { interval: "weekly" });
});

test("an unknown source is rejected", () => {
  assert.equal(TaskSchema.safeParse({ ...planTask, source: "robot" }).success, false);
});

test("a patch may set userEdited and nothing unknown", () => {
  assert.equal(TaskPatchSchema.safeParse({ dueDate: "2027-05-27", userEdited: true }).success, true);
  assert.equal(TaskPatchSchema.safeParse({ bogus: 1 }).success, false);
});

test("the sync snapshot keeps the plan task fields verbatim", () => {
  const parsed = SyncPayloadSchema.parse({ gardens: [{ id: "g1", name: "G" }], tasks: [planTask] });
  assert.deepEqual(parsed.tasks[0], planTask);
});

test("existing task shapes still pass: user task, completed with a timestamp, succession task", () => {
  const user = { id: "task-1735000000000", gardenId: "1735000000000", type: "custom", title: "Mulch", dueDate: "2026-05-15" };
  assert.equal(TaskSchema.safeParse(user).success, true);
  assert.equal(TaskSchema.safeParse({ ...user, completedDate: "2026-05-15T09:12:00.000Z", description: "" }).success, true);
  assert.equal(TaskSchema.safeParse({ ...user, completedDate: null }).success, true);
  assert.equal(TaskSchema.safeParse({ ...user, type: "sow_outdoors", source: "succession", plantId: "radish", recurring: { interval: "daily", until: "2026-06-01" } }).success, true);
});

test("oversize or malformed fields are rejected", () => {
  const ok = { id: "t1", gardenId: "g1", type: "custom", title: "x", dueDate: "2026-05-15" };
  for (const bad of [
    { id: "x".repeat(201) },
    { title: "x".repeat(501) },
    { description: "x".repeat(5001) },
    { dueDate: "tomorrow" },
    { dueDate: "2026-05-15" + "x".repeat(40) },
    { type: "x".repeat(51) },
    { gardenId: "g".repeat(201) },
  ]) {
    assert.equal(TaskSchema.safeParse({ ...ok, ...bad }).success, false, JSON.stringify(Object.keys(bad)));
  }
  assert.equal(TaskPatchSchema.safeParse({ title: "x".repeat(501) }).success, false);
});
