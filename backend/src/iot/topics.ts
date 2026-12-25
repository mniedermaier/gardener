import { IOT_LIMITS } from "../limits.js";

/**
 * MQTT topic names and filters (docs/design/iot.md §4.4). Pure.
 */

const utf8 = new TextEncoder();
export const topicBytes = (topic: string) => utf8.encode(topic).length;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A topic Gardener may subscribe to as a state or availability topic: no wildcards, no control characters, within the cap. */
export function isTopicName(topic: unknown): topic is string {
  return (
    typeof topic === "string" &&
    topic.length > 0 &&
    !topic.includes("+") &&
    !topic.includes("#") &&
    !CONTROL.test(topic) &&
    topicBytes(topic) <= IOT_LIMITS.topicBytes
  );
}

/** A valid subscription filter: `+` fills a whole level, `#` only as the whole last level. */
export function isTopicFilter(filter: string): boolean {
  if (!filter || CONTROL.test(filter) || topicBytes(filter) > IOT_LIMITS.topicBytes) return false;
  const levels = filter.split("/");
  return levels.every((level, i) => {
    if (level.includes("#")) return level === "#" && i === levels.length - 1;
    if (level.includes("+")) return level === "+";
    return true;
  });
}

/**
 * Whether `topic` matches `filter` by the MQTT rules; a wildcard in the first
 * level does not match a topic starting with `$` (broker topics).
 */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  if (topic.startsWith("$") && (f[0] === "+" || f[0] === "#")) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** Whether a topic is inside the allowlist (true for every topic when there is none). */
export function allowedTopic(allowlist: readonly string[] | undefined, topic: string): boolean {
  return !allowlist || allowlist.some((f) => topicMatches(f, topic));
}
