/**
 * Settings → Sensors (docs/design/iot.md §9.2, PR 1): hidden without a
 * backend URL or a sensor source, the lists by status, accept with the
 * questions the server cannot answer, ignore, rename, purge, 44 px targets.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { SensorSettings } from "@/components/settings/SensorSettings";
import { ToastProvider } from "@/components/ui/Toast";
import { resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";
import { clearSyncToken } from "@/lib/syncToken";
import type { SensorDto, SensorListDto } from "@/types/sensor";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const URL_A = "http://backend-a";
const NOW = "2027-03-01T08:00:00.000Z";

const sensor = (o: Partial<SensorDto>): SensorDto => ({
  id: "ha-0000000000000001", source: "ha", status: "pending", kind: "soil_moisture", valueMode: "gauge", name: "Beet 1 Moisture",
  origin: "sensor.beet_1_moisture", unit: "%", reportsUnchanged: false, silent: false, latest: { value: 41, at: NOW }, ...o,
});

const SENSORS: SensorDto[] = [
  sensor({}),
  sensor({ id: "ha-0000000000000002", name: "Rain today", origin: "sensor.rain_today", kind: "rain", valueMode: "counter", unit: "mm", problem: "value_mode", latest: { value: 1.2, at: NOW } }),
  sensor({ id: "ha-0000000000000003", name: "Greenhouse", origin: "sensor.greenhouse_temperature", kind: "temperature", unit: "°C", status: "accepted", silent: true, latest: { value: 3.5, at: NOW } }),
  sensor({ id: "ha-0000000000000004", name: "Old probe", origin: "sensor.old_probe_moisture", status: "ignored" }),
];

let list: SensorListDto;
let calls: Array<{ method: string; path: string; body?: unknown }>;

function stubBackend(answer?: (path: string, init: RequestInit) => Response | undefined) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const u = new URL(String(input));
    calls.push({ method: init.method ?? "GET", path: u.pathname + u.search, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const custom = answer?.(u.pathname, init);
    if (custom) return custom;
    if (u.pathname === "/api/sensors") return new Response(JSON.stringify(list), { status: 200 });
    if (u.pathname === "/api/sensors/purge") return new Response(JSON.stringify({ deletedReadings: 3 }), { status: 200 });
    if (u.pathname.endsWith("/assignment")) {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ ...JSON.parse(String(init.body)), assignedAt: NOW }), { status: 200 });
    }
    if (init.method === "PATCH") {
      const id = u.pathname.split("/").pop();
      const body = JSON.parse(String(init.body));
      const current = list.sensors.find((s) => s.id === id)!;
      return new Response(JSON.stringify({ ...current, ...body, problem: undefined }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }));
}

function renderSettings(url: string | null = URL_A) {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <SensorSettings backendUrl={url} />
      </ToastProvider>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  useStore.setState({ locale: "en", unitSystem: "metric" });
  list = { sources: [{ kind: "ha", state: "connected", since: NOW }], sensors: SENSORS, limits: { maxSensors: 100, accepted: 1 } };
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
});

/** Renders the section against the stub and waits for it. */
const section = () => {
  renderSettings();
  return screen.findByRole("region", { name: "Sensors" });
};

describe("SensorSettings", () => {
  it("without a backend URL: renders nothing and sends no request", async () => {
    stubBackend();
    renderSettings(null);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Sensors" })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("a backend without a sensor source (empty answer) or an older backend (404): nothing rendered", async () => {
    list = { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } };
    stubBackend();
    renderSettings();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole("region", { name: "Sensors" })).toBeNull();
    resetSensors();
    stubBackend(() => new Response("{}", { status: 404 }));
    renderSettings("http://backend-old");
    await waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Sensors" })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("shows the source status, the new and used sensors, and the ignored ones collapsed; polls with discovery while open", async () => {
    stubBackend();
    const region = await section();
    expect(within(region).getByText("Home Assistant connected")).toBeInTheDocument();
    expect(within(region).getByText("1 of 100 in use")).toBeInTheDocument();
    const lists = within(region).getAllByRole("region");
    expect(lists.map((l) => l.getAttribute("aria-label"))).toEqual(["Newly found", "In use"]);
    expect(within(lists[0]).getByText("Beet 1 Moisture")).toBeInTheDocument();
    expect(within(lists[0]).getByText("Choose how it counts")).toBeInTheDocument();
    expect(within(lists[1]).getByText("Greenhouse")).toBeInTheDocument();
    expect(within(lists[1]).getByText("No data")).toBeInTheDocument();
    expect(lists[1]).toHaveTextContent(/4\s?°C\s+now/);
    expect(screen.queryByText("Old probe")).toBeNull();
    const toggle = within(region).getByRole("button", { name: /Ignored/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Old probe")).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.path.includes("discover=1"))).toBe(true));
    // The origin is truncated with its full text in the title.
    expect(within(lists[0]).getByTitle("sensor.beet_1_moisture")).toBeInTheDocument();
  });

  it("Use without open questions accepts at once; Ignore ignores; buttons are 44 px touch targets with names", async () => {
    stubBackend();
    await section();
    const use = screen.getByRole("button", { name: "Use “Beet 1 Moisture”" });
    expect(use.className).toContain("min-h-11");
    fireEvent.click(use);
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ path: "/api/sensors/ha-0000000000000001", body: { status: "accepted" } }));
    await waitFor(() => expect(within(screen.getAllByRole("region", { name: "In use" })[0]).getByText("Beet 1 Moisture")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Ignore “Rain today”" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").at(-1)).toMatchObject({ body: { status: "ignored" } }));
  });

  it("Use on rain without a total asks how it counts; the answer is sent with the accept", async () => {
    stubBackend();
    await section();
    fireEvent.click(screen.getByRole("button", { name: "Use “Rain today”" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Use" });
    expect(submit).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText("As a total that resets (e.g. daily)"));
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { status: "accepted", valueMode: "counter" } }));
  });

  it("an unclassified sensor asks for the kind, and for the unit when the reported one does not fit", async () => {
    list = { ...list, sensors: [sensor({ id: "ha-0000000000000005", kind: null, suggestedKind: "soil_moisture", name: "Probe", origin: "sensor.probe", sourceUnit: "%" }), sensor({ id: "ha-0000000000000006", kind: "temperature", name: "Odd", origin: "sensor.odd", problem: "unit", sourceUnit: "°R", latest: undefined })] };
    stubBackend();
    await section();
    fireEvent.click(screen.getByRole("button", { name: "Use “Odd”" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/reports “°R”/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("The sensor's unit"), { target: { value: "°F" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Soil" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { status: "accepted", unit: "°F", medium: "soil" } }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Use “Probe”" }));
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("What does the sensor measure?") as HTMLSelectElement).value).toBe("soil_moisture");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").at(-1)).toMatchObject({ body: { status: "accepted", kind: "soil_moisture" } }));
  });

  it("a refused accept (limit) shows the reason in the dialog", async () => {
    stubBackend((_path, init) => (init.method === "PATCH" ? new Response(JSON.stringify({ error: "full", code: "limit" }), { status: 409 }) : undefined));
    await section();
    fireEvent.click(screen.getByRole("button", { name: "Use “Rain today”" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByLabelText("As the amount per message"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("100 sensors are already in use");
  });

  it("Delete all sensor data asks first, then purges on the server", async () => {
    stubBackend();
    await section();
    fireEvent.click(screen.getByRole("button", { name: "Delete all sensor data on the server" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(calls.some((c) => c.path === "/api/sensors/purge")).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.find((c) => c.path === "/api/sensors/purge")).toMatchObject({ method: "POST", body: { all: true } }));
  });

  it("rows of one device form a list named by the device; on phones the actions of a new sensor go below its text", async () => {
    list = {
      ...list,
      sensors: [
        sensor({ id: "ha-0000000000000011", name: "Hochbeet 1 Bodenfeuchte mit langem Namen", origin: "sensor.hb1_moisture", device: { name: "Hochbeet 1", key: "hb1" }, problem: "value_mode" }),
        sensor({ id: "ha-0000000000000012", name: "Hochbeet 1 Temperatur", origin: "sensor.hb1_temperature", kind: "temperature", unit: "°C", device: { name: "Hochbeet 1", key: "hb1" } }),
        sensor({ id: "ha-0000000000000013", name: "Alone", origin: "sensor.alone", device: { name: "Solo", key: "solo" } }),
      ],
    };
    stubBackend();
    const region = await section();
    const device = within(region).getByRole("list", { name: "Hochbeet 1" });
    expect(within(device).getAllByRole("listitem").map((li) => within(li).getByText(/Hochbeet 1 /).textContent)).toEqual([
      "Hochbeet 1 Bodenfeuchte mit langem Namen",
      "Hochbeet 1 Temperatur",
    ]);
    expect(within(region).queryByRole("list", { name: "Solo" })).toBeNull();
    const row = screen.getByRole("button", { name: "Use “Hochbeet 1 Temperatur”" }).closest("li")!;
    expect(row.className).toContain("max-sm:flex-wrap");
    // The title wraps to two lines instead of being cut after a few characters; the badge keeps its text.
    expect(within(row).getByText("Hochbeet 1 Temperatur").className).toContain("line-clamp-2");
    expect(within(device).getByText("Choose how it counts")).toBeInTheDocument();
  });

  it("a source with a rejected token and a fixed detail key says so", async () => {
    list = { ...list, sources: [{ kind: "ha", state: "backoff", since: NOW, detail: "dns" }] };
    stubBackend();
    const region = await section();
    expect(within(region).getByText("Home Assistant unreachable")).toBeInTheDocument();
    expect(within(region).getByText(/\*\.local names do not resolve/)).toBeInTheDocument();
  });

  describe("places (PR 2)", () => {
    const GARDENS = [{
      id: "g1", name: "Home", season: "2027", createdAt: NOW, updatedAt: NOW,
      beds: [{ id: "b1", name: "Raised bed", x: 0, y: 0, width: 2, height: 2, cells: [], plantings: [], environmentType: "raised_bed" }],
      site: { objects: [{ id: "so-gh", kind: "greenhouse", name: "Glasshouse" }, { id: "so-tree", kind: "tree" }, { id: "so-tap", kind: "water", waterKind: "tap" }] },
    }];
    beforeEach(() => {
      useStore.setState({ gardens: GARDENS as never, activeGardenId: "g1" });
    });

    it("the accept dialog asks where (optional): beds, greenhouses and water sources, or the whole garden; accept, then assign", async () => {
      stubBackend();
      await section();
      fireEvent.click(screen.getByRole("button", { name: "Use “Rain today”" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByLabelText("As a total that resets (e.g. daily)"));
      const place = within(dialog).getByLabelText(/^Place/) as HTMLSelectElement;
      expect([...place.options].map((o) => o.textContent)).toEqual(["No place", "Whole garden", "Raised bed", "Glasshouse · Greenhouse", "Water source · Tap"]);
      expect(place.value).toBe("");
      fireEvent.change(place, { target: { value: "site:so-gh" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
      await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toEqual({ method: "PUT", path: "/api/sensors/ha-0000000000000002/assignment", body: { gardenId: "g1", siteObjectId: "so-gh" } }));
      expect(calls.findIndex((c) => c.method === "PATCH")).toBeLessThan(calls.findIndex((c) => c.method === "PUT"));
    });

    it("with a mouse, first focus goes to the first open question, not to the optional place", async () => {
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)", media: q, addEventListener() {}, removeEventListener() {} }));
      const rects = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
      try {
        list = { ...list, sensors: [...SENSORS, sensor({ id: "ha-0000000000000005", name: "Mystery", origin: "sensor.mystery", kind: null, suggestedKind: "soil_moisture", sourceUnit: "%" })] };
        stubBackend();
        await section();
        fireEvent.click(screen.getByRole("button", { name: "Use “Rain today”" }));
        let dialog = await screen.findByRole("dialog");
        expect(document.activeElement).toBe(within(dialog).getByLabelText("As a total that resets (e.g. daily)"));
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        fireEvent.click(screen.getByRole("button", { name: "Use “Mystery”" }));
        dialog = await screen.findByRole("dialog");
        // The suggested kind is prefilled, but it is still the open question.
        expect(document.activeElement).toBe(within(dialog).getByLabelText("What does the sensor measure?"));
      } finally {
        rects.mockRestore();
      }
    });

    it("without a place chosen the accept sends no assignment", async () => {
      stubBackend();
      await section();
      fireEvent.click(screen.getByRole("button", { name: "Use “Rain today”" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByLabelText("As the amount per message"));
      fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    });

    it("a sensor in use without a place offers Assign; with one, the row names it and the menu changes or removes it", async () => {
      stubBackend();
      const region = await section();
      const inUse = within(region).getByRole("region", { name: "In use" });
      fireEvent.click(within(inUse).getByRole("button", { name: "Assign “Greenhouse”" }));
      const dialog = await screen.findByRole("dialog", { name: "Greenhouse" });
      const submit = within(dialog).getByRole("button", { name: "Assign" });
      expect(submit).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("Place"), { target: { value: "bed:b1" } });
      fireEvent.click(submit);
      await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ body: { gardenId: "g1", bedId: "b1" } }));
      expect(await within(inUse).findByText("Raised bed")).toBeInTheDocument();
      expect(within(inUse).queryByRole("button", { name: "Assign “Greenhouse”" })).toBeNull();

      fireEvent.click(within(inUse).getByRole("button", { name: "Actions for “Greenhouse”" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove place" }));
      const confirm = await screen.findByRole("alertdialog", { name: "Remove “Greenhouse” from “Raised bed”?" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove place" }));
      await waitFor(() => expect(calls.find((c) => c.method === "DELETE")).toMatchObject({ path: "/api/sensors/ha-0000000000000003/assignment" }));
      expect(await within(inUse).findByRole("button", { name: "Assign “Greenhouse”" })).toBeInTheDocument();
    });

    it("Remove place asks first (an undo could not bring back the trend); cancelled, nothing is sent", async () => {
      list = { ...list, sensors: [sensor({ id: "ha-0000000000000003", status: "accepted", name: "Probe", assignment: { gardenId: "g1", bedId: "b1", assignedAt: NOW } })] };
      stubBackend();
      const region = await section();
      fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove place" }));
      const confirm = await screen.findByRole("alertdialog", { name: "Remove “Probe” from “Raised bed”?" });
      expect(confirm).toHaveTextContent("The readings are kept.");
      fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(within(region).getByText("Raised bed")).toBeInTheDocument();
    });

    it("Change place: the current place cannot be sent again (it would restart the trend); a move keeps the dry threshold", async () => {
      list = { ...list, sensors: [sensor({ id: "ha-0000000000000003", status: "accepted", name: "Probe", assignment: { gardenId: "g1", bedId: "b1", dryBelowPct: 25, assignedAt: NOW } })] };
      stubBackend();
      const region = await section();
      fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Change place" }));
      const dialog = await screen.findByRole("dialog", { name: "Probe" });
      const place = within(dialog).getByLabelText("Place") as HTMLSelectElement;
      expect(place.value).toBe("bed:b1");
      // The same place keeps its readings: the hint says so, not "from now on".
      expect(place).toHaveAccessibleDescription("The current place: its readings so far stay.");
      // The same place: only the dry threshold could change (the button then saves).
      const save = within(dialog).getByRole("button", { name: "Save" });
      expect(save).toBeDisabled();
      fireEvent.submit(save.closest("form")!);
      await Promise.resolve();
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      fireEvent.change(place, { target: { value: "site:so-gh" } });
      expect(place).toHaveAccessibleDescription("The place shows the readings from now on.");
      const submit = within(dialog).getByRole("button", { name: "Assign" });
      expect(submit).toBeEnabled();
      fireEvent.click(submit);
      await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ body: { gardenId: "g1", siteObjectId: "so-gh", dryBelowPct: 25 } }));
    });

    describe("dry threshold (PR 3)", () => {
      const PLANTED = [{ ...GARDENS[0], beds: [{ ...GARDENS[0].beds[0], cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }] }] }];
      beforeEach(() => {
        useStore.setState({ gardens: PLANTED as never });
      });

      it("Dry threshold: the field shows the override and the crops' value; the same place saves the new number, empty clears it", async () => {
        list = { ...list, sensors: [sensor({ id: "ha-0000000000000003", status: "accepted", name: "Probe", assignment: { gardenId: "g1", bedId: "b1", dryBelowPct: 25, assignedAt: NOW } })] };
        stubBackend();
        const region = await section();
        fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Dry threshold" }));
        const dialog = await screen.findByRole("dialog", { name: "Probe" });
        const field = within(dialog).getByLabelText(/^Dry below \(%\)/) as HTMLInputElement;
        expect(field.value).toBe("25");
        expect(field.placeholder).toBe("e.g. 40");
        expect(field).toHaveAccessibleDescription("Empty: the crops’ value, 40%. Sensors read differently, so adjust it to yours.");
        const save = within(dialog).getByRole("button", { name: "Save" });
        expect(save).toBeDisabled();

        fireEvent.change(field, { target: { value: "150" } });
        expect(within(dialog).getByText("Enter a number from 1 to 99.")).toBeInTheDocument();
        expect(save).toBeDisabled();
        fireEvent.change(field, { target: { value: "35,5" } });
        expect(save).toBeEnabled();
        fireEvent.click(save);
        await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toEqual({ method: "PUT", path: "/api/sensors/ha-0000000000000003/assignment", body: { gardenId: "g1", bedId: "b1", dryBelowPct: 35.5 } }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Dry threshold" }));
        const again = await screen.findByRole("dialog", { name: "Probe" });
        fireEvent.change(within(again).getByLabelText(/^Dry below/), { target: { value: "" } });
        fireEvent.click(within(again).getByRole("button", { name: "Save" }));
        await waitFor(() => expect(calls.filter((c) => c.method === "PUT").at(-1)!.body).toEqual({ gardenId: "g1", bedId: "b1" }));
      });

      it("no field for a place that is not a bed, nor for other kinds; no menu entry either", async () => {
        list = { ...list, sensors: [
          sensor({ id: "ha-0000000000000003", status: "accepted", name: "Probe", assignment: { gardenId: "g1", siteObjectId: "so-gh", assignedAt: NOW } }),
          sensor({ id: "ha-0000000000000006", status: "accepted", name: "Air", kind: "temperature", unit: "°C", assignment: { gardenId: "g1", bedId: "b1", assignedAt: NOW } }),
        ] };
        stubBackend();
        const region = await section();
        fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
        expect(screen.queryByRole("menuitem", { name: "Dry threshold" })).toBeNull();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Change place" }));
        let dialog = await screen.findByRole("dialog", { name: "Probe" });
        expect(within(dialog).queryByLabelText(/^Dry below/)).toBeNull();
        fireEvent.change(within(dialog).getByLabelText("Place"), { target: { value: "bed:b1" } });
        expect(within(dialog).getByLabelText(/^Dry below/)).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        fireEvent.click(within(region).getByRole("button", { name: "Actions for “Air”" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Change place" }));
        dialog = await screen.findByRole("dialog", { name: "Air" });
        expect(within(dialog).queryByLabelText(/^Dry below/)).toBeNull();
      });

      it("the accept dialog offers the threshold once a bed is the place and sends it with the assignment", async () => {
        list = { ...list, sensors: [...SENSORS, sensor({ id: "ha-0000000000000005", name: "Mystery", origin: "sensor.mystery", kind: null, suggestedKind: "soil_moisture", sourceUnit: "%" })] };
        stubBackend();
        await section();
        fireEvent.click(screen.getByRole("button", { name: "Use “Mystery”" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).queryByLabelText(/^Dry below/)).toBeNull();
        fireEvent.change(within(dialog).getByLabelText(/^Place/), { target: { value: "bed:b1" } });
        fireEvent.change(within(dialog).getByLabelText(/^Dry below/), { target: { value: "33" } });
        fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
        await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ gardenId: "g1", bedId: "b1", dryBelowPct: 33 }));
      });

      it("a bed without crops: the hint says there is no dry warning without a value", async () => {
        useStore.setState({ gardens: GARDENS as never });
        list = { ...list, sensors: [sensor({ id: "ha-0000000000000003", status: "accepted", name: "Probe", assignment: { gardenId: "g1", bedId: "b1", assignedAt: NOW } })] };
        stubBackend();
        const region = await section();
        fireEvent.click(within(region).getByRole("button", { name: "Actions for “Probe”" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Dry threshold" }));
        const dialog = await screen.findByRole("dialog", { name: "Probe" });
        expect(within(dialog).getByLabelText(/^Dry below/)).toHaveAccessibleDescription("No crops in this bed: without a value there is no dry warning.");
      });
    });

    it("an assignment to a place this device does not have says so", async () => {
      list = { ...list, sensors: [sensor({ id: "ha-0000000000000003", status: "accepted", name: "Far", assignment: { gardenId: "g1", bedId: "elsewhere", assignedAt: NOW } })] };
      stubBackend();
      const region = await section();
      expect(within(region).getByText("Place not on this device")).toBeInTheDocument();
      expect(within(region).getByRole("button", { name: "Assign “Far”" })).toBeInTheDocument();
    });
  });

  describe("MQTT (PR 4)", () => {
    const MQ = (o: Partial<SensorDto>) => sensor({ id: "mq-0000000000000001", source: "mqtt", origin: "garden-node/sensor/soil/state", reportsUnchanged: true, ...o });

    it.each([
      [{ state: "connected" }, "MQTT connected", null],
      [{ state: "auth_failed" }, "MQTT: login rejected", /Check MQTT_USERNAME and MQTT_PASSWORD/],
      [{ state: "backoff", detail: "refused" }, "MQTT unreachable", /Is the broker running at MQTT_URL\?/],
      [{ state: "backoff", detail: "dns" }, "MQTT unreachable", /\*\.local names do not resolve/],
      [{ state: "backoff", detail: "tls" }, "MQTT unreachable", /broker's TLS certificate was rejected/],
      [{ state: "error" }, "MQTT: error", /MQTT client could not be started/],
    ] as const)("the MQTT source status %j renders like Home Assistant's, in its own words", async (status, chip, line) => {
      list = { ...list, sources: [{ kind: "ha", state: "connected", since: NOW }, { kind: "mqtt", since: NOW, ...status }] };
      stubBackend();
      const region = await section();
      expect(within(region).getByText("Home Assistant connected")).toBeInTheDocument();
      expect(within(region).getByText(chip)).toBeInTheDocument();
      if (line) expect(within(region).getByText(line)).toBeInTheDocument();
      // Home Assistant's wording is not used for the broker.
      expect(within(region).queryByText(/HA_URL|HA_TOKEN/)).toBeNull();
    });

    it("a retained value reads as the last reported value, without an age", async () => {
      list = { ...list, sensors: [MQ({ status: "accepted", name: "Replayed", latest: { value: 41, at: NOW, retained: true } })] };
      stubBackend();
      const region = await section();
      const row = within(region).getByText("Replayed").closest("li")!;
      expect(within(row as HTMLElement).getByText("last reported value")).toBeInTheDocument();
      expect(row.querySelector("time")).toBeNull();
      expect(row).not.toHaveTextContent(/ago|now/);
    });

    it("MQTT sensors show their state topic; a removed one says it is no longer announced", async () => {
      list = { ...list, sensors: [MQ({}), MQ({ id: "mq-0000000000000002", name: "Gone", status: "accepted", removed: true, origin: "zigbee2mqtt/plant_1" })] };
      stubBackend();
      const region = await section();
      expect(within(region).getByTitle("garden-node/sensor/soil/state")).toBeInTheDocument();
      expect(within(region).getByText("No longer announced")).toBeInTheDocument();
    });

    it("a template outside the subset asks for a JSON path, sent with the accept", async () => {
      list = { ...list, sensors: [MQ({ problem: "template" })] };
      stubBackend();
      await section();
      fireEvent.click(screen.getByRole("button", { name: "Use “Beet 1 Moisture”" }));
      const dialog = await screen.findByRole("dialog");
      const submit = within(dialog).getByRole("button", { name: "Use" });
      expect(submit).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("JSON path"), { target: { value: " soil.moisture " } });
      fireEvent.click(submit);
      await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { status: "accepted", valuePath: "soil.moisture" } }));
    });

    it("Add MQTT topic only with MQTT_TOPICS; the dialog checks the allowlist early and posts the topic", async () => {
      list = { ...list, sources: [{ kind: "mqtt", state: "connected", since: NOW }] };
      stubBackend();
      let region = await section();
      expect(within(region).queryByRole("button", { name: "Add MQTT topic" })).toBeNull();

      resetSensors();
      document.body.innerHTML = "";
      list = { ...list, sources: [{ kind: "mqtt", state: "connected", since: NOW, topics: ["garden/#", "tele/+/SENSOR"] }] };
      stubBackend((path, init) =>
        path === "/api/sensors" && init.method === "POST"
          ? new Response(JSON.stringify(sensor({ id: "tp-0000000000000001", source: "topic", status: "accepted", name: "Greenhouse air", kind: "temperature", origin: "tele/t1/SENSOR › AM2301.Temperature" })), { status: 201 })
          : undefined,
      );
      region = await section();
      const add = within(region).getByRole("button", { name: "Add MQTT topic" });
      expect(add.className).toContain("min-h-11");
      fireEvent.click(add);
      const dialog = await screen.findByRole("dialog", { name: "Add MQTT topic" });
      const topic = within(dialog).getByLabelText("Topic");
      expect(topic).toHaveAccessibleDescription(/Allowed by the server: garden\/#, tele\/\+\/SENSOR/);
      fireEvent.change(topic, { target: { value: "zigbee2mqtt/plant" } });
      expect(within(dialog).getByText(/not in the server's list/)).toBeInTheDocument();
      fireEvent.change(topic, { target: { value: "tele/+/SENSOR" } });
      expect(within(dialog).getByText("A sensor reads one topic: no + or #.")).toBeInTheDocument();
      // 200 characters but 400 bytes: the server would refuse it.
      fireEvent.change(topic, { target: { value: `garden/${"ä".repeat(200)}` } });
      expect(within(dialog).getByText("The topic is too long: at most 256 bytes (letters like ä count twice).")).toBeInTheDocument();
      fireEvent.change(topic, { target: { value: "tele/t1/SENSOR" } });
      fireEvent.change(within(dialog).getByLabelText(/^JSON path/), { target: { value: "AM2301.Temperature" } });
      fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Greenhouse air" } });
      const submit = within(dialog).getByRole("button", { name: "Add" });
      expect(submit).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("What does the sensor measure?"), { target: { value: "temperature" } });
      fireEvent.click(within(dialog).getByRole("radio", { name: "Air" }));
      fireEvent.click(submit);
      await waitFor(() =>
        expect(calls.find((c) => c.method === "POST")).toMatchObject({
          path: "/api/sensors",
          body: { topic: "tele/t1/SENSOR", kind: "temperature", unit: "°C", name: "Greenhouse air", valuePath: "AM2301.Temperature", medium: "air" },
        }),
      );
      await waitFor(() => expect(within(screen.getByRole("region", { name: "In use" })).getByText("Greenhouse air")).toBeInTheDocument());
    });

    it("a refused topic shows the server's reason in the dialog", async () => {
      list = { ...list, sources: [{ kind: "mqtt", state: "connected", since: NOW, topics: ["#"] }] };
      stubBackend((path, init) => (path === "/api/sensors" && init.method === "POST" ? new Response(JSON.stringify({ error: "x", code: "exists" }), { status: 409 }) : undefined));
      const region = await section();
      fireEvent.click(within(region).getByRole("button", { name: "Add MQTT topic" }));
      const dialog = await screen.findByRole("dialog", { name: "Add MQTT topic" });
      fireEvent.change(within(dialog).getByLabelText("Topic"), { target: { value: "garden/valve" } });
      fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Valve" } });
      fireEvent.change(within(dialog).getByLabelText("What does the sensor measure?"), { target: { value: "valve" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("already a sensor");
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({ topic: "garden/valve", kind: "valve", unit: "", name: "Valve" });
    });

    it("a manual topic can be deleted entirely (asked first); a discovered one only has its data deleted", async () => {
      list = {
        ...list,
        sensors: [
          sensor({ id: "tp-0000000000000001", source: "topic", status: "accepted", name: "Manual", origin: "garden/a" }),
          MQ({ id: "mq-0000000000000002", status: "accepted", name: "Found" }),
        ],
      };
      stubBackend((path, init) => (init.method === "DELETE" && path === "/api/sensors/tp-0000000000000001" ? new Response(null, { status: 204 }) : undefined));
      const region = await section();
      fireEvent.click(within(region).getByRole("button", { name: "Actions for “Found”" }));
      expect(screen.queryByRole("menuitem", { name: "Delete sensor" })).toBeNull();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      fireEvent.click(within(region).getByRole("button", { name: "Actions for “Manual”" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete sensor" }));
      const confirmDialog = await screen.findByRole("alertdialog");
      expect(confirmDialog).toHaveTextContent("Delete “Manual”?");
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(calls.find((c) => c.method === "DELETE")?.path).toBe("/api/sensors/tp-0000000000000001"));
      await waitFor(() => expect(screen.queryByText("Manual")).toBeNull());
    });
  });
});
