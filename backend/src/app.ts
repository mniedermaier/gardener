import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import gardensRouter from "./routes/gardens.js";
import tasksRouter from "./routes/tasks.js";
import { createSyncRouter } from "./routes/sync.js";
import { createMediaRouter } from "./routes/media.js";
import { createAuth } from "./middleware/auth.js";
import { errorHandler, notFound } from "./middleware/errors.js";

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
}

/**
 * TRUST_PROXY as Express takes it: "true"/"false", a hop count ("1"), or
 * addresses, subnets and names ("loopback", "10.0.0.0/8, 192.168.1.5").
 * Unset or empty: "loopback".
 */
export function parseTrustProxy(value: string | undefined): boolean | number | string {
  const v = value?.trim();
  if (!v) return "loopback";
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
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
  app.use(express.json({ limit: "5mb" }));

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

  app.use("/api/gardens", gardensRouter);
  app.use("/api/tasks", tasksRouter);
  app.use("/api/sync", createSyncRouter({ now }));
  app.use("/api/media", createMediaRouter({ now, totalBytes: opts.mediaTotalBytes }));

  app.use("/api/", notFound);
  app.use(errorHandler);
  return app;
}
