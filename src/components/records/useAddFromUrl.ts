import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";

/** Query parameters that open a page's add dialog pre-filled. */
export interface AddParams {
  plant?: string;
  bed?: string;
  animal?: string;
  date?: string;
  /** The planting a harvest comes from (planner cell, design §6.3); the page checks it belongs to plant and bed. */
  planting?: string;
}

/** The one-shot parameters; `useOpenAddOnNavigate` drops them too when it consumes its flag. */
export const ADD_PARAM_KEYS = ["add", "plant", "bed", "animal", "date", "planting"] as const;
const KEYS = ADD_PARAM_KEYS;
/** Planting ids are at most this long (lib/plantings.ts LIMITS.id). */
const MAX_ID = 128;

/**
 * Deep link into an add dialog, e.g. from a planner cell:
 *   #/harvest?plant=tomato&bed=b-gh&planting=pl-…
 *   #/journal?add=1&bed=b-gh
 * Any of ADD_PARAM_KEYS opens the dialog; these parameters are
 * removed afterwards so reload or back does not reopen it. Other parameters
 * (a filter, a view) stay.
 */
export function useAddFromUrl(open: (params: AddParams) => void): void {
  const [searchParams, setSearchParams] = useSearchParams();
  const triggered = KEYS.some((k) => searchParams.has(k));

  useEffect(() => {
    if (!triggered) return;
    const get = (k: string) => searchParams.get(k) || undefined;
    const date = get("date");
    const planting = get("planting");
    open({
      plant: get("plant"), bed: get("bed"), animal: get("animal"),
      date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
      planting: planting && planting.length <= MAX_ID ? planting : undefined,
    });
    const rest = new URLSearchParams(searchParams);
    for (const k of KEYS) rest.delete(k);
    setSearchParams(rest, { replace: true });
  }, [triggered, searchParams, setSearchParams, open]);
}
