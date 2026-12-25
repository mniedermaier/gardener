import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import gardensRouter from "./routes/gardens.js";
import tasksRouter from "./routes/tasks.js";
import { createSyncRouter } from "./routes/sync.js";
import { createMediaRouter } from "./routes/media.js";
import { createEmptySensorsRouter, createSensorsRouter } from "./routes/sensors.js";
import type { IotService } from "./iot/service.js";
import { createAuth } from "./middleware/auth.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { BODY_LIMITS } from "./limits.js";

export interface AppOptions {
  /** GARDENER_TOKEN; without one the API is open (middleware/auth.ts). */
  token?: string;
  allowedOrigins?: string[];
  /** The clock for sync stamps and the media GC (tests pass a fake one). */
  now?: () => Date;
  /** Cap on all media together (tests lower it). */
  mediaTotalBytes?: number;
  /**
   * Express `trust proxy`: which peers may set X-Forwarded-For, so the rate
   * limiter keys by the real client. Default "loopback": nginx in the same
   * container. See parseTrustProxy for the TRUST_PROXY forms.
   */
  trustProxy?: boolean | number | string;
  /**
   * The sensor service (docs/design/iot.md), started by index.ts only when a
   * source is configured. Without it GET /api/sensors answers an empty list.
   */
  iot?: IotService;
}

/**
 * TRUST_PROXY as Express takes it: "false", a hop count ("1"), or addresses,
 * subnets and names ("loopback", "10.0.0.0/8, 192.168.1.5"). Unset or empty:
 * "loopback". "true" is refused: it trusts every hop, so the rate limiter
 * would key by the leftmost, client-controlled X-Forwarded-For entry.
 * Throws an error naming TRUST_PROXY for any value Express rejects.
 */
export function parseTrustProxy(value: string | undefined): boolean | number | string {
  const v = value?.trim();
  if (!v) return "loopback";
  const lower = v.toLowerCase();
  if (lower === "true") {
    throw new Error("TRUST_PROXY=true is not allowed: any client could pick its own rate-limit key. List the proxy addresses or subnets instead, e.g. \"loopback, 192.168.1.10\".");
  }
  if (lower === "false") return false;
  const parsed = /^\d+$/.test(v) ? Number(v) : v;
  try {
    express().set("trust proxy", parsed);
  } catch (err) {
    throw new Error(`TRUST_PROXY: "${v}" is not valid (${err instanceof Error ? err.message : String(err)}). Use addresses, subnets, "loopback" or a hop count.`, { cause: err });
  }
  return parsed;
}

/** The Express app without a listener, so tests can start it on a free port. */
export function createApp(opts: AppOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", opts.trustProxy ?? "loopback");

  app.use(cors({
    origin: opts.allowedOrigins ?? ["http://localhost:5173", "http://localhost:4173", "http://localhost:8080"],
  }));

  // Rate limiting: 100 requests per minute per client IP (req.ip: the forwarded
  // address when the peer is a trusted proxy, else the peer itself).
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." },
  });
  app.use("/api/", limiter);
  app.use("/api/", createAuth(opts.token));

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: now().toISOString() });
  });

  // JSON bodies are parsed per route group, after the limiter and auth, each
  // with the smallest cap its largest legitimate body fits in (BODY_LIMITS).
  // Over it: 413 from errorHandler. Media uploads bring their own express.raw.
  const json = (limit: number) => express.json({ limit });
  app.use("/api/gardens", json(BODY_LIMITS.gardens), gardensRouter);
  app.use("/api/tasks", json(BODY_LIMITS.tasks), tasksRouter);
  app.use("/api/sync", json(BODY_LIMITS.sync), createSyncRouter({ now }));
  app.use("/api/media", json(BODY_LIMITS.media), createMediaRouter({ now, totalBytes: opts.mediaTotalBytes }));
  app.use("/api/sensors", json(BODY_LIMITS.sensors), opts.iot ? createSensorsRouter({ iot: opts.iot, now }) : createEmptySensorsRouter());

  app.use("/api/", notFound);
  app.use(errorHandler);
  return app;
}
