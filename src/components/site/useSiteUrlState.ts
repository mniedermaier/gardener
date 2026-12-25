import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/**
 * The map page's transient UI state lives in the URL (§6.3, "Android back"):
 * `?sel=<objectId>` (the selection; the mobile inspector sheet is open exactly
 * when it is set), `?mode=<mode>` and `?view=list`. lib/native.ts closes an
 * open <dialog> or calls history.back(), so back undoes one *step*:
 *
 * | Transition                                        | History                          |
 * |---------------------------------------------------|----------------------------------|
 * | no selection → selection (tap, Enter, list)       | push (state.siteStep = "sel")    |
 * | selection A → B (tap, arrow focus, Home/End)      | replace                          |
 * | a drag or keyboard pick-up that selects           | replace                          |
 * | entering a mode                                   | push ("mode"), selection cleared |
 * | leaving a mode / deselecting                      | back when this entry pushed it, else replace |
 * | Map ↔ List, ?focus= consumed, list *Show on map*   | replace                          |
 * | the sun layer on / off (?sun=1)                    | replace (a layer, not a step)    |
 * | the sensor badges off / on (?sensors=0)            | replace (a layer, not a step)    |
 *
 * A step goes back at most once per history entry (location.key): two callers
 * deselecting in the same turn (a delete, then the effect that drops a stale
 * ?sel=) must not pop the page itself off the history.
 */

export type SiteMode = "draw" | "calibrate" | "align" | "north";
export type SiteView = "map" | "list";
type SiteStep = "sel" | "mode";

interface StepState {
  siteStep?: SiteStep;
}

const MODES: readonly SiteMode[] = ["draw", "calibrate", "align", "north"];
/** How long changes wait for a back the browser has not reported (no popstate; see `back`). */
const BACK_TIMEOUT_MS = 1000;

export interface SiteUrlState {
  sel: string | null;
  mode: SiteMode | null;
  view: SiteView;
  /** ?kind= of Draw mode (the line kind being drawn), unchecked. */
  kind: string | null;
  /** ?focus=<bedId> from the planner ("Show on map" / "Place on map"), until consumed. */
  focus: string | null;
  /** ?sun=1: the sun layer is shown (§9.1). */
  sun: boolean;
  /** The sensor badges (docs/design/iot.md §9.3): shown unless ?sensors=0. */
  sensors: boolean;
  /** `via: "drag"` never pushes (a drag is not a navigation step). */
  select: (id: string, via?: "tap" | "drag") => void;
  deselect: () => void;
  enterMode: (mode: SiteMode, extra?: Record<string, string>) => void;
  leaveMode: () => void;
  setView: (view: SiteView) => void;
  /** Replaces ?focus= by ?sel= (or drops it). */
  consumeFocus: (sel: string | null) => void;
  /** The list's *Show on map*: back to the map with the object selected, in one replace. */
  showOnMap: (id: string) => void;
  /** Shows or hides the sun layer (one replace: a layer is not a navigation step). */
  setSun: (on: boolean) => void;
  /** Shows or hides the sensor badges (one replace, like the sun layer). */
  setSensors: (on: boolean) => void;
}

export function useSiteUrlState(): SiteUrlState {
  const location = useLocation();
  const navigate = useNavigate();
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const step = (location.state as StepState | null)?.siteStep;
  const backedFrom = useRef<string | null>(null);

  const sel = params.get("sel");
  const rawMode = params.get("mode");
  const mode = rawMode && (MODES as readonly string[]).includes(rawMode) ? (rawMode as SiteMode) : null;
  const view: SiteView = params.get("view") === "list" ? "list" : "map";
  const focus = params.get("focus");
  const kind = params.get("kind");
  const sun = params.get("sun") === "1";
  const sensors = params.get("sensors") !== "0";

  const go = useCallback((edit: (p: URLSearchParams) => void, opts: { replace: boolean; state?: StepState | null }) => {
    const next = new URLSearchParams(location.search);
    edit(next);
    const search = next.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: opts.replace, state: opts.state ?? null });
  }, [location.pathname, location.search, location.hash, navigate]);

  /**
   * react-router applies a location in a transition: between a back and its commit this hook still
   * sees the entry the browser has left. A change made then (a tap on another object, an arrow key)
   * would replace the entry the browser went back to. It waits instead: the latest one is replayed
   * on the new location (`pending`), so the user's tap is not lost.
   */
  const pending = useRef<((api: SiteUrlState) => void) | null>(null);
  const defer = useCallback((fn: (api: SiteUrlState) => void) => {
    if (backedFrom.current === null || backedFrom.current !== location.key) return false;
    pending.current = fn;
    return true;
  }, [location.key]);

  // A back that never produces a location (nothing to go back to) must not hold changes forever:
  // after a second the guard is released and a held change is dropped — it was asked for against
  // an entry the browser may or may not have left, and running it could rewrite the wrong one.
  // Once the browser reports the back (popstate), it has left the entry: the location follows, however
  // long react-router's transition takes (a lazy route, a slow device), so the hold stays until it does.
  const backTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popListener = useRef<(() => void) | null>(null);
  const stopBackWatch = useCallback(() => {
    if (backTimer.current) clearTimeout(backTimer.current);
    backTimer.current = null;
    if (popListener.current) window.removeEventListener("popstate", popListener.current);
    popListener.current = null;
  }, []);
  const back = useCallback(() => {
    if (backedFrom.current === location.key) return;
    backedFrom.current = location.key;
    stopBackWatch();
    const onPop = () => {
      // The browser went back: keep the guard, the location effect below releases it.
      if (backTimer.current) clearTimeout(backTimer.current);
      backTimer.current = null;
    };
    popListener.current = onPop;
    window.addEventListener("popstate", onPop, { once: true });
    backTimer.current = setTimeout(() => {
      stopBackWatch();
      backedFrom.current = null;
      pending.current = null;
    }, BACK_TIMEOUT_MS);
    navigate(-1);
  }, [location.key, navigate, stopBackWatch]);
  useEffect(() => stopBackWatch, [stopBackWatch]);

  const select = useCallback((id: string, via: "tap" | "drag" = "tap") => {
    if (defer((a) => a.select(id, via))) return;
    if (sel === id) return;
    if (sel === null && via === "tap") {
      go((p) => p.set("sel", id), { replace: false, state: { siteStep: "sel" } });
    } else {
      // Keep the entry's step: a later deselect still pops the entry that pushed the selection.
      go((p) => p.set("sel", id), { replace: true, state: step ? { siteStep: step } : null });
    }
  }, [sel, step, go, defer]);

  const deselect = useCallback(() => {
    if (sel === null) return;
    if (step === "sel") back();
    else go((p) => p.delete("sel"), { replace: true, state: step ? { siteStep: step } : null });
  }, [sel, step, back, go]);

  const enterMode = useCallback((m: SiteMode, extra: Record<string, string> = {}) => {
    if (defer((a) => a.enterMode(m, extra))) return;
    go((p) => {
      p.delete("sel");
      p.set("mode", m);
      for (const [k, v] of Object.entries(extra)) p.set(k, v);
    }, { replace: false, state: { siteStep: "mode" } });
  }, [go, defer]);

  const leaveMode = useCallback(() => {
    if (mode === null) return;
    if (step === "mode") back();
    else go((p) => { p.delete("mode"); p.delete("kind"); }, { replace: true });
  }, [mode, step, back, go]);

  const setView = useCallback((v: SiteView) => {
    if (defer((a) => a.setView(v))) return;
    go((p) => {
      if (v === "list") p.set("view", "list");
      else p.delete("view");
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step, defer]);

  const consumeFocus = useCallback((id: string | null) => {
    go((p) => {
      p.delete("focus");
      if (id) p.set("sel", id);
    }, { replace: true });
  }, [go]);

  const showOnMap = useCallback((id: string) => {
    if (defer((a) => a.showOnMap(id))) return;
    go((p) => {
      p.delete("view");
      p.set("sel", id);
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step, defer]);

  const setSun = useCallback((on: boolean) => {
    if (defer((a) => a.setSun(on))) return;
    go((p) => {
      if (on) p.set("sun", "1");
      else p.delete("sun");
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step, defer]);

  const setSensors = useCallback((on: boolean) => {
    if (defer((a) => a.setSensors(on))) return;
    go((p) => {
      if (on) p.delete("sensors");
      else p.set("sensors", "0");
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step, defer]);

  const api: SiteUrlState = { sel, mode, view, kind, focus, sun, sensors, select, deselect, enterMode, leaveMode, setView, consumeFocus, showOnMap, setSun, setSensors };
  const latest = useRef(api);
  useEffect(() => {
    latest.current = api;
  });
  // A new entry (back, forward, any navigation) may be stepped back from again; only the same
  // turn's repeated calls, which still see the old key, are swallowed. A change that waited for
  // the back is made now, on the location the back reached.
  useEffect(() => {
    if (backedFrom.current === location.key) return;
    backedFrom.current = null;
    stopBackWatch();
    const fn = pending.current;
    pending.current = null;
    fn?.(latest.current);
  }, [location.key, stopBackWatch]);

  return api;
}
