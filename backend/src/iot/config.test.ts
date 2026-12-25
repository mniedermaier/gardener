import { test } from "node:test";
import assert from "node:assert/strict";
import { haWebSocketUrl, hasSource, parseIotConfig } from "./config.js";

/** IoT environment (docs/design/iot.md §4.2, §11.1). */

const SECRET = "eyJhbGciOiJIUzI1NiJ9.super-secret";

const err = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

test("defaults without anything set: no source, retention 14 / 1095 days, 100 sensors", () => {
  const c = parseIotConfig({});
  assert.deepEqual(c, { rawDays: 14, hourlyDays: 1095, maxSensors: 100 });
  assert.equal(hasSource(c), false);
});

test("HA_URL becomes the WebSocket endpoint; path prefixes are kept", () => {
  assert.equal(haWebSocketUrl("http://192.168.1.20:8123"), "ws://192.168.1.20:8123/api/websocket");
  assert.equal(haWebSocketUrl("https://ha.example.org/"), "wss://ha.example.org/api/websocket");
  assert.equal(haWebSocketUrl("https://example.org/ha/api/websocket"), "wss://example.org/ha/api/websocket");
  const c = parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN: SECRET });
  assert.deepEqual(c.ha, { wsUrl: "ws://ha:8123/api/websocket", token: SECRET });
  assert.equal(hasSource(c), true);
});

test("HA_TOKEN_FILE is read (Docker secrets); both forms set, a missing or empty file, a token without URL are errors", () => {
  const files: Record<string, string> = { "/run/secrets/ha": `${SECRET}\n`, "/empty": "  \n" };
  const read = (p: string) => {
    if (!(p in files)) throw new Error("ENOENT");
    return files[p];
  };
  assert.equal(parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN_FILE: "/run/secrets/ha" }, read).ha?.token, SECRET);
  assert.match(err(() => parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN: SECRET, HA_TOKEN_FILE: "/run/secrets/ha" }, read)), /either HA_TOKEN or HA_TOKEN_FILE/);
  assert.match(err(() => parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN_FILE: "/nope" }, read)), /HA_TOKEN_FILE: cannot read/);
  assert.match(err(() => parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN_FILE: "/empty" }, read)), /HA_TOKEN_FILE: .* empty/);
  assert.match(err(() => parseIotConfig({ HA_URL: "http://ha:8123" })), /HA_TOKEN or HA_TOKEN_FILE is missing/);
  assert.match(err(() => parseIotConfig({ HA_TOKEN: SECRET })), /HA_URL is missing/);
});

test("bad values name the variable and never contain a secret", () => {
  const messages = [
    err(() => parseIotConfig({ HA_URL: "mqtt://ha", HA_TOKEN: SECRET })),
    err(() => parseIotConfig({ HA_URL: "not a url", HA_TOKEN: SECRET })),
    err(() => parseIotConfig({ HA_URL: `http://user:${SECRET}@ha:8123`, HA_TOKEN: SECRET })),
    err(() => parseIotConfig({ HA_URL: "http://ha:8123?x=1", HA_TOKEN: SECRET })),
    err(() => parseIotConfig({ HA_URL: "http://ha:8123", HA_TOKEN: `${SECRET} with space` })),
    err(() => parseIotConfig({ IOT_RAW_DAYS: "0" })),
    err(() => parseIotConfig({ IOT_RAW_DAYS: "91" })),
    err(() => parseIotConfig({ IOT_HOURLY_DAYS: "29" })),
    err(() => parseIotConfig({ IOT_HOURLY_DAYS: "3651" })),
    err(() => parseIotConfig({ IOT_MAX_SENSORS: "ten" })),
  ];
  const names = ["HA_URL", "HA_URL", "HA_URL", "HA_URL", "HA_TOKEN", "IOT_RAW_DAYS", "IOT_RAW_DAYS", "IOT_HOURLY_DAYS", "IOT_HOURLY_DAYS", "IOT_MAX_SENSORS"];
  messages.forEach((m, i) => {
    assert.ok(m.includes(names[i]), `${names[i]}: ${m}`);
    assert.ok(!m.includes("super-secret"), m);
  });
  assert.deepEqual(parseIotConfig({ IOT_RAW_DAYS: "90", IOT_HOURLY_DAYS: "30", IOT_MAX_SENSORS: "5" }), { rawDays: 90, hourlyDays: 30, maxSensors: 5 });
});
