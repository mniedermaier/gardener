// Loaded with `node --import` by lazyMqtt.test.ts: any attempt to load the mqtt
// package fails, so a backend that starts and answers proves it never loaded it.
import { register } from "node:module";

const hook = `
export async function resolve(specifier, context, next) {
  if (specifier === "mqtt" || specifier.startsWith("mqtt/")) throw new Error("tests: the mqtt package must not be loaded");
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);
