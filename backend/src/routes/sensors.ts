import { Router, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { IOT_LIMITS } from "../limits.js";
import { TARGET_ID_RE } from "../iot/assignments.js";
import { isValidTimeZone } from "../iot/query.js";
import { IotError, type IotService } from "../iot/service.js";
import { SENSOR_KINDS, SENSOR_MEDIA, SENSOR_STATUSES, VALUE_MODES, type SensorListDto, type SensorStatus } from "../iot/types.js";

/**
 * Sensor routes (docs/design/iot.md §7), behind the app-wide limiter and auth:
 *
 *  - GET   /api/sensors            ?status=pending,accepted &discover=1
 *  - GET   /api/sensors/readings   ?ids=a,b &from &to &resolution &tz
 *  - POST  /api/sensors            { topic, kind, unit, name, medium?, valuePath?, valueMode? }  (a manual MQTT topic)
 *  - PATCH /api/sensors/:id        { status?, kind?, medium?, unit?, valueMode?, name?, valuePath? }
 *  - DELETE /api/sensors/:id
 *  - POST  /api/sensors/purge      { ids } | { all: true }
 *  - PUT   /api/sensors/:id/assignment  { gardenId, bedId?, siteObjectId?, dryBelowPct? }
 *  - DELETE /api/sensors/:id/assignment
 *  - GET   /api/sensors/runs       ?from &to &gardenId   (irrigation runs, newest first)
 *
 * Errors are `{ error, code }` with a stable `code`.
 */

const ID_RE = /^(ha|mq|tp)-[0-9a-f]{16}$/;
/** GET /api/sensors/runs without `from`: this many days before `to`. */
const RUNS_DEFAULT_DAYS = 14;

const fail = (res: Response, status: number, code: string, error: string) => {
  res.status(status).json({ error, code });
};

const PatchSchema = z
  .object({
    status: z.enum(["accepted", "ignored"]).optional(),
    kind: z.enum(SENSOR_KINDS).optional(),
    medium: z.enum(SENSOR_MEDIA).nullable().optional(),
    unit: z.string().max(IOT_LIMITS.unitChars).optional(),
    valueMode: z.enum(VALUE_MODES).optional(),
    name: z.string().max(IOT_LIMITS.nameChars).optional(),
    valuePath: z.string().max(IOT_LIMITS.pathChars).optional(),
  })
  .strict();

const TopicSchema = z
  .object({
    topic: z.string().min(1).max(IOT_LIMITS.topicBytes),
    kind: z.enum(SENSOR_KINDS),
    unit: z.string().max(IOT_LIMITS.unitChars),
    name: z.string().min(1).max(IOT_LIMITS.nameChars),
    medium: z.enum(SENSOR_MEDIA).optional(),
    valuePath: z.string().max(IOT_LIMITS.pathChars).optional(),
    valueMode: z.enum(VALUE_MODES).optional(),
  })
  .strict();

const PurgeSchema = z.union([
  z.object({ ids: z.array(z.string().regex(ID_RE)).min(1).max(IOT_LIMITS.purgeIds) }).strict(),
  z.object({ all: z.literal(true) }).strict(),
]);

const targetId = z.string().regex(TARGET_ID_RE);
const AssignSchema = z
  .object({
    gardenId: targetId,
    bedId: targetId.optional(),
    siteObjectId: targetId.optional(),
    dryBelowPct: z.number().min(1).max(99).optional(),
  })
  .strict()
  .refine((b) => !(b.bedId !== undefined && b.siteObjectId !== undefined), { message: "bedId and siteObjectId exclude each other" });

/** Without a configured source: the list is empty, so the app tells "no IoT" from "older backend" (404). */
export function createEmptySensorsRouter(): Router {
  const router = Router();
  router.get("/", (_req, res) => {
    const body: SensorListDto = { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } };
    res.json(body);
  });
  return router;
}

export function createSensorsRouter({ iot, now }: { iot: IotService; now: () => Date }): Router {
  const router = Router();

  // Readings and purge are the expensive requests: their own budget on top of the shared one.
  const expensive = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later.", code: "rate_limited" },
  });

  const handle = (res: Response, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof IotError) return fail(res, err.status, err.code, err.message);
      throw err;
    }
  };

  router.get("/", (req, res) => {
    const statusParam = typeof req.query.status === "string" ? req.query.status : undefined;
    let statuses: SensorStatus[] | undefined;
    if (statusParam) {
      const parts = statusParam.split(",").map((s) => s.trim()).filter(Boolean);
      if (!parts.every((p) => (SENSOR_STATUSES as readonly string[]).includes(p))) return fail(res, 400, "invalid", "status must list pending, accepted or ignored");
      statuses = parts as SensorStatus[];
    }
    res.set("Cache-Control", "no-store");
    res.json(iot.list({ statuses, discover: req.query.discover === "1" }));
  });

  router.get("/readings", expensive, (req, res) => {
    const q = req.query;
    const ids = typeof q.ids === "string" ? [...new Set(q.ids.split(",").map((s) => s.trim()).filter(Boolean))] : [];
    if (!ids.length || ids.length > IOT_LIMITS.readingIds || !ids.every((id) => ID_RE.test(id))) {
      return fail(res, 400, "invalid", `ids must list 1 to ${IOT_LIMITS.readingIds} sensor ids`);
    }
    const nowS = Math.floor(now().getTime() / 1000);
    const parseTime = (v: unknown, fallback: number) => {
      if (v === undefined) return fallback;
      if (typeof v !== "string") return NaN;
      const ms = Date.parse(v);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
    };
    const to = parseTime(q.to, nowS);
    const from = parseTime(q.from, to - 86_400);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return fail(res, 400, "bad_range", "from and to must be ISO times");
    if (from >= to || to - from > IOT_LIMITS.maxRangeDays * 86_400) return fail(res, 400, "bad_range", "from must be before to, at most 3 years apart");
    const resolution = q.resolution === undefined ? "auto" : q.resolution;
    if (resolution !== "auto" && resolution !== "raw" && resolution !== "hour" && resolution !== "day") return fail(res, 400, "invalid", "resolution must be raw, hour, day or auto");
    const tz = q.tz === undefined ? "UTC" : q.tz;
    if (typeof tz !== "string" || !isValidTimeZone(tz)) return fail(res, 400, "bad_tz", "tz must be an IANA time zone");
    handle(res, () => {
      res.set("Cache-Control", "no-store");
      res.json(iot.readings({ ids, from, to, resolution, tz }));
    });
  });

  router.get("/runs", (req, res) => {
    const q = req.query;
    const nowS = Math.floor(now().getTime() / 1000);
    const parseTime = (v: unknown, fallback: number) => {
      if (v === undefined) return fallback;
      if (typeof v !== "string") return NaN;
      const ms = Date.parse(v);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
    };
    const to = parseTime(q.to, nowS);
    // Default: the 14 days the water page shows.
    const from = parseTime(q.from, to - RUNS_DEFAULT_DAYS * 86_400);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return fail(res, 400, "bad_range", "from and to must be ISO times");
    if (from >= to || to - from > IOT_LIMITS.runsRangeDays * 86_400) return fail(res, 400, "bad_range", `from must be before to, at most ${IOT_LIMITS.runsRangeDays} days apart`);
    const gardenId = q.gardenId;
    if (gardenId !== undefined && (typeof gardenId !== "string" || !TARGET_ID_RE.test(gardenId))) return fail(res, 400, "invalid", "gardenId must be up to 64 letters, digits, _ or -");
    res.set("Cache-Control", "no-store");
    res.json(iot.runs({ from, to, gardenId }));
  });

  router.post("/purge", expensive, (req, res) => {
    const parsed = PurgeSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "invalid", `Expected { ids: string[] } with 1 to ${IOT_LIMITS.purgeIds} sensor ids, or { all: true }`);
    handle(res, () => res.json(iot.purge(parsed.data)));
  });

  router.post("/", (req, res) => {
    const parsed = TopicSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "invalid", "Expected { topic, kind, unit, name, medium?, valuePath?, valueMode? }");
    handle(res, () => res.status(201).json(iot.createTopic(parsed.data)));
  });

  router.delete("/:id", (req, res) => {
    const id = String(req.params.id);
    if (!ID_RE.test(id)) return fail(res, 400, "invalid", "Invalid sensor id");
    handle(res, () => {
      iot.remove(id);
      res.status(204).end();
    });
  });

  router.patch("/:id", (req, res) => {
    const id = String(req.params.id);
    if (!ID_RE.test(id)) return fail(res, 400, "invalid", "Invalid sensor id");
    const parsed = PatchSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "invalid", "Invalid sensor change");
    handle(res, () => res.json(iot.patch(id, parsed.data)));
  });

  router.put("/:id/assignment", (req, res) => {
    const id = String(req.params.id);
    if (!ID_RE.test(id)) return fail(res, 400, "invalid", "Invalid sensor id");
    const parsed = AssignSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, "invalid", "Expected { gardenId, bedId? | siteObjectId?, dryBelowPct? (1–99) } with ids of up to 64 letters, digits, _ or -");
    handle(res, () => res.json(iot.assign(id, parsed.data)));
  });

  router.delete("/:id/assignment", (req, res) => {
    const id = String(req.params.id);
    if (!ID_RE.test(id)) return fail(res, 400, "invalid", "Invalid sensor id");
    handle(res, () => {
      iot.unassign(id);
      res.status(204).end();
    });
  });

  return router;
}
