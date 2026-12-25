import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

/** Fixed-length digest, so the comparison takes the same time whatever was sent. */
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/**
 * Whether the Authorization header carries the token. Constant time: both
 * sides are hashed to 32 bytes first (timingSafeEqual needs equal lengths,
 * and comparing the raw strings would leak the token's length and, with
 * `===`, how many leading characters match). Exported for tests.
 */
export function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  return timingSafeEqual(digest(header ?? ""), expected);
}

/**
 * Optional shared-token auth.
 *
 * Without GARDENER_TOKEN the API stays open — that is the intended setup for a
 * container on a trusted home network. Set the variable as soon as the backend
 * is reachable from anywhere else: every /api route except /api/health then
 * requires `Authorization: Bearer <token>`. The app sends it once the token is
 * entered in Settings → Sync (src/lib/backendFetch.ts).
 */
export function createAuth(token: string | undefined): RequestHandler {
  if (!token) {
    console.warn(
      "[gardener] GARDENER_TOKEN is not set — the API accepts unauthenticated requests. " +
        "Set it whenever the backend is reachable beyond a trusted network.",
    );
    return (_req, _res, next) => next();
  }

  const expected = digest(`Bearer ${token}`);
  return (req, res, next) => {
    if (req.path === "/health") return next();
    if (tokenMatches(req.get("authorization"), expected)) return next();
    res.status(401).json({ error: "Unauthorized" });
  };
}
