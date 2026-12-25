import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { startServer, type TestServer } from "./server.js";
import { tokenMatches } from "../middleware/auth.js";

/** GARDENER_TOKEN (middleware/auth.ts). */

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const sha = (s: string) => createHash("sha256").update(s).digest();

test("tokenMatches accepts only the exact header, whatever its length", () => {
  const expected = sha("Bearer secret");
  assert.equal(tokenMatches("Bearer secret", expected), true);
  assert.equal(tokenMatches("Bearer secre", expected), false);
  assert.equal(tokenMatches("Bearer secret2", expected), false);
  assert.equal(tokenMatches("bearer secret", expected), false);
  assert.equal(tokenMatches("", expected), false);
  assert.equal(tokenMatches(undefined, expected), false);
});

test("with a token: /api/sync needs the exact Bearer header, /api/health stays open", async () => {
  server = await startServer({ token: "s3cret" });
  const sync = (headers: Record<string, string> = {}) => fetch(`${server!.url}/api/sync`, { headers });
  assert.equal((await sync()).status, 401);
  assert.equal((await sync({ Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await sync({ Authorization: "Bearer s3cre" })).status, 401);
  assert.equal((await sync({ Authorization: "s3cret" })).status, 401);
  assert.equal((await sync({ Authorization: "Bearer s3cret" })).status, 200);
  assert.equal((await fetch(`${server.url}/api/health`)).status, 200);
});

test("without a token the API is open", async () => {
  server = await startServer();
  assert.equal((await fetch(`${server.url}/api/sync`)).status, 200);
});
