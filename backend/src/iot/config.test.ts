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

// ---- MQTT (PR 4) -------------------------------------------------------------

const MQTT_PW = "mqtt-pa55word-very-secret";

test("MQTT_URL alone: a source with the defaults (3.1.1, discovery under homeassistant, no allowlist)", () => {
  const c = parseIotConfig({ MQTT_URL: "mqtt://192.168.1.20:1883" });
  assert.deepEqual(c.mqtt, { url: "mqtt://192.168.1.20:1883", tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant" });
  assert.equal(hasSource(c), true);
  assert.equal(parseIotConfig({ MQTT_URL: "ws://broker:9001/mqtt" }).mqtt?.url, "ws://broker:9001/mqtt");
  assert.equal(parseIotConfig({ MQTT_URL: "mqtts://broker.example.org" }).mqtt?.url, "mqtts://broker.example.org");
});

test("every MQTT variable", () => {
  const files: Record<string, string> = { "/s/pw": `${MQTT_PW}\n`, "/s/ca.pem": "CA PEM", "/s/c.pem": "CERT PEM", "/s/k.pem": "KEY PEM" };
  const c = parseIotConfig(
    {
      MQTT_URL: "mqtts://broker:8883", MQTT_USERNAME: "gardener", MQTT_PASSWORD_FILE: "/s/pw", MQTT_CLIENT_ID: "garden-1",
      MQTT_CA_FILE: "/s/ca.pem", MQTT_CERT_FILE: "/s/c.pem", MQTT_KEY_FILE: "/s/k.pem", MQTT_TLS_INSECURE: "true", MQTT_PROTOCOL: "5",
      MQTT_DISCOVERY: "true", MQTT_DISCOVERY_PREFIX: "ha/discovery", MQTT_TOPICS: "garden/#, tele/+/SENSOR,garden/#",
    },
    (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p];
    },
  );
  assert.deepEqual(c.mqtt, {
    url: "mqtts://broker:8883", username: "gardener", password: MQTT_PW, clientId: "garden-1", ca: "CA PEM", cert: "CERT PEM", key: "KEY PEM",
    tlsInsecure: true, protocol: 5, discoveryPrefix: "ha/discovery", topics: ["garden/#", "tele/+/SENSOR"],
  });
  assert.equal(parseIotConfig({ MQTT_URL: "mqtt://b", MQTT_DISCOVERY: "false" }).mqtt?.discoveryPrefix, null);
  assert.equal(parseIotConfig({ MQTT_URL: "mqtt://b", MQTT_USERNAME: "u", MQTT_PASSWORD: MQTT_PW }).mqtt?.password, MQTT_PW);
});

test("MQTT_URL with credentials is refused, and the message never repeats them", () => {
  for (const url of [`mqtt://gardener:${MQTT_PW}@broker:1883`, `mqtts://${MQTT_PW}@broker`, `ws://u:${MQTT_PW}@broker:9001/mqtt`]) {
    const m = err(() => parseIotConfig({ MQTT_URL: url }));
    assert.match(m, /MQTT_URL must not contain a user name or password/);
    assert.ok(!m.includes(MQTT_PW));
  }
});

test("bad MQTT values name their variable and never contain a secret", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ MQTT_URL: "http://broker" }, /MQTT_URL must start with mqtt:\/\//],
    [{ MQTT_URL: "not a url" }, /MQTT_URL is not a URL/],
    [{ MQTT_URL: "mqtt://broker/path" }, /path is only possible with ws/],
    [{ MQTT_URL: "mqtt://broker?x=1" }, /query/],
    [{ MQTT_URL: "mqtt://b", MQTT_PASSWORD: MQTT_PW }, /MQTT_PASSWORD is set but MQTT_USERNAME is missing/],
    [{ MQTT_URL: "mqtt://b", MQTT_USERNAME: "u", MQTT_PASSWORD: MQTT_PW, MQTT_PASSWORD_FILE: "/x" }, /either MQTT_PASSWORD or MQTT_PASSWORD_FILE/],
    [{ MQTT_URL: "mqtt://b", MQTT_USERNAME: "u", MQTT_PASSWORD_FILE: "/missing" }, /MQTT_PASSWORD_FILE: cannot read/],
    [{ MQTT_URL: "mqtt://b", MQTT_PROTOCOL: "3" }, /MQTT_PROTOCOL must be 4/],
    [{ MQTT_URL: "mqtt://b", MQTT_CLIENT_ID: "has space" }, /MQTT_CLIENT_ID/],
    [{ MQTT_URL: "mqtt://b", MQTT_TLS_INSECURE: "maybe" }, /MQTT_TLS_INSECURE must be true or false/],
    [{ MQTT_URL: "mqtt://b", MQTT_TLS_INSECURE: "true" }, /need an mqtts:\/\/ or wss:\/\//],
    [{ MQTT_URL: "mqtts://b", MQTT_CERT_FILE: "/s/c.pem" }, /MQTT_CERT_FILE and MQTT_KEY_FILE go together/],
    [{ MQTT_URL: "mqtt://b", MQTT_DISCOVERY: "nah" }, /MQTT_DISCOVERY must be true or false/],
    [{ MQTT_URL: "mqtt://b", MQTT_DISCOVERY_PREFIX: "ha/#" }, /MQTT_DISCOVERY_PREFIX/],
    [{ MQTT_URL: "mqtt://b", MQTT_DISCOVERY_PREFIX: "/ha" }, /MQTT_DISCOVERY_PREFIX/],
    [{ MQTT_URL: "mqtt://b", MQTT_TOPICS: "garden/#/x" }, /MQTT_TOPICS: "garden\/#\/x" is not a valid topic filter/],
    [{ MQTT_URL: "mqtt://b", MQTT_TOPICS: Array.from({ length: 51 }, (_, i) => `t${i}`).join(",") }, /more than 50/],
    [{ MQTT_TOPICS: "garden/#" }, /MQTT_TOPICS is set but MQTT_URL is missing/],
    [{ MQTT_USERNAME: "u", MQTT_PASSWORD: MQTT_PW }, /MQTT_USERNAME is set but MQTT_URL is missing/],
  ];
  const read = (p: string) => {
    if (p === "/s/c.pem") return "CERT";
    throw new Error("ENOENT");
  };
  for (const [env, re] of cases) {
    const m = err(() => parseIotConfig(env, read));
    assert.match(m, re, JSON.stringify(env));
    assert.ok(!m.includes(MQTT_PW), "no secret in the message");
  }
});

test("MQTT_PASSWORD_FILE: trimmed; an empty file is an error", () => {
  const c = parseIotConfig({ MQTT_URL: "mqtt://b", MQTT_USERNAME: "u", MQTT_PASSWORD_FILE: "/run/secrets/mqtt_password" }, () => `  ${MQTT_PW}\n`);
  assert.equal(c.mqtt?.password, MQTT_PW);
  assert.match(err(() => parseIotConfig({ MQTT_URL: "mqtt://b", MQTT_USERNAME: "u", MQTT_PASSWORD_FILE: "/e" }, () => "\n")), /is empty/);
  assert.match(err(() => parseIotConfig({ MQTT_URL: "mqtts://b", MQTT_CA_FILE: "/e" }, () => " ")), /MQTT_CA_FILE: \/e is empty/);
});
