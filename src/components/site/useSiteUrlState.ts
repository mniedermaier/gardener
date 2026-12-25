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

export interface SiteUrlState {
  sel: string | null;
  mode: SiteMode | null;
  view: SiteView;
  /** ?focus=<bedId> from the planner ("Show on map" / "Place on map"), until consumed. */
  focus: string | null;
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

  const go = useCallback((edit: (p: URLSearchParams) => void, opts: { replace: boolean; state?: StepState | null }) => {
    const next = new URLSearchParams(location.search);
    edit(next);
    const search = next.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: opts.replace, state: opts.state ?? null });
  }, [location.pathname, location.search, location.hash, navigate]);

  // A new entry (back, forward, any navigation) may be stepped back from again; only the same
  // turn's repeated calls, which still see the old key, are swallowed.
  useEffect(() => {
    if (backedFrom.current !== location.key) backedFrom.current = null;
  }, [location.key]);

  const back = useCallback(() => {
    if (backedFrom.current === location.key) return;
    backedFrom.current = location.key;
    navigate(-1);
  }, [location.key, navigate]);

  const select = useCallback((id: string, via: "tap" | "drag" = "tap") => {
    if (sel === id) return;
    if (sel === null && via === "tap") {
      go((p) => p.set("sel", id), { replace: false, state: { siteStep: "sel" } });
    } else {
      // Keep the entry's step: a later deselect still pops the entry that pushed the selection.
      go((p) => p.set("sel", id), { replace: true, state: step ? { siteStep: step } : null });
    }
  }, [sel, step, go]);

  const deselect = useCallback(() => {
    if (sel === null) return;
    if (step === "sel") back();
    else go((p) => p.delete("sel"), { replace: true, state: step ? { siteStep: step } : null });
  }, [sel, step, back, go]);

  const enterMode = useCallback((m: SiteMode, extra: Record<string, string> = {}) => {
    go((p) => {
      p.delete("sel");
      p.set("mode", m);
      for (const [k, v] of Object.entries(extra)) p.set(k, v);
    }, { replace: false, state: { siteStep: "mode" } });
  }, [go]);

  const leaveMode = useCallback(() => {
    if (mode === null) return;
    if (step === "mode") back();
    else go((p) => { p.delete("mode"); p.delete("kind"); }, { replace: true });
  }, [mode, step, back, go]);

  const setView = useCallback((v: SiteView) => {
    go((p) => {
      if (v === "list") p.set("view", "list");
      else p.delete("view");
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step]);

  const consumeFocus = useCallback((id: string | null) => {
    go((p) => {
      p.delete("focus");
      if (id) p.set("sel", id);
    }, { replace: true });
  }, [go]);

  const showOnMap = useCallback((id: string) => {
    go((p) => {
      p.delete("view");
      p.set("sel", id);
    }, { replace: true, state: step ? { siteStep: step } : null });
  }, [go, step]);

  return { sel, mode, view, focus, select, deselect, enterMode, leaveMode, setView, consumeFocus, showOnMap };
}
