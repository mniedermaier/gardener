import { useEffect, useState } from "react";

/** The value, `delay` ms after it last changed (search and filter inputs: 200 ms, CLAUDE.md). */
export function useDebouncedValue<T>(value: T, delay = 200): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}
