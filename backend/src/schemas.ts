import { z } from "zod";

/**
 * A task as the frontend stores it (src/types/task.ts). Plain z.object strips
 * unknown keys, so every field the app writes must be listed here, or a task
 * posted to /api/tasks loses it.
 */
/** "2026-05-15", or a full ISO timestamp (completeTask wrote those). */
const isoDate = z.string().max(40).regex(/^\d{4}-\d{2}-\d{2}/);
const ref = z.string().max(200);

export const TaskSchema = z.object({
  id: z.string().min(1).max(200),
  gardenId: ref,
  plantId: ref.optional(),
  bedId: ref.optional(),
  // Free string: a newer app may add task types this backend does not know yet.
  type: z.string().min(1).max(50),
  title: z.string().max(500),
  description: z.string().max(5000).optional(),
  dueDate: isoDate,
  completedDate: isoDate.optional().nullable(),
  recurring: z
    .object({ interval: z.enum(["daily", "weekly", "biweekly"]), until: isoDate.optional() })
    .optional(),
  // Seasonal planning §6.2: tasks generated from the bed plan.
  source: z.enum(["user", "plan", "succession"]).optional(),
  plantingId: z.string().max(128).optional(),
  /** "<plantingId>:<kind>:<n>", also the id of plan tasks. */
  generatedKey: z.string().max(200).optional(),
  userEdited: z.boolean().optional(),
});

// Every field optional, but no unknown fields and no id — the URL owns the id.
export const TaskPatchSchema = TaskSchema.omit({ id: true }).partial().strict();

/**
 * The snapshot carries every collection the app owns. Only the fields the
 * backend itself touches are described precisely — the rest is stored verbatim,
 * because the frontend is the single source of truth for their shape.
 */
export const SyncPayloadSchema = z
  .object({
    gardens: z
      .array(z.object({ id: z.string().min(1), name: z.string() }).loose())
      .default([]),
    tasks: z
      .array(z.object({ id: z.string().min(1), gardenId: z.string().optional() }).loose())
      .default([]),
  })
  .loose();
