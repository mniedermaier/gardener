import { useCallback, useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ADD_PARAM_KEYS } from "@/components/records/useAddFromUrl";

/** Context handed to an "add" dialog from a deep link (e.g. a planner cell). */
export interface AddPrefill {
  plantId?: string;
  bedId?: string;
  gardenId?: string;
  /** The planting a harvest comes from (planner cell → "Log harvest", design §6.3). */
  plantingId?: string;
}

export interface OpenAddState {
  openAdd?: boolean;
  /** Optional defaults for the add dialog; pages may ignore them. */
  prefill?: AddPrefill;
}

/**
 * Lets the mobile quick-add button (and deep links such as "Ernte erfassen"
 * in the planner) open a page's "add" dialog directly.
 *
 * The caller navigates with `state: { openAdd: true, prefill? }`; the target
 * page hands its dialog opener to this hook and receives the prefill as the
 * first argument. The flag is consumed immediately so a reload or
 * back-navigation does not reopen the dialog.
 */
export function useOpenAddOnNavigate(open: (prefill?: AddPrefill) => void): void {
  useConsumeOpenAdd(open, NO_PARAMS);
}

const NO_PARAMS: readonly string[] = [];

/**
 * Opens on `state.openAdd`, then replaces the entry with the same pathname,
 * query and hash minus `dropParams` and the state flag.
 */
function useConsumeOpenAdd(open: (prefill?: AddPrefill) => void, dropParams: readonly string[]): void {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as OpenAddState | null;
  const shouldOpen = Boolean(state?.openAdd);
  const prefill = state?.prefill;

  const { pathname, search, hash } = location;

  useEffect(() => {
    if (!shouldOpen) return;
    open(prefill);
    // Keep the query and hash (e.g. `/planner?bed=…&at=…`, `/tasks?filter=open`).
    let nextSearch = search;
    if (dropParams.length > 0) {
      const params = new URLSearchParams(search);
      for (const k of dropParams) params.delete(k);
      const rest = params.toString();
      nextSearch = rest ? `?${rest}` : "";
    }
    navigate({ pathname, search: nextSearch, hash }, { replace: true, state: null });
  }, [shouldOpen, open, navigate, pathname, search, hash, prefill, dropParams]);
}

/**
 * Variant for pages whose add dialog takes query-style parameters
 * (`{ plant, bed }`, see `useAddFromUrl`): translates the navigation prefill
 * so "Ernte erfassen: Tomate" opens the dialog with plant and bed filled in.
 *
 * These pages also run `useAddFromUrl`, which may clear its one-shot params in
 * the same commit; consuming the flag with our older copy of the query would
 * bring them back and reopen the dialog, so this variant drops them too.
 */
export function useOpenAddParamsOnNavigate(open: (params: { plant?: string; bed?: string; planting?: string }) => void): void {
  const openWithPrefill = useCallback(
    (prefill?: AddPrefill) => open({ plant: prefill?.plantId, bed: prefill?.bedId, planting: prefill?.plantingId }),
    [open],
  );
  useConsumeOpenAdd(openWithPrefill, ADD_PARAM_KEYS);
}
