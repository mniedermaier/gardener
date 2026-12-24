import { z } from "zod";

/** Planting ids are at most this long (frontend lib/plantings.ts LIMITS.id). */
export const MAX_PLANTING_ID = 128;

/**
 * A harvest entry in the snapshot. Stored verbatim apart from `plantingId`
 * (season analytics, design §6.3): optional, a string of at most
 * MAX_PLANTING_ID characters. Anything else is dropped from the entry rather
 * than rejected, so one bad link never fails the whole sync.
 */
export const HarvestSyncSchema = z
  .object({
    plantingId: z.string().min(1).max(MAX_PLANTING_ID).optional().catch(undefined),
  })
  .loose()
  .transform((h) => {
    if (h.plantingId !== undefined) return h;
    const { plantingId: _drop, ...rest } = h;
    void _drop;
    return rest;
  });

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
    harvests: z.array(HarvestSyncSchema).optional(),
  })
  .loose();
