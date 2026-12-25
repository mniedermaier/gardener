import { readFileSync } from "node:fs";
import { z } from "zod";
import { IOT_LIMITS } from "../limits.js";
import { isTopicFilter } from "./topics.js";

/**
 * The IoT settings from the environment (docs/design/iot.md §4.2). Throws an
 * Error naming the variable for any bad value, like parseTrustProxy; a
 * secret's value never appears in a message.
 */
export interface IotConfig {
  /** Home Assistant, when HA_URL is set. */
  ha?: {
    /** ws(s)://host:port/<path>/api/websocket */
    wsUrl: string;
    token: string;
  };
  /** MQTT, when MQTT_URL is set (§4.2, §4.3). */
  mqtt?: MqttConfig;
  rawDays: number;
  hourlyDays: number;
  maxSensors: number;
}

export interface MqttConfig {
  /** mqtt(s):// or ws(s)://, never with a user name or password in it. */
  url: string;
  username?: string;
  password?: string;
  /** MQTT_CLIENT_ID; absent: `gardener-<hex>`, generated once and stored in `kv`. */
  clientId?: string;
  /** PEM contents of MQTT_CA_FILE, MQTT_CERT_FILE, MQTT_KEY_FILE. */
  ca?: string;
  cert?: string;
  key?: string;
  /** MQTT_TLS_INSECURE: do not verify the broker's certificate. */
  tlsInsecure: boolean;
  /** 4 = MQTT 3.1.1, 5 = MQTT 5. */
  protocol: 4 | 5;
  /** HA MQTT discovery prefix, or null when MQTT_DISCOVERY=false. */
  discoveryPrefix: string | null;
  /** MQTT_TOPICS: the allowlist for manual topics and, when set, for discovered state and availability topics. */
  topics?: string[];
}

type Env = Record<string, string | undefined>;

const intIn = (name: string, min: number, max: number, fallback: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      const s = v?.trim();
      if (!s) return fallback;
      if (!/^\d+$/.test(s) || Number(s) < min || Number(s) > max) {
        ctx.addIssue({ code: "custom", message: `${name} must be a whole number from ${min} to ${max} (got "${s}").` });
        return z.NEVER;
      }
      return Number(s);
    });

const NumbersSchema = z.object({
  IOT_RAW_DAYS: intIn("IOT_RAW_DAYS", 1, 90, 14),
  IOT_HOURLY_DAYS: intIn("IOT_HOURLY_DAYS", 30, 3650, 1095),
  IOT_MAX_SENSORS: intIn("IOT_MAX_SENSORS", 1, 1000, 100),
});

/** HA_URL (http(s)://host:8123[/path]) as the WebSocket endpoint. */
export function haWebSocketUrl(value: string): string {
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    throw new Error("HA_URL is not a URL. Use e.g. http://192.168.1.20:8123.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("HA_URL must start with http:// or https:// (e.g. http://192.168.1.20:8123).");
  }
  if (u.username || u.password) {
    throw new Error("HA_URL must not contain a user name or password. Put the token in HA_TOKEN or HA_TOKEN_FILE.");
  }
  if (u.search || u.hash) throw new Error("HA_URL must not contain a query or a fragment.");
  const path = u.pathname.replace(/\/+$/, "").replace(/\/api\/websocket$/, "");
  return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}${path}/api/websocket`;
}

/** MQTT_URL: mqtt(s):// or ws(s)://, a host, no user info (credentials go in MQTT_USERNAME / MQTT_PASSWORD). */
export function mqttUrl(value: string): string {
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    throw new Error("MQTT_URL is not a URL. Use e.g. mqtt://192.168.1.20:1883.");
  }
  if (!["mqtt:", "mqtts:", "ws:", "wss:"].includes(u.protocol)) {
    throw new Error("MQTT_URL must start with mqtt://, mqtts://, ws:// or wss:// (e.g. mqtt://192.168.1.20:1883).");
  }
  // Checked before anything else about the URL, so no message ever repeats a password from it.
  if (u.username || u.password) {
    throw new Error("MQTT_URL must not contain a user name or password. Use MQTT_USERNAME and MQTT_PASSWORD or MQTT_PASSWORD_FILE.");
  }
  if (!u.hostname) throw new Error("MQTT_URL has no host.");
  if (u.search || u.hash) throw new Error("MQTT_URL must not contain a query or a fragment.");
  if ((u.protocol === "mqtt:" || u.protocol === "mqtts:") && u.pathname !== "" && u.pathname !== "/") {
    throw new Error("MQTT_URL: a path is only possible with ws:// or wss://.");
  }
  return u.toString().replace(/\/$/, "");
}

const bool = (env: Env, name: string, fallback: boolean): boolean => {
  const v = env[name]?.trim().toLowerCase();
  if (!v) return fallback;
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  throw new Error(`${name} must be true or false (got "${env[name]}").`);
};

/** A PEM file named by NAME (not a secret value itself, but the key is: its content never appears in a message). */
function pemFile(env: Env, name: string, readFile: (path: string) => string): string | undefined {
  const path = env[name]?.trim();
  if (!path) return undefined;
  let content: string;
  try {
    content = readFile(path);
  } catch {
    throw new Error(`${name}: cannot read ${path}.`);
  }
  if (!content.trim()) throw new Error(`${name}: ${path} is empty.`);
  return content;
}

function parseMqttConfig(env: Env, readFile: (path: string) => string): MqttConfig | undefined {
  const raw = env.MQTT_URL?.trim();
  const username = env.MQTT_USERNAME?.trim() || undefined;
  const password = secret(env, "MQTT_PASSWORD", readFile);
  if (!raw) {
    const stray = ["MQTT_USERNAME", "MQTT_PASSWORD", "MQTT_PASSWORD_FILE", "MQTT_TOPICS", "MQTT_CLIENT_ID", "MQTT_CA_FILE", "MQTT_CERT_FILE", "MQTT_KEY_FILE"].find((n) => env[n]?.trim());
    if (stray) throw new Error(`${stray} is set but MQTT_URL is missing.`);
    return undefined;
  }
  const url = mqttUrl(raw);
  if (password && !username) throw new Error("MQTT_PASSWORD is set but MQTT_USERNAME is missing.");
  // eslint-disable-next-line no-control-regex
  if (username && (username.length > 256 || /[\u0000-\u001f]/.test(username))) throw new Error("MQTT_USERNAME is too long or contains control characters.");

  const clientId = env.MQTT_CLIENT_ID?.trim() || undefined;
  if (clientId && !/^[\x21-\x7E]{1,64}$/.test(clientId)) throw new Error("MQTT_CLIENT_ID must be 1 to 64 visible ASCII characters without spaces.");

  const protocolText = env.MQTT_PROTOCOL?.trim() || "4";
  if (protocolText !== "4" && protocolText !== "5") throw new Error(`MQTT_PROTOCOL must be 4 (MQTT 3.1.1) or 5 (got "${protocolText}").`);

  const secure = url.startsWith("mqtts:") || url.startsWith("wss:");
  const ca = pemFile(env, "MQTT_CA_FILE", readFile);
  const cert = pemFile(env, "MQTT_CERT_FILE", readFile);
  const key = pemFile(env, "MQTT_KEY_FILE", readFile);
  const tlsInsecure = bool(env, "MQTT_TLS_INSECURE", false);
  if (!secure && (ca || cert || key || tlsInsecure)) throw new Error("MQTT_CA_FILE, MQTT_CERT_FILE, MQTT_KEY_FILE and MQTT_TLS_INSECURE need an mqtts:// or wss:// MQTT_URL.");
  if (Boolean(cert) !== Boolean(key)) throw new Error("MQTT_CERT_FILE and MQTT_KEY_FILE go together (a client certificate and its key).");

  const discovery = bool(env, "MQTT_DISCOVERY", true);
  const prefix = env.MQTT_DISCOVERY_PREFIX?.trim() || "homeassistant";
  // eslint-disable-next-line no-control-regex
  if (!/^[^#+/\u0000-\u001f][^#+\u0000-\u001f]*$/.test(prefix) || prefix.endsWith("/") || prefix.length > 64) {
    throw new Error("MQTT_DISCOVERY_PREFIX must be a topic without wildcards and without a leading or trailing / (e.g. homeassistant).");
  }

  let topics: string[] | undefined;
  const topicsText = env.MQTT_TOPICS?.trim();
  if (topicsText) {
    topics = [...new Set(topicsText.split(",").map((t) => t.trim()).filter(Boolean))];
    if (topics.length > IOT_LIMITS.topicFilters) throw new Error(`MQTT_TOPICS lists more than ${IOT_LIMITS.topicFilters} filters.`);
    const bad = topics.find((t) => !isTopicFilter(t));
    if (bad) throw new Error(`MQTT_TOPICS: "${bad}" is not a valid topic filter (+ fills a whole level, # only at the end).`);
  }

  const config: MqttConfig = { url, tlsInsecure, protocol: protocolText === "5" ? 5 : 4, discoveryPrefix: discovery ? prefix : null };
  if (username) config.username = username;
  if (password) config.password = password;
  if (clientId) config.clientId = clientId;
  if (ca) config.ca = ca;
  if (cert) config.cert = cert;
  if (key) config.key = key;
  if (topics) config.topics = topics;
  return config;
}

/** A secret from NAME or NAME_FILE (Docker secrets); both set is an error. */
function secret(env: Env, name: string, readFile: (path: string) => string): string | undefined {
  const direct = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  if (direct && file) throw new Error(`Set either ${name} or ${name}_FILE, not both.`);
  if (file) {
    let content: string;
    try {
      content = readFile(file);
    } catch {
      throw new Error(`${name}_FILE: cannot read ${file}.`);
    }
    const value = content.trim();
    if (!value) throw new Error(`${name}_FILE: ${file} is empty.`);
    return value;
  }
  return direct || undefined;
}

export function parseIotConfig(env: Env, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): IotConfig {
  const numbers = NumbersSchema.safeParse(env);
  if (!numbers.success) throw new Error(numbers.error.issues[0].message);

  const config: IotConfig = {
    rawDays: numbers.data.IOT_RAW_DAYS,
    hourlyDays: numbers.data.IOT_HOURLY_DAYS,
    maxSensors: numbers.data.IOT_MAX_SENSORS,
  };

  const url = env.HA_URL?.trim();
  const token = secret(env, "HA_TOKEN", readFile);
  if (url) {
    const wsUrl = haWebSocketUrl(url);
    if (!token) throw new Error("HA_URL is set but HA_TOKEN or HA_TOKEN_FILE is missing (a long-lived access token from your Home Assistant profile).");
    if (!/^[\x21-\x7E]+$/.test(token)) throw new Error("HA_TOKEN contains spaces or characters a token cannot have.");
    config.ha = { wsUrl, token };
  } else if (token) {
    throw new Error("HA_TOKEN is set but HA_URL is missing.");
  }
  const mqtt = parseMqttConfig(env, readFile);
  if (mqtt) config.mqtt = mqtt;
  return config;
}

/** True when at least one source is configured (otherwise nothing starts). */
export const hasSource = (config: IotConfig) => Boolean(config.ha || config.mqtt);
