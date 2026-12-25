import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactNode } from "react";
import { useStore } from "@/store";
import type { SiteLayer, SiteObject } from "@/types/garden";
import { SiteRenderProbeContext, type SiteRenderProbe } from "@/components/site/renderProbe";

/** Shared set-up for the property-map component tests (docs/design/property-map.md §18 PR 2). */

export const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
export const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

export const STAMP = "2026-01-01T00:00:00.000Z";

/** jsdom lacks <dialog>, matchMedia, scrollIntoView and pointer capture; `wide` = the sm breakpoint matches. */
export function stubBrowser({ wide = true, reducedMotion = false } = {}) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width") ? wide : query.includes("reduced-motion") ? reducedMotion : false,
    media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
}

export const pot = (id: string, x: number, y: number, extra: Partial<SiteObject> = {}): SiteObject =>
  ({ id, kind: "pot", x, y, rotationDeg: 0, z: 300, diameterCm: 40, updatedAt: STAMP, ...extra } as SiteObject);

/**
 * A fresh store with one garden "Home": bed "Tomatoes" (4 × 8 cells, 2 crops)
 * and bed "Roots" (4 × 6), both placed by initSite; `objects` are added to its map.
 */
export function seedGarden({ objects = [] as SiteObject[], imperial = false, map = true } = {}) {
  useStore.setState({
    gardens: [], seasonArchives: [], syncEpoch: 0, customPlants: [], tasks: [], harvests: [], locale: "en",
    gridCellSizeCm: 30, unitSystem: imperial ? "imperial" : "metric", weatherApiKey: "", locationLat: null, locationLon: null,
  } as never);
  const s = useStore.getState();
  const gid = s.addGarden("Home");
  const b1 = s.addBed(gid, { name: "Tomatoes", x: 0, y: 0, width: 4, height: 8, environmentType: "raised_bed" })!;
  const b2 = s.addBed(gid, { name: "Roots", x: 0, y: 1, width: 4, height: 6, environmentType: "outdoor_bed" })!;
  s.updateBed(gid, b1, { cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }, { cellX: 1, cellY: 0, plantId: "basil" }] });
  useStore.setState({ activeGardenId: gid });
  if (map) {
    s.initSite(gid);
    if (objects.length) {
      useStore.setState({
        gardens: useStore.getState().gardens.map((g) => (g.id === gid ? { ...g, site: { ...g.site!, objects: [...g.site!.objects, ...objects] } as SiteLayer } : g)),
      });
    }
  }
  return { gid, b1, b2 };
}

export const site = () => useStore.getState().gardens[0].site!;
export const object = (id: string) => site().objects.find((o) => o.id === id)!;

function Where() {
  const l = useLocation();
  return <output data-testid="location">{l.pathname + l.search}</output>;
}

/** Renders `ui` at `path` (with "/" before it in the history) and a /planner stub. */
export function renderAt(ui: ReactNode, path = "/map", probe?: SiteRenderProbe) {
  return render(
    <I18nextProvider i18n={i18n}>
      <SiteRenderProbeContext.Provider value={probe ?? null}>
        <MemoryRouter initialEntries={["/", path]} initialIndex={1}>
          <Where />
          <Routes>
            <Route path="/" element={<p>home</p>} />
            <Route path="/map" element={ui} />
            <Route path="/planner" element={<p>planner</p>} />
          </Routes>
        </MemoryRouter>
      </SiteRenderProbeContext.Provider>
    </I18nextProvider>,
  );
}

/** Counts renders per component kind. */
export function renderCounter() {
  const counts = { shape: 0, bedContents: 0 };
  /** The ids whose handles rendered (SiteHandles), in order. */
  const handles: string[] = [];
  /** The ids of the canvas object nodes that rendered, in order. */
  const nodes: string[] = [];
  const probe: SiteRenderProbe = (c, id) => {
    if (c === "node") nodes.push(id);
    else if (c === "handles") handles.push(id);
    else counts[c]++;
  };
  const reset = () => { counts.shape = 0; counts.bedContents = 0; nodes.length = 0; handles.length = 0; };
  return { counts, nodes, handles, probe, reset };
}

export function pointer(type: string, target: Element, init: { id?: number; x: number; y: number; pointerType?: string; button?: number }) {
  const e = new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: init.id ?? 1, pointerType: init.pointerType ?? "mouse",
    clientX: init.x, clientY: init.y, button: init.button ?? 0, buttons: 1,
  });
  target.dispatchEvent(e);
  return e;
}

export const canvasSvg = () => document.querySelector<SVGSVGElement>("[data-site-canvas] svg")!;
export const rootGroup = () => canvasSvg().querySelector<SVGGElement>(":scope > g")!;
export const objectNode = (id: string) => document.querySelector<SVGGElement>(`[data-site-object="${id}"]`)!;
