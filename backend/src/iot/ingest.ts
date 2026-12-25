import type { CompressedState, EntitiesEvent } from "./homeassistant.js";

/**
 * Home Assistant entity events as ingest events (docs/design/iot.md §5.1).
 * Keeps the full compressed state of every streamed entity, so a diff (`c`)
 * can be applied and its value read with the entity's current attributes.
 * Pure apart from the map it owns.
 */

export type IngestEvent =
  /**
   * A new state (value or gap) at `lu` (seconds), from a snapshot/add (`snapshot`) or a change.
   * `lc`: when the state itself last changed (a snapshot's `lu` moves with every attribute update,
   * so it can be later); the end of an irrigation run is the valve's `lc` (§8).
   */
  | { type: "state"; key: string; state: unknown; lu: number; lc?: number; snapshot: boolean }
  /** A message without a new state (attributes or context only). */
  | { type: "seen"; key: string; lu: number }
  /** The entity's state was removed (entity deleted, disabled, or an integration reloading). */
  | { type: "removed"; key: string };

export class HaEntityCache {
  private states = new Map<string, CompressedState>();

  get(key: string): CompressedState | undefined {
    return this.states.get(key);
  }

  clear(): void {
    this.states.clear();
  }

  /** Turns one entities event into ingest events, updating the cache. `now` is used when a change carries no time. */
  apply(event: EntitiesEvent, nowS: number): IngestEvent[] {
    const out: IngestEvent[] = [];
    if (event.a && typeof event.a === "object") {
      for (const [key, st] of Object.entries(event.a)) {
        if (!st || typeof st !== "object") continue;
        this.states.set(key, { ...st });
        // `lu` is left out when it equals `lc`.
        const lu = num(st.lu) ?? num(st.lc) ?? nowS;
        const lc = num(st.lc);
        out.push(lc !== undefined ? { type: "state", key, state: st.s, lu, lc, snapshot: true } : { type: "state", key, state: st.s, lu, snapshot: true });
      }
    }
    if (event.c && typeof event.c === "object") {
      for (const [key, diff] of Object.entries(event.c)) {
        if (!diff || typeof diff !== "object") continue;
        const prev = this.states.get(key) ?? {};
        const plus = diff["+"] ?? {};
        const next: CompressedState = { ...prev };
        if ("s" in plus) next.s = plus.s;
        if (plus.a && typeof plus.a === "object") next.a = { ...prev.a, ...plus.a };
        const removed = diff["-"]?.a;
        if (Array.isArray(removed) && next.a) {
          next.a = { ...next.a };
          for (const k of removed) delete next.a[k];
        }
        // A changed state brings `lc` (then last_updated equals it), otherwise `lu`.
        const lu = num(plus.lc) ?? num(plus.lu) ?? nowS;
        if (num(plus.lc) !== undefined) {
          next.lc = num(plus.lc);
          delete next.lu;
        } else if (num(plus.lu) !== undefined) next.lu = num(plus.lu);
        this.states.set(key, next);
        const lc = num(plus.lc);
        out.push("s" in plus ? { type: "state", key, state: plus.s, lu, ...(lc !== undefined ? { lc } : {}), snapshot: false } : { type: "seen", key, lu });
      }
    }
    if (Array.isArray(event.r)) {
      for (const key of event.r) {
        if (typeof key !== "string") continue;
        this.states.delete(key);
        out.push({ type: "removed", key });
      }
    }
    return out;
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
