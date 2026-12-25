import { createContext, useContext, useEffect, useRef } from "react";

/**
 * A page that owns the floating quick-add button while it is mounted
 * (docs/design/property-map.md §6.3a): on `/map` a tap opens the map's own
 * add sheet instead of the global quick-add sheet, without navigating, so
 * the URL (`?sel=`, `?view=`) and the history stay as they are.
 */
export interface QuickAddRegistration {
  /** Called on a tap, instead of the button's own action. */
  handler: () => void;
  /** Accessible name of the button while registered. */
  label: string;
  /** Height of the page's own bottom toolbar: the button floats above it. */
  bottomOffset: number;
  /** Not rendered (a mode or a sheet is open, where it would cover Done/Cancel). */
  hidden: boolean;
  /** Shown but not usable (the map is at a size limit; the page says why). */
  disabled?: boolean;
}

export interface QuickAddContextValue {
  registration: QuickAddRegistration | null;
  setRegistration: (registration: QuickAddRegistration | null) => void;
}

export const QuickAddContext = createContext<QuickAddContextValue>({ registration: null, setRegistration: () => {} });

/** The current registration, for QuickAdd. */
export function useQuickAddContext(): QuickAddContextValue {
  return useContext(QuickAddContext);
}

/**
 * Registers the page's quick-add handler while mounted and clears it on
 * unmount. The handler may change identity on every render: the button
 * calls the latest one.
 */
export function useQuickAddRegistration(registration: Omit<QuickAddRegistration, "handler"> & { handler: () => void }): void {
  const { setRegistration } = useQuickAddContext();
  const handlerRef = useRef(registration.handler);
  useEffect(() => {
    handlerRef.current = registration.handler;
  });
  const { label, bottomOffset, hidden, disabled } = registration;
  useEffect(() => {
    setRegistration({ handler: () => handlerRef.current(), label, bottomOffset, hidden, disabled });
  }, [setRegistration, label, bottomOffset, hidden, disabled]);
  useEffect(() => () => setRegistration(null), [setRegistration]);
}
