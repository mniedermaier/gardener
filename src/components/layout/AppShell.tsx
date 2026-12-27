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
import { usePaletteLoader } from "./usePaletteLoader";

export function AppShell() {
  const { t } = useTranslation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The command palette: its own chunk, mounted before first use (usePaletteLoader).
  const palette = usePaletteLoader();
  const { openPalette } = palette;
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  usePlanTaskSync();
  const [quickAdd, setQuickAdd] = useState<QuickAddRegistration | null>(null);
  const quickAddValue = useMemo(() => ({ registration: quickAdd, setRegistration: setQuickAdd }), [quickAdd]);
  // The map fills the box between top bar and bottom nav and scrolls nothing itself.
  const fullBleed = isFullBleed(pathname);

  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  // Ctrl+K / ⌘K opens the command palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSidebarOpen(false);
        openPalette();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openPalette]);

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
    // On paper the shell is as long as its content: clipped, only the first page would print.
    <QuickAddContext.Provider value={quickAddValue}>
    <div className="flex h-dvh overflow-clip bg-gray-50 print:block print:h-auto print:overflow-visible dark:bg-gray-950">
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
      <div className="flex min-w-0 flex-1 flex-col overflow-clip print:block print:overflow-visible">
        <TopBar onMenuClick={() => setSidebarOpen(true)} onSearchClick={openPalette} />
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
      {palette.Palette && <palette.Palette open={palette.open} onClose={palette.closePalette} initialQuery={palette.typedAhead} />}
    </div>
    </QuickAddContext.Provider>
  );
}
