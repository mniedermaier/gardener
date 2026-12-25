import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * mqtt.js is loaded lazily, only when MQTT_URL is set (docs/design/iot.md
 * §2, §4.3): the backend runs in a child process whose module resolver
 * refuses the package (denyMqtt.mjs). Without MQTT_URL it starts, serves the
 * API and stops cleanly; with MQTT_URL the refusal shows as the source's
 * `error` state, so the hook really is in force.
 */

const backend = fileURLToPath(new URL("../..", import.meta.url));
const deny = fileURLToPath(new URL("./denyMqtt.mjs", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function runBackend(env: Record<string, string>, check: (url: string) => Promise<void>) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "--import", deny, "src/index.ts"], {
    cwd: backend,
    env: { PATH: process.env.PATH ?? "", DB_PATH: ":memory:", PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const url = `http://127.0.0.1:${port}`;
  try {
    const until = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${url}/api/health`)).ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > until) throw new Error(`backend did not start:\n${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await check(url);
  } finally {
    child.kill("SIGTERM");
  }
  assert.equal(await exited, 0, output);
  return output;
}

test("without MQTT_URL the backend starts, serves sensors and stops without ever loading mqtt", { timeout: 60_000 }, async () => {
  const output = await runBackend({}, async (url) => {
    const body = await (await fetch(`${url}/api/sensors`)).json();
    assert.deepEqual(body, { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } });
  });
  assert.ok(!/mqtt package/.test(output), output);
});

test("with Home Assistant only the mqtt package is not loaded either", { timeout: 60_000 }, async () => {
  await runBackend({ HA_URL: "http://127.0.0.1:9", HA_TOKEN: "t0ken" }, async (url) => {
    const body = await (await fetch(`${url}/api/sensors`)).json();
    assert.deepEqual(body.sources.map((s: { kind: string }) => s.kind), ["ha"]);
  });
});

test("control: with MQTT_URL the refused package shows as the source's error state", { timeout: 60_000 }, async () => {
  const output = await runBackend({ MQTT_URL: "mqtt://127.0.0.1:9" }, async (url) => {
    const until = Date.now() + 10_000;
    for (;;) {
      const body = await (await fetch(`${url}/api/sensors`)).json();
      if (body.sources[0]?.state === "error") break;
      if (Date.now() > until) throw new Error(JSON.stringify(body));
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  assert.match(output, /the mqtt package could not be loaded/);
});

test("only iot/mqtt.ts imports mqtt, and only as a type or with import()", () => {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !join(dir, e.name).includes("/test/")) files.push(join(dir, e.name));
    }
  };
  walk(src);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    const value = /^import\s+(?!type\b)[^;]*from\s+["']mqtt["']/m.test(text) || /require\(["']mqtt["']\)/.test(text);
    assert.ok(!value, `${f} imports mqtt as a value`);
    if (/import\(["']mqtt["']\)/.test(text)) assert.ok(f.endsWith("/iot/mqtt.ts"), `${f} loads mqtt`);
  }
});
