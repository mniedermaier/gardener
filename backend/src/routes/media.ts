import express, { Router, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { getDb } from "../db.js";
import { sniffImageBytes } from "../image.js";
import { isThumbId, MEDIA_ID_RE, MEDIA_LIMITS } from "../media.js";

/**
 * Site images and thumbnails (docs/design/property-map.md §15.3), behind the
 * app-wide auth and rate limiter:
 *
 *  - HEAD /api/media/:id → 200 or 404
 *  - POST /api/media/missing { ids } → { missing } (batch check, ≤ 100 ids)
 *  - GET  /api/media/:id → the stored bytes, immutable
 *  - PUT  /api/media/:id → 201 stored, 200 already there (first write wins)
 *
 * The server cannot recompute an id (it is derived from the original file on
 * the device), so it checks what it can: the id's form, the type by magic
 * bytes (equal to the Content-Type), the header's pixel size, the byte size
 * and the total. An existing id is never overwritten.
 */

export interface MediaRouterOptions {
  now: () => Date;
  /** Cap on all media together (default 500 MiB). */
  totalBytes?: number;
}

const MIMES = ["image/jpeg", "image/png", "image/webp"] as const;

const MissingSchema = z.object({
  ids: z.array(z.string().regex(MEDIA_ID_RE)).max(MEDIA_LIMITS.batch),
}).strict();

/** Rejects a malformed id before anything reads the body (and before any lookup). */
const validId: RequestHandler = (req, res, next) => {
  if (MEDIA_ID_RE.test(String(req.params.id))) return next();
  res.status(400).json({ error: "Invalid media id" });
};

/**
 * A thumbnail declaring more than its cap is refused from the headers, before
 * express.raw buffers up to 6 MiB of it (raw's own limit is the image cap).
 */
const thumbLength: RequestHandler = (req, res, next) => {
  const declared = Number(req.get("content-length"));
  if (isThumbId(String(req.params.id)) && Number.isFinite(declared) && declared > MEDIA_LIMITS.thumbBytes) {
    res.status(413).json({ error: "Image too large" });
    return;
  }
  next();
};

/** The media type of a Content-Type header, lower case, without parameters. */
const mediaType = (header: string | undefined) => (header ?? "").split(";")[0].trim().toLowerCase();

export function createMediaRouter({ now, totalBytes = MEDIA_LIMITS.totalBytes }: MediaRouterOptions): Router {
  const router = Router();

  // Uploads are the expensive requests (up to 6 MiB each, written to disk): a
  // tighter budget than the shared /api/ limiter. A device uploads at most two
  // per garden with a map, and the client backs off on 429.
  const uploadLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many uploads, please try again later." },
  });

  router.post("/missing", (req, res) => {
    const parsed = MissingSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Expected { ids: string[] } with at most 100 media ids" });
      return;
    }
    const ids = [...new Set(parsed.data.ids)];
    const present = new Set(
      (getDb()
        .prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(ids)) as Array<{ id: string }>).map((r) => r.id),
    );
    res.json({ missing: ids.filter((id) => !present.has(id)) });
  });

  router.head("/:id", validId, (req, res) => {
    const row = getDb().prepare("SELECT 1 FROM media WHERE id = ?").get(req.params.id);
    res.status(row ? 200 : 404).end();
  });

  router.get("/:id", validId, (req, res) => {
    const row = getDb().prepare("SELECT mime, bytes FROM media WHERE id = ?").get(req.params.id) as
      | { mime: string; bytes: Buffer }
      | undefined;
    if (!row) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.set({
      "Content-Type": row.mime,
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      // Bytes from a client: never a document that could run anything, even if opened directly.
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.send(row.bytes);
  });

  router.put(
    "/:id",
    validId,
    uploadLimiter,
    thumbLength,
    express.raw({ type: [...MIMES], limit: MEDIA_LIMITS.bytes }),
    (req, res) => {
      const id = String(req.params.id);
      const declared = mediaType(req.get("content-type"));
      // express.raw only reads the three image types; anything else (SVG, HTML, JSON, none) is left unread.
      if (!Buffer.isBuffer(req.body) || !(MIMES as readonly string[]).includes(declared)) {
        res.status(415).json({ error: "Only JPEG, PNG and WebP images are accepted" });
        return;
      }
      const body = req.body as Buffer;
      const thumb = isThumbId(id);
      if (body.length > (thumb ? MEDIA_LIMITS.thumbBytes : MEDIA_LIMITS.bytes)) {
        res.status(413).json({ error: "Image too large" });
        return;
      }
      const header = sniffImageBytes(body);
      if (header === "type" || header === "heic") {
        res.status(415).json({ error: "Only JPEG, PNG and WebP images are accepted" });
        return;
      }
      if (typeof header === "string") {
        res.status(422).json({ error: "The image header cannot be read or is too large" });
        return;
      }
      if (header.mime !== declared) {
        res.status(415).json({ error: "Content-Type does not match the image" });
        return;
      }
      const edge = thumb ? MEDIA_LIMITS.thumbEdge : MEDIA_LIMITS.edge;
      if (header.width > edge || header.height > edge) {
        res.status(422).json({ error: `Image larger than ${edge} px` });
        return;
      }

      const db = getDb();
      const stamp = now().toISOString();
      // One transaction: the existence check, the total cap and the insert see the same state.
      const outcome = db.transaction((): 200 | 201 | 507 => {
        if (db.prepare("SELECT 1 FROM media WHERE id = ?").get(id)) return 200;
        const { total } = db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM media").get() as { total: number };
        if (total + body.length > totalBytes) return 507;
        // First write wins: an existing id keeps its bytes (and the check above makes this a plain insert).
        db.prepare(
          "INSERT INTO media (id, mime, bytes, size, created_at, last_referenced_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
        ).run(id, header.mime, body, body.length, stamp, stamp);
        return 201;
      })();
      if (outcome === 507) {
        res.status(507).json({ error: "Media storage is full" });
        return;
      }
      res.status(outcome).json({ id, stored: outcome === 201 });
    },
  );

  return router;
}
