import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/Toast";

type Palette = typeof import("./CommandPalette").CommandPalette;

let palettePromise: Promise<Palette> | null = null;
/** The command palette's chunk, loaded once; a failed load is forgotten so the next attempt fetches again. */
function loadPalette(): Promise<Palette> {
  palettePromise ??= import("./CommandPalette").then(
    (m) => m.CommandPalette,
    (e: unknown) => { palettePromise = null; throw e; },
  );
  return palettePromise;
}

/**
 * The command palette as its own chunk that behaves like a static import. It is mounted (closed) once the
 * browser is idle after the first paint, or as soon as the pointer or focus reaches the search field
 * (`[data-palette-trigger]`), so Ctrl+K opens it at once. Asked to open before the chunk is there (slow
 * network), it loads it now and keeps the keys typed meanwhile from the page, as the palette's
 * `initialQuery`; Esc gives up. A failed load says so and is retried on the next open.
 */
export function usePaletteLoader() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [Palette, setPalette] = useState<Palette | null>(null);
  const [typedAhead, setTypedAhead] = useState("");

  const openPalette = useCallback(() => setOpen(true), []);
  const closePalette = useCallback(() => { setOpen(false); setTypedAhead(""); }, []);
  const mount = useCallback(() => loadPalette().then((c) => { setPalette(() => c); }), []);

  useEffect(() => {
    let cancelled = false;
    const run = () => { if (!cancelled) mount().catch(() => {}); };
    const id = typeof window.requestIdleCallback === "function" ? window.requestIdleCallback(run, { timeout: 3000 }) : window.setTimeout(run, 1500);
    // Hover or focus on the search field: fetch now, the click follows within a few hundred ms.
    const warm = (e: Event) => { if (e.target instanceof Element && e.target.closest("[data-palette-trigger]")) run(); };
    document.addEventListener("pointerover", warm);
    document.addEventListener("focusin", warm);
    return () => {
      cancelled = true;
      if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(id);
      else window.clearTimeout(id);
      document.removeEventListener("pointerover", warm);
      document.removeEventListener("focusin", warm);
    };
  }, [mount]);

  const waiting = open && !Palette;
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    mount().catch(() => {
      if (!active) return;
      closePalette();
      toast(t("search.unavailable"), "error");
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // An IME composition is kept from the page (it cannot be replayed into the palette).
      if (e.isComposing || e.key === "Process") { /* swallowed */ }
      else if (e.key === "Escape") closePalette();
      // One character (an emoji is one, of two UTF-16 units) joins the query.
      else if ([...e.key].length === 1) setTypedAhead((q) => q + e.key);
      else if (e.key === "Backspace") setTypedAhead((q) => q.slice(0, -1));
      else if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => { active = false; window.removeEventListener("keydown", onKey, true); };
  }, [waiting, mount, closePalette, toast, t]);

  return { open, openPalette, closePalette, Palette, typedAhead };
}
