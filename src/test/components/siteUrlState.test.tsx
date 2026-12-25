import { describe, it, expect, vi } from "vitest";
import { useEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useSiteUrlState, type SiteUrlState } from "@/components/site/useSiteUrlState";

/**
 * The map's transient state in the URL and what Android back does with it
 * (docs/design/property-map.md §6.3): one history step per selection, per mode,
 * none for drags and Map ↔ List.
 */

/** What the harness hands out after every render. */
const h = {} as { api: SiteUrlState; back: () => void; forward: () => void };

function MapPage() {
  const api = useSiteUrlState();
  useEffect(() => {
    h.api = api;
  });
  const location = useLocation();
  return <p data-testid="where">{location.pathname + location.search}</p>;
}

function Back() {
  const navigate = useNavigate();
  useEffect(() => {
    h.back = () => navigate(-1);
    h.forward = () => navigate(1);
  });
  return null;
}

function renderMap(at = "/map") {
  render(
    <MemoryRouter initialEntries={["/", at]} initialIndex={1}>
      <Back />
      <Routes>
        <Route path="/" element={<p data-testid="where">/</p>} />
        <Route path="/map" element={<MapPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId("where").textContent;
const run = (fn: () => void) => act(() => fn());

describe("site URL state", () => {
  it("selecting A, then B, then C adds one history entry: one back deselects, the next leaves /map", () => {
    renderMap();
    run(() => h.api.select("a"));
    run(() => h.api.select("b"));
    run(() => h.api.select("c"));
    expect(where()).toBe("/map?sel=c");
    run(() => h.back());
    expect(where()).toBe("/map");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("a drag that selects an object adds no entry", () => {
    renderMap();
    run(() => h.api.select("a", "drag"));
    expect(where()).toBe("/map?sel=a");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("Map ↔ List adds no entry", () => {
    renderMap();
    run(() => h.api.setView("list"));
    expect(where()).toBe("/map?view=list");
    run(() => h.api.setView("map"));
    run(() => h.api.setView("list"));
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("deselecting (Esc) after a pushed selection goes back, so the history is as before", () => {
    renderMap();
    run(() => h.api.select("a"));
    run(() => h.api.select("b"));
    run(() => h.api.deselect());
    expect(where()).toBe("/map");
    // Nothing was left behind: one back leaves the map.
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("a selection that came with the URL is cleared in place", () => {
    renderMap("/map?sel=a");
    run(() => h.api.deselect());
    expect(where()).toBe("/map");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("Android back: closes the selection, then leaves a mode without side effects, then leaves /map", () => {
    renderMap();
    run(() => h.api.select("a"));
    run(() => h.back());
    expect(where()).toBe("/map");
    expect(h.api.sel).toBeNull();

    run(() => h.api.enterMode("draw", { kind: "path" }));
    expect(h.api.mode).toBe("draw");
    expect(where()).toBe("/map?mode=draw&kind=path");
    run(() => h.back());
    expect(h.api.mode).toBeNull();
    expect(where()).toBe("/map");

    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("entering a mode clears the selection; leaving it goes back", () => {
    renderMap();
    run(() => h.api.select("a"));
    run(() => h.api.enterMode("draw"));
    expect(h.api.sel).toBeNull();
    run(() => h.api.leaveMode());
    expect(where()).toBe("/map?sel=a");
  });

  it("?focus= is consumed into ?sel= in place; Show on map leaves the list in place", () => {
    renderMap("/map?focus=b1");
    expect(h.api.focus).toBe("b1");
    run(() => h.api.consumeFocus("so-bed-b1"));
    expect(where()).toBe("/map?sel=so-bed-b1");
    run(() => h.api.setView("list"));
    run(() => h.api.showOnMap("x"));
    expect(where()).toBe("/map?sel=x");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("two deselects from the same entry (delete + the stale-?sel= effect) go back once and stay on /map", () => {
    renderMap();
    run(() => h.api.select("a"));
    const { deselect } = h.api;
    run(() => {
      deselect();
      deselect();
    });
    expect(where()).toBe("/map");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("after back and forward onto the same entry, deselect and leaveMode step back again", () => {
    renderMap();
    run(() => h.api.select("a"));
    run(() => h.api.deselect());
    expect(where()).toBe("/map");
    run(() => h.forward());
    expect(where()).toBe("/map?sel=a");
    run(() => h.api.deselect());
    expect(where()).toBe("/map");

    run(() => h.api.enterMode("draw"));
    run(() => h.api.leaveMode());
    expect(where()).toBe("/map");
    run(() => h.forward());
    expect(where()).toBe("/map?mode=draw");
    run(() => h.api.leaveMode());
    expect(where()).toBe("/map");
  });

  it("a select made while a back is pending waits for it: pushed on the entry the back reached, not replacing it", () => {
    renderMap();
    run(() => h.api.select("a"));
    const { deselect, select } = h.api;
    run(() => {
      deselect();
      select("b");
    });
    expect(where()).toBe("/map?sel=b");
    run(() => h.api.deselect());
    expect(where()).toBe("/map");
    run(() => h.back());
    expect(where()).toBe("/");
  });

  it("a back that never arrives releases its hold after a second: the held change is dropped, the next one runs", () => {
    vi.useFakeTimers();
    try {
      // The selection is the first entry: navigate(-1) has nowhere to go.
      render(
        <MemoryRouter initialEntries={[{ pathname: "/map", search: "?sel=a", state: { siteStep: "sel" } }]}>
          <Routes><Route path="/map" element={<MapPage />} /></Routes>
        </MemoryRouter>,
      );
      run(() => h.api.deselect());
      expect(where()).toBe("/map?sel=a");
      run(() => h.api.select("b"));
      expect(where()).toBe("/map?sel=a");
      act(() => { vi.advanceTimersByTime(1100); });
      expect(where()).toBe("/map?sel=a");
      run(() => h.api.select("c"));
      expect(where()).toBe("/map?sel=c");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a back the browser has reported (popstate) keeps its hold past a second, until the location arrives", () => {
    vi.useFakeTimers();
    try {
      // navigate(-1) has nowhere to go in the MemoryRouter, so the router never commits: the popstate
      // stands in for a browser that has left the entry while react-router's transition is still running.
      render(
        <MemoryRouter initialEntries={[{ pathname: "/map", search: "?sel=a", state: { siteStep: "sel" } }]}>
          <Routes><Route path="/map" element={<MapPage />} /></Routes>
        </MemoryRouter>,
      );
      run(() => h.api.deselect());
      act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
      act(() => { vi.advanceTimersByTime(5000); });
      // Still held: a change now would rewrite the entry the browser has left.
      run(() => h.api.select("c"));
      expect(where()).toBe("/map?sel=a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a popstate after the hold was released does not hold the next back forever", () => {
    vi.useFakeTimers();
    try {
      render(
        <MemoryRouter initialEntries={[{ pathname: "/map", search: "?sel=a", state: { siteStep: "sel" } }]}>
          <Routes><Route path="/map" element={<MapPage />} /></Routes>
        </MemoryRouter>,
      );
      run(() => h.api.deselect());
      act(() => { vi.advanceTimersByTime(1100); }); // released: the listener is gone with it
      run(() => h.api.select("b"));
      expect(where()).toBe("/map?sel=b");
      act(() => { window.dispatchEvent(new PopStateEvent("popstate")); }); // someone else's popstate
      run(() => h.api.select("c"));
      expect(where()).toBe("/map?sel=c");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the sun layer (?sun=1) is a replace: one back from the map with the sun on leaves /map; a mode keeps it", () => {
    renderMap();
    run(() => h.api.setSun(true));
    expect(where()).toBe("/map?sun=1");
    expect(h.api.sun).toBe(true);
    run(() => h.api.enterMode("north"));
    expect(where()).toBe("/map?sun=1&mode=north");
    run(() => h.api.leaveMode());
    expect(where()).toBe("/map?sun=1");
    run(() => h.api.setSun(false));
    expect(where()).toBe("/map");
    run(() => h.back());
    expect(where()).toBe("/");
  });
});
