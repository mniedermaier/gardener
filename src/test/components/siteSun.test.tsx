import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import { useStore } from "@/store";
import type { SiteImage, SiteObject } from "@/types/site";
import { canvasSvg, en, renderAt, seedGarden, site, STAMP, stubBrowser } from "./siteTestUtils";

/** The sun layer and "Set north" on the map page (docs/design/property-map.md §9.1, §18 PR 5). */

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: () => {}, confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { SiteMapPage } = await import("@/components/site/SiteMapPage");

const BERLIN = { locationLat: 52.52, locationLon: 13.405 };
const shed = (extra: Partial<SiteObject> = {}) =>
  ({ id: "so-shed", kind: "building", x: 600, y: 0, rotationDeg: 0, z: 250, widthCm: 300, heightCm: 200, updatedAt: STAMP, ...extra }) as SiteObject;

const where = () => screen.getByTestId("location").textContent!;
const sunBar = () => document.querySelector<HTMLElement>("[data-site-sun-bar]");
const slider = () => screen.getByRole("slider", { name: en.site.sun.time });
const live = () => document.querySelector("[data-site-sun-live]")!.textContent;
const keyOn = (el: Element, code: string, key = code, extra: Partial<KeyboardEventInit> = {}) =>
  act(() => { fireEvent.keyDown(el, { code, key, ...extra }); });

beforeEach(() => {
  stubBrowser();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the Sun toggle", () => {
  it("switches the layer on and off in the URL (?sun=1), pressed state included", () => {
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />);
    const button = screen.getByRole("button", { name: en.site.sun.button });
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(sunBar()).toBeNull();
    fireEvent.click(button);
    expect(where()).toBe("/map?sun=1");
    expect(screen.getByRole("button", { name: en.site.sun.button })).toHaveAttribute("aria-pressed", "true");
    expect(sunBar()).not.toBeNull();
    expect(document.querySelector("[data-site-sun-dial]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.site.sun.button }));
    expect(where()).toBe("/map");
    expect(document.querySelector("[data-site-sun-dial]")).toBeNull();
  });

  it("without a location: a hint with the way to Settings › Location, no sun path, no shadows", () => {
    seedGarden({ objects: [shed({ heightAboveGroundCm: 300 })] });
    renderAt(<SiteMapPage />, "/map?sun=1");
    const bar = sunBar()!;
    expect(bar).toHaveTextContent(en.site.sun.noLocation);
    expect(within(bar).getByRole("link", { name: en.site.sun.setLocation })).toHaveAttribute("href", "/settings?section=location");
    expect(screen.queryByRole("slider")).toBeNull();
    expect(document.querySelector("[data-site-sun-path]")).toBeNull();
    expect(document.querySelector("[data-site-shadow]")).toBeNull();
  });
});

describe("date and time", () => {
  it("the time slider is labelled and announces the time and where the sun stands", () => {
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    const s = slider() as HTMLInputElement;
    // Midsummer in Berlin: ~16.8 h of daylight in quarter hours; the noon sample is due south, ~61° high.
    expect(Number(s.max)).toBeGreaterThan(60);
    expect(s.getAttribute("aria-valuetext")).toMatch(/^\d{1,2}:\d{2}, sun in the south, (60|61)° high$/);
    fireEvent.change(s, { target: { value: "2" } });
    expect(slider().getAttribute("aria-valuetext")).toMatch(/sun in the north-east, \d+° high$/);
    // Just after sunrise the sun is too low for a shadow; later in the morning a 1 m post casts one.
    expect(document.querySelector("[data-site-sun-readout]")).toHaveTextContent(en.site.sun.tooLow);
    fireEvent.change(slider(), { target: { value: "20" } });
    expect(document.querySelector("[data-site-sun-readout]")).toHaveTextContent(/shadow of 1 m ≈ \d/);
    // The noon tick and the sun path on the dial.
    expect(document.querySelector("[data-site-sun-noon]")).toHaveTextContent(/^Noon /);
    expect(document.querySelector("[data-site-sun-path]")).not.toBeNull();
    expect(document.querySelector("[data-site-sun-marker]")).not.toBeNull();
    expect(document.querySelector("[data-site-shadow-arrow]")).not.toBeNull();
  });

  it("midsummer and midwinter swap south of the equator", () => {
    seedGarden();
    useStore.setState({ locationLat: -33.87, locationLon: 151.21 });
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    expect(live()).toMatch(/^21\sDecember: sunrise/);
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midwinter }));
    expect(live()).toMatch(/^21\sJune: sunrise/);
  });

  it("a polar day says so instead of offering a slider", () => {
    seedGarden();
    useStore.setState({ locationLat: 78.22, locationLon: 15.63 });
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    expect(document.querySelector("[data-site-sun-polar]")).toHaveTextContent(en.site.sun.polarDay);
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midwinter }));
    expect(document.querySelector("[data-site-sun-polar]")).toHaveTextContent(en.site.sun.polarNight);
  });
});

describe("shadows", () => {
  it("only objects with a height the user entered cast one; the others are counted with the way to the list", () => {
    seedGarden({ objects: [shed({ heightAboveGroundCm: 300 }), shed({ id: "so-shed2", x: 1200 })] });
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    const shadows = canvasSvg().querySelectorAll("[data-site-shadow]");
    expect([...shadows].map((p) => p.getAttribute("data-site-shadow"))).toEqual(["so-shed"]);
    const hint = document.querySelector<HTMLElement>("[data-site-sun-hint]")!;
    expect(hint).toHaveTextContent("1 object without a height casts no shadow.");
    fireEvent.click(within(hint).getByRole("button", { name: en.site.sun.showList }));
    expect(where()).toBe("/map?sun=1&view=list");
  });

  it("overlapping shadows do not darken: opaque fills inside one translucent group", () => {
    seedGarden({ objects: [shed({ heightAboveGroundCm: 300 }), shed({ id: "so-shed2", x: 700, heightAboveGroundCm: 300 })] });
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    const group = canvasSvg().querySelector("[data-site-shadows]")!;
    const cls = group.getAttribute("class")!.split(/\s+/);
    expect(cls).toEqual(expect.arrayContaining(["opacity-15", "dark:opacity-35", "fill-gray-900", "dark:fill-black"]));
    // No translucent fill anywhere inside: the group's opacity is applied once to the union.
    expect(cls.some((c) => /^(dark:)?fill-.*\//.test(c))).toBe(false);
    const polygons = [...group.querySelectorAll("polygon")];
    expect(polygons).toHaveLength(2);
    for (const p of polygons) {
      expect(p.getAttribute("class")).toBeNull();
      expect(p.getAttribute("fill-opacity")).toBeNull();
      expect(p.getAttribute("opacity")).toBeNull();
    }
  });

  it("are hidden while the aerial image is not to scale", () => {
    seedGarden({ objects: [shed({ heightAboveGroundCm: 300 })] });
    const img: SiteImage = {
      ref: "photo:site-aaaaaaaa11", sourceHash: "s".repeat(21), processing: 1, mime: "image/jpeg", bytes: 1, widthPx: 100, heightPx: 100,
      cmPerPx: null, x: 0, y: 0, rotationDeg: 0, opacity: 0.85,
    };
    useStore.setState({ ...BERLIN, gardens: useStore.getState().gardens.map((g) => ({ ...g, site: { ...g.site!, image: img } })) });
    renderAt(<SiteMapPage />, "/map?sun=1");
    expect(canvasSvg().querySelector("[data-site-shadow]")).toBeNull();
    expect(document.querySelector("[data-site-sun-hint]")).toHaveTextContent(en.site.sun.uncalibrated);
  });
});

describe("Set north", () => {
  it("the angle typed and Done: one write, one undo entry, focus back on Set north", async () => {
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("button", { name: en.site.north.button }));
    expect(where()).toBe("/map?sun=1&mode=north");
    const bar = screen.getByRole("toolbar", { name: en.site.north.toolbar });
    expect(document.querySelector("[data-site-north-needle]")).not.toBeNull();
    const field = within(bar).getByLabelText(en.site.north.angle);
    fireEvent.change(field, { target: { value: "30" } });
    fireEvent.keyDown(field, { key: "Enter" });
    // A preview: the compass follows, the store does not yet.
    expect(screen.getByRole("img", { name: "North at 30°" })).toBeInTheDocument();
    expect(site().northDeg).toBe(0);
    fireEvent.click(within(bar).getByRole("button", { name: en.site.draw.done }));
    expect(site().northDeg).toBe(30);
    expect(where()).toBe("/map?sun=1");
    expect(live()).toBe("North at 30°");
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: en.site.north.button }));
    // One undo entry.
    keyOn(document.body, "KeyZ", "z", { ctrlKey: true });
    expect(site().northDeg).toBe(0);
    expect(screen.getByRole("button", { name: en.planner.undo })).toBeDisabled();
  });

  it("Escape and Cancel leave it without a write", () => {
    seedGarden();
    renderAt(<SiteMapPage />, "/map?sun=1");
    const store = vi.spyOn(useStore.getState(), "updateSiteSettings");
    fireEvent.click(screen.getByRole("button", { name: en.site.north.button }));
    const field = screen.getByLabelText(en.site.north.angle);
    fireEvent.change(field, { target: { value: "45" } });
    fireEvent.blur(field);
    keyOn(document.body, "Escape");
    expect(where()).toBe("/map?sun=1");
    fireEvent.click(screen.getByRole("button", { name: en.site.north.button }));
    // A new visit starts from the stored angle, not from the abandoned 45°.
    expect(screen.getByLabelText(en.site.north.angle)).toHaveValue("0");
    fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
    expect(where()).toBe("/map?sun=1");
    expect(store).not.toHaveBeenCalled();
    expect(site().northDeg).toBe(0);
  });
});

/** Runs the rest of a test with the device in time zone `tz` (Node re-reads TZ on assignment); afterEach restores it. */
const savedTz = { value: process.env.TZ, set: false };
function deviceZone(tz: string) {
  if (!savedTz.set) savedTz.value = process.env.TZ;
  savedTz.set = true;
  process.env.TZ = tz;
}
afterEach(() => {
  if (!savedTz.set) return;
  if (savedTz.value === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz.value;
  savedTz.set = false;
});

describe("time zones", () => {
  it("a Berlin garden on a device in Los Angeles: the slider runs over Berlin's day, starts at its noon, and says whose clock it is", () => {
    deviceZone("America/Los_Angeles");
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midsummer }));
    const s = slider() as HTMLInputElement;
    // Berlin, 21 June: 04:43 to 21:33 CEST = 19:43 (20 June) to 12:33 in Los Angeles, about 67 quarter hours.
    expect(Number(s.max)).toBeGreaterThan(60);
    expect(s.getAttribute("aria-valuetext")).toMatch(/sun in the south, (60|61)° high$/);
    fireEvent.change(s, { target: { value: "0" } });
    expect(slider().getAttribute("aria-valuetext")).toMatch(/^19:4\d, sun in the north-east/);
    fireEvent.change(s, { target: { value: s.max } });
    expect(slider().getAttribute("aria-valuetext")).toMatch(/^12:3\d, sun in the north-west/);
    expect(document.querySelector("[data-site-sun-zone]")).toHaveTextContent(en.site.sun.deviceZone);
  });

  it("Today in Madrid just after midnight is the new civil day", () => {
    deviceZone("Europe/Madrid");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(2026, 5, 21, 22, 30)));
    seedGarden();
    useStore.setState({ locationLat: 40.42, locationLon: -3.7 });
    renderAt(<SiteMapPage />, "/map?sun=1");
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.midwinter }));
    fireEvent.click(screen.getByRole("radio", { name: en.site.sun.today }));
    expect(live()).toMatch(/^22\sJune: sunrise/);
  });

  it("no zone hint when the device's zone matches the garden's longitude", () => {
    deviceZone("Europe/Berlin");
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    expect(slider()).toBeInTheDocument();
    expect(document.querySelector("[data-site-sun-zone]")).toBeNull();
  });
});

describe("touch targets on phones", () => {
  it("the date presets are 44 px high below sm (regular SegmentedControl)", () => {
    stubBrowser({ wide: false });
    seedGarden();
    useStore.setState(BERLIN);
    renderAt(<SiteMapPage />, "/map?sun=1");
    for (const name of [en.site.sun.today, en.site.sun.midsummer, en.site.sun.midwinter, en.site.sun.other]) {
      expect(screen.getByRole("radio", { name })).toHaveClass("min-h-11");
    }
  });
});

describe("leaving Set north", () => {
  it("Back (Android, browser) also returns the focus to Set north, without a write", async () => {
    seedGarden();
    let navigate: NavigateFunction = () => {};
    function Grab() {
      navigate = useNavigate();
      return null;
    }
    renderAt(<><SiteMapPage /><Grab /></>, "/map?sun=1");
    fireEvent.click(screen.getByRole("button", { name: en.site.north.button }));
    act(() => screen.getByLabelText(en.site.north.angle).focus());
    await act(async () => { await navigate(-1); });
    expect(where()).toBe("/map?sun=1");
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: en.site.north.button }));
    expect(site().northDeg).toBe(0);
  });
});
