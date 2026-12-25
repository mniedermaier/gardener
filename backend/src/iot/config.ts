import { readFileSync } from "node:fs";
import { z } from "zod";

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
  rawDays: number;
  hourlyDays: number;
  maxSensors: number;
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
  return config;
}

/** True when at least one source is configured (otherwise nothing starts). */
export const hasSource = (config: IotConfig) => Boolean(config.ha);
