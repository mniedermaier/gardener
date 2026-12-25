import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Sidebar } from "./Sidebar";
import { TopBar } from "./TopBar";
import { BottomNav } from "./BottomNav";
import { QuickAdd } from "./QuickAdd";
import { SectionTabs } from "./SectionTabs";
import { usePlanTaskSync } from "@/hooks/usePlanTaskSync";
import { isFullBleed } from "./navigation";
import { QuickAddContext, type QuickAddRegistration } from "./quickAddContext";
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

export function AppShell() {
  const { t } = useTranslation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The palette is its own chunk, mounted (closed) once the browser is idle after the first paint, or as
  // soon as the pointer or focus reaches the search field, so Ctrl+K opens it at once like a static import.
  const [CommandPalette, setCommandPalette] = useState<Palette | null>(null);
  // Keys typed after Ctrl+K before the chunk arrived (slow network): kept from the page, handed to the palette.
  const [typedAhead, setTypedAhead] = useState("");
  const { toast } = useToast();
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  usePlanTaskSync();
  const [quickAdd, setQuickAdd] = useState<QuickAddRegistration | null>(null);
  const quickAddValue = useMemo(() => ({ registration: quickAdd, setRegistration: setQuickAdd }), [quickAdd]);
  // The map fills the box between top bar and bottom nav and scrolls nothing itself.
  const fullBleed = isFullBleed(pathname);

  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const closePalette = useCallback(() => { setPaletteOpen(false); setTypedAhead(""); }, []);
  const mountPalette = useCallback(() => loadPalette().then((c) => { setCommandPalette(() => c); }), []);

  useEffect(() => {
    let cancelled = false;
    const run = () => { if (!cancelled) mountPalette().catch(() => {}); };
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
  }, [mountPalette]);

  // Asked to open before the chunk is there: load it now (again, after a failed attempt). Until it opens,
  // typed characters go to its query, not into the page field that had the focus; Esc gives up.
  const waiting = paletteOpen && !CommandPalette;
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    mountPalette().catch(() => {
      if (!active) return;
      setPaletteOpen(false);
      setTypedAhead("");
      toast(t("search.unavailable"), "error");
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") { e.preventDefault(); setPaletteOpen(false); setTypedAhead(""); return; }
      if (e.key.length === 1) setTypedAhead((q) => q + e.key);
      else if (e.key === "Backspace") setTypedAhead((q) => q.slice(0, -1));
      else if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => { active = false; window.removeEventListener("keydown", onKey, true); };
  }, [waiting, mountPalette, toast, t]);

  // Ctrl+K / ⌘K opens the command palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSidebarOpen(false);
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A new page starts at the top (main is the scroll container, not window).
  useEffect(() => {
    if (pathname) mainRef.current?.scrollTo({ top: 0 });
  }, [pathname]);

  return (
    // h-dvh instead of h-screen: on mobile browsers the address bar shrinks
    // the visible viewport, and h-screen would leave the bottom nav off-screen.
    // overflow-clip (not hidden): a clipped box cannot be scrolled, so an
    // Element.scrollIntoView inside <main> can never shift the shell and push
    // the top bar out of view.
    <QuickAddContext.Provider value={quickAddValue}>
    <div className="flex h-dvh overflow-clip bg-gray-50 dark:bg-gray-950">
      {/* Skip link: first tab stop, jumps past sidebar, top bar and section tabs.
          A hash link would fight the HashRouter, so it moves focus directly. */}
      <a
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          mainRef.current?.focus();
        }}
        className="sr-only z-[60] rounded-lg bg-white px-4 py-3 text-sm font-semibold text-garden-800 shadow-lg focus:not-sr-only focus:fixed focus:top-2 focus:left-2 dark:bg-gray-900 dark:text-garden-200"
      >
        {t("shell.skipToContent")}
      </a>
      <Sidebar open={sidebarOpen} onClose={closeSidebar} />
      <div className="flex min-w-0 flex-1 flex-col overflow-clip">
        <TopBar onMenuClick={() => setSidebarOpen(true)} onSearchClick={() => setPaletteOpen(true)} />
        <SectionTabs />
        <main
          ref={mainRef}
          id="main"
          tabIndex={-1}
          className={`relative min-h-0 flex-1 bg-gray-50 focus-visible:outline-none dark:bg-gray-950 ${
            fullBleed ? "overflow-hidden p-0 pb-safe-bottomnav sm:pb-0" : "overflow-y-auto p-4 pb-safe-nav sm:pb-6 md:p-6 lg:px-8"
          }`}
        >
          <Outlet />
        </main>
      </div>
      <QuickAdd hidden={sidebarOpen} />
      <BottomNav onMenuClick={() => setSidebarOpen((o) => !o)} sidebarOpen={sidebarOpen} />
      {CommandPalette && <CommandPalette open={paletteOpen} onClose={closePalette} initialQuery={typedAhead} />}
    </div>
    </QuickAddContext.Provider>
  );
}
