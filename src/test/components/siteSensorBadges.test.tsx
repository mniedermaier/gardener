import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, waitFor, within, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import { useStore } from "@/store";
import { fetchSensors, resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import { toISODate } from "@/lib/format";
import type { SensorBadge } from "@/lib/sensorBadges";
import type { Garden } from "@/types/garden";
import type { SiteLayer } from "@/types/site";
import type { SensorDto, SensorListDto } from "@/types/sensor";
import { en, i18n, pointer, renderAt, rootGroup, seedGarden, stubBrowser } from "./siteTestUtils";

/**
 * Sensor badges on the property map (docs/design/iot.md §9.3, PR 6): one per
 * bed with sensors, the dry warning's tone and words, whole-garden sensors in
 * the corner legend, a tap or Enter opens the history without selecting the
 * bed, "Not today" leaves the badge plain, the Sensors toggle hides them in
 * the URL; on Heute the bed's pin row carries the badge, part of the bed link.
 */

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: () => {}, confirm: () => Promise.resolve(true) }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

// Counts how often the map places its badges (a transparent wrapper).
const placements = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/sensorBadges", async (orig) => {
  const mod = await orig<typeof import("@/lib/sensorBadges")>();
  return { ...mod, placeBadges: (...a: Parameters<typeof mod.placeBadges>) => { placements.count++; return mod.placeBadges(...a); } };
});

const { SiteMapPage } = await import("@/components/site/SiteMapPage");
const { SiteOverview } = await import("@/components/dashboard/SiteOverview");

const URL_A = "http://backend-a";
const H = 3_600_000;
const NOW = Date.now();
const HOUR = Math.floor(NOW / H) * H;
const iso = (ms: number) => new Date(ms).toISOString();
const n = (s: string | null | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");
const where = () => screen.getByTestId("location").textContent!;

let list: SensorListDto;

const sensor = (id: string, o: Partial<SensorDto>): SensorDto => ({
  id, source: "ha", status: "accepted", kind: "soil_moisture", valueMode: "gauge", name: `Probe ${id}`, origin: `sensor.${id}`, unit: "%",
  reportsUnchanged: false, silent: false, latest: { value: 50, at: iso(NOW - 4 * 60_000) }, staleAfter: iso(NOW + 20 * H),
  ...o,
} as SensorDto);

function stubBackend() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/runs") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
    if (u.pathname === "/api/sensors/readings") {
      const ids = u.searchParams.get("ids")!.split(",");
      // The dry probe has been at 33 % for the whole day (dry below 40 % for tomatoes: a warning).
      const series = ids.map((id) => ({
        id, resolution: "hour", valueMode: "gauge",
        points: Array.from({ length: 24 }, (_, i) => [iso(HOUR - (23 - i) * H), id === "dry" ? 34 : 50, id === "dry" ? 33 : 49, id === "dry" ? 35 : 51, 1]),
      }));
      return new Response(JSON.stringify({ series }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

function seed() {
  const { gid, b1, b2 } = seedGarden();
  const at = iso(NOW - 30 * 86_400_000);
  list = {
    sources: [{ kind: "ha", state: "connected", since: iso(NOW) }],
    sensors: [
      sensor("dry", { latest: { value: 33, at: iso(NOW - 4 * 60_000) }, assignment: { gardenId: gid, bedId: b1, assignedAt: at } }),
      sensor("ok", { assignment: { gardenId: gid, bedId: b2, assignedAt: at } }),
      sensor("air", { kind: "temperature", medium: "air", unit: "°C", latest: { value: 12, at: iso(NOW - 60_000) }, assignment: { gardenId: gid, assignedAt: at } }),
    ],
    limits: { maxSensors: 100, accepted: 3 },
  };
  useStore.setState({
    backendUrl: URL_A, alertsDismissed: {},
    alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
  });
  return { gid, b1, b2 };
}

const badge = (bedId: string) => document.querySelector<SVGGElement>(`[data-site-badge="${bedId}"]`);

beforeEach(() => {
  stubBrowser();
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  stubBackend();
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sensor badges on the map page", () => {
  it("one badge per bed: the dry one in its warning, the whole-garden air in the legend", async () => {
    const { b1, b2 } = seed();
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b1)?.querySelector("[data-pill]")?.getAttribute("class")).toContain("stroke-warning"));
    expect(n(badge(b1)!.getAttribute("aria-label"))).toBe("Soil moisture 33%, 4 min ago, Tomatoes. Tomatoes: soil is dry. History");
    expect(badge(b1)).toHaveAttribute("role", "button");
    expect(n(badge(b2)!.textContent)).toBe("50%");
    expect(badge(b2)!.querySelector("[data-pill]")!.getAttribute("class")).not.toContain("stroke-warning");
    const legend = document.querySelector<HTMLElement>("[data-site-badge-legend]")!;
    expect(within(legend).getByText("Whole garden")).toBeInTheDocument();
    expect(n(within(legend).getByRole("button").textContent)).toBe("12°C");
  });

  it("a tap opens the history without selecting the bed; Enter does too", async () => {
    const { b2 } = seed();
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b2)).not.toBeNull());
    fireEvent.click(badge(b2)!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Soil moisture · Roots" })).toBeInTheDocument();
    expect(where()).toBe("/map");
    act(() => { (dialog as HTMLDialogElement).close(); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.keyDown(badge(b2)!, { key: "Enter" });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("the history of a bed's moisture opened from the map shows the bed's dry threshold", async () => {
    const { b1 } = seed();
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b1)).not.toBeNull());
    fireEvent.click(badge(b1)!);
    const dialog = await screen.findByRole("dialog");
    const chart = await within(dialog).findByRole("slider");
    expect(n(chart.getAttribute("aria-label"))).toMatch(/Dry below 40%\.$/);
    expect(dialog.querySelector("[data-threshold]")).not.toBeNull();
  });

  it("an alert dismissed with Not today leaves the badge plain", async () => {
    const { b1 } = seed();
    useStore.getState().dismissAlerts([`sensor-dry-${b1}`], toISODate(new Date()));
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b1)).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(badge(b1)!.querySelector("[data-pill]")!.getAttribute("class")).not.toContain("stroke-warning");
    expect(badge(b1)!.getAttribute("aria-label")).not.toContain("soil is dry");
  });

  it("the Sensors toggle hides the badges in the URL (?sensors=0) and shows them again", async () => {
    const { b1 } = seed();
    renderAt(<SiteMapPage />);
    const toggle = await screen.findByRole("button", { name: en.sensors.map.toggle });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(badge(b1)).not.toBeNull());
    fireEvent.click(toggle);
    expect(where()).toBe("/map?sensors=0");
    expect(badge(b1)).toBeNull();
    expect(document.querySelector("[data-site-badge-legend]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.sensors.map.toggle }));
    expect(where()).toBe("/map");
    expect(badge(b1)).not.toBeNull();
  });

  it("unchanged polls do not place the badges again; a changed value does", async () => {
    const { b1, b2 } = seed();
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b1)?.querySelector("[data-pill]")?.getAttribute("class")).toContain("stroke-warning"));
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    const before = placements.count;
    for (let i = 0; i < 3; i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); await fetchSensors(URL_A); await new Promise((r) => setTimeout(r, 30)); });
    }
    expect(placements.count).toBe(before);
    list = { ...list, sensors: list.sensors.map((x) => (x.id === "ok" ? { ...x, latest: { value: 61, at: iso(Date.now()) } } : x)) };
    await act(async () => { await fetchSensors(URL_A); await new Promise((r) => setTimeout(r, 30)); });
    await waitFor(() => expect(n(badge(b2)?.textContent)).toContain("61%"));
    expect(placements.count).toBeGreaterThan(before);
  });

  it("a mouse drag that starts on a badge pans the map (a badge cannot be dragged)", async () => {
    const { b1 } = seed();
    renderAt(<SiteMapPage />);
    await waitFor(() => expect(badge(b1)).not.toBeNull());
    const before = rootGroup().getAttribute("transform");
    const target = badge(b1)!;
    act(() => { pointer("pointerdown", target, { id: 7, x: 400, y: 300 }); });
    for (let i = 1; i <= 10; i++) {
      act(() => { pointer("pointermove", target, { id: 7, x: 400 - i * 20, y: 300 }); });
      await act(async () => { await new Promise((r) => setTimeout(r, 16)); });
    }
    act(() => { pointer("pointerup", target, { id: 7, x: 200, y: 300 }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // Panned: the committed matrix moved by the drag.
    expect(rootGroup().getAttribute("transform")).not.toBe(before);
    // And no history opened: a drag is not a tap.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("without a backend: no badges, no toggle", async () => {
    seed();
    useStore.setState({ backendUrl: null });
    renderAt(<SiteMapPage />);
    await new Promise((r) => setTimeout(r, 30));
    expect(document.querySelector("[data-site-badge]")).toBeNull();
    expect(screen.queryByRole("button", { name: en.sensors.map.toggle })).toBeNull();
  });
});

describe("the badge on Heute's site plan", () => {
  it("sits in the bed's pin row, part of the bed link, whose name says it", () => {
    const { gid, b1 } = seedGarden();
    const garden = useStore.getState().gardens.find((g) => g.id === gid)! as Garden & { site: SiteLayer };
    const b: SensorBadge = { key: b1, gardenId: gid, bedId: b1, sensorIds: ["dry"], kind: "soil_moisture", value: 10, at: iso(NOW - 4 * 60_000), stale: false, silent: false, more: 1, rank: 1, alert: { id: `sensor-dry-${b1}`, type: "soil_dry", severity: "warning", titleKey: "alerts.sensorDryTitle", titleParams: { bed: "Tomatoes" }, descriptionKey: "x" } as never };
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <SiteOverview garden={garden} gridCellSizeCm={30} status={new Map()} plantMap={new Map()} width={400} maxHeight={300} showImage={false} sensorBadges={[b]} sensorsAt={NOW} />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const link = document.querySelector<HTMLAnchorElement>(`[data-site-overview-bed="${b1}"]`)!;
    const pill = link.querySelector("[data-sensor-pill]")!;
    expect(n(pill.textContent)).toBe("10%+1");
    expect(n(link.getAttribute("aria-label"))).toMatch(/^Tomatoes.*Soil moisture 10%, 4 min ago\. Tomatoes: soil is dry\. 1 more sensor\.$/);
    expect(link.getAttribute("aria-label")).not.toContain("History");
  });

  it("the pin row is 180 px wide only for a bed with a badge (120 px otherwise: names nearby keep their room)", () => {
    const { gid, b1, b2 } = seedGarden();
    const garden = useStore.getState().gardens.find((g) => g.id === gid)! as Garden & { site: SiteLayer };
    const b: SensorBadge = { key: b1, gardenId: gid, bedId: b1, sensorIds: ["ok"], kind: "soil_moisture", value: 50, at: iso(NOW - 60_000), stale: false, silent: false, more: 0, rank: 2 };
    const status = new Map([[b2, { harvest: [], tasks: 2, frost: [] }]]);
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <SiteOverview garden={garden} gridCellSizeCm={30} status={status} plantMap={new Map()} width={400} maxHeight={300} showImage={false} sensorBadges={[b]} sensorsAt={NOW} />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const width = (bedId: string) => Number(document.querySelector(`[data-site-overview-bed="${bedId}"] [data-site-overview-pins]`)!.getAttribute("width"));
    expect(width(b1)).toBe(180);
    expect(width(b2)).toBe(120);
  });
});
