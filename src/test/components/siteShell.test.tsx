import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { useEffect } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import { AppShell } from "@/components/layout/AppShell";
import { QUICK_ACTIONS } from "@/components/layout/quickActions";
import { FULL_BLEED_ROUTES } from "@/components/layout/navigation";
import { en, i18n, pot, seedGarden, stubBrowser } from "./siteTestUtils";

/**
 * /map in the shell (docs/design/property-map.md §6.3a): full-bleed <main>,
 * and the floating quick-add button owned by the page through QuickAddContext.
 */

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: () => {}, confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { SiteMapPage } = await import("@/components/site/SiteMapPage");

const nav = {} as { go: ReturnType<typeof useNavigate> };
function Where() {
  const l = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    nav.go = navigate;
  });
  return <output data-testid="location">{l.pathname + l.search}</output>;
}

function renderShell(path: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/", path]} initialIndex={1}>
        <Where />
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<p>home</p>} />
            <Route path="/map" element={<SiteMapPage />} />
            <Route path="/harvest" element={<p>harvest</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const fab = () => screen.queryByRole("button", { name: en.site.add.button });
const where = () => screen.getByTestId("location").textContent;

beforeEach(() => {
  stubBrowser({ wide: false });
  Element.prototype.scrollTo = vi.fn();
  // The phone toolbar measures 52 px tall, and so does the block around it (no sun bar, no limit hint).
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-site-toolbar") || this.hasAttribute("data-site-bottom")) return { x: 0, y: 0, width: 390, height: 52, top: 0, left: 0, right: 390, bottom: 52, toJSON: () => ({}) } as DOMRect;
    return real.call(this);
  });
});

afterEach(() => vi.restoreAllMocks());

describe("/map in the shell", () => {
  it("is full-bleed: <main> ends on the bottom nav and does not scroll; other pages keep their padding", () => {
    seedGarden();
    renderShell("/map");
    const main = document.querySelector("main")!;
    expect(main).toHaveClass("pb-safe-bottomnav");
    expect(main).not.toHaveClass("p-4");
    expect(main).not.toHaveClass("overflow-y-auto");
    act(() => nav.go("/harvest"));
    expect(main).toHaveClass("pb-safe-nav", "overflow-y-auto");
    expect(main).not.toHaveClass("pb-safe-bottomnav");
    expect(FULL_BLEED_ROUTES).toEqual(["/map"]);
  });

  it("one tap on the FAB opens the map's add sheet; the URL and the history stay as they are", () => {
    seedGarden();
    renderShell("/map?view=list");
    fireEvent.click(fab()!);
    expect(screen.getByRole("dialog", { name: en.site.add.title })).toBeInTheDocument();
    expect(where()).toBe("/map?view=list");
    act(() => nav.go(-1));
    expect(where()).toBe("/");
  });

  it("floats above the page's toolbar and follows the registration", () => {
    seedGarden();
    renderShell("/map");
    expect(fab()!.style.bottom).toContain("+ 52px");
    act(() => nav.go("/map?view=list", { replace: true }));
    expect(fab()!.style.bottom).toContain("+ 0px");
  });

  it("is hidden while an object is selected or a mode is open", () => {
    seedGarden({ objects: [pot("p1", 600, 100)] });
    renderShell("/map?sel=p1");
    expect(fab()).toBeNull();
    act(() => nav.go("/map?mode=draw", { replace: true }));
    expect(fab()).toBeNull();
    act(() => nav.go("/map", { replace: true }));
    expect(fab()).not.toBeNull();
  });

  it("after leaving /map the registration is gone and the button is the global quick add again", () => {
    seedGarden();
    renderShell("/map");
    expect(fab()).not.toBeNull();
    act(() => nav.go("/"));
    expect(fab()).toBeNull();
    expect(screen.getByRole("button", { name: en.quickAdd.title })).toBeInTheDocument();
  });

  it("is wired without DOM queries, and /map is no quick action", () => {
    expect(readFileSync("src/components/layout/QuickAdd.tsx", "utf8")).not.toMatch(/querySelector|getElementBy/);
    expect(QUICK_ACTIONS.map((a) => a.to)).not.toContain("/map");
  });
});
