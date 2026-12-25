/**
 * LineChart (docs/design/iot.md §9.3, PR 6): steps for raw values, a line
 * with its min–max band for hourly means, bars for sums; gaps break the line
 * and are hatched, thin buckets dashed, a dashed threshold; the keyboard walks
 * the points, the accessible name is the summary, and "Show as table" lists
 * every point and gap.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { LineChart } from "@/components/ui/charts";
import { shapeSeries, type ChartPoint, type ChartGap } from "@/lib/sensorSeries";
import type { SeriesDto } from "@/types/sensor";

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const H = 3_600_000;
const NOW = Date.UTC(2026, 5, 15, 12);
const FROM = NOW - 6 * H;
const iso = (ms: number) => new Date(ms).toISOString();
const opts = { fromMs: FROM, toMs: NOW, nowMs: NOW, tz: "UTC", limitS: 3600 };

const hourly: SeriesDto = {
  id: "s", resolution: "hour", valueMode: "gauge",
  points: [[iso(FROM), 30, 28, 31, 1], [iso(FROM + H), 29, 27, 30, 1], [iso(FROM + 2 * H), 28, 27, 29, 0.2], [iso(FROM + 5 * H), 25, 24, 26, 1]],
};

const fmtTime = (p: ChartPoint) => `h${(p.t - FROM) / H}`;
const fmtGap = (g: ChartGap) => `gap h${(g.from - FROM) / H}-h${(g.to - FROM) / H}`;

function renderChart(dto: SeriesDto, extra: Partial<React.ComponentProps<typeof LineChart>> = {}) {
  const series = shapeSeries(dto, opts);
  return render(
    <I18nextProvider i18n={i18n}>
      <LineChart
        series={series}
        domain={[FROM, NOW]}
        ticks={[{ t: FROM, label: "06:00" }, { t: FROM + 3 * H, label: "09:00" }]}
        formatValue={(v) => `${v} %`}
        formatTime={fmtTime}
        formatGap={fmtGap}
        caption="Soil moisture, last 6 hours: 24 % to 31 %"
        {...extra}
      />
    </I18nextProvider>,
  );
}

describe("LineChart", () => {
  it("hourly means: a band, the line broken at the gap, the thin hour dashed, the gap hatched, legend entries for each", () => {
    const { container } = renderChart(hourly, { threshold: { value: 30, label: "Dry below 30 %" } });
    // One band per run: the first three hours, and the lone hour after the gap (a narrow bar with its dot).
    expect(container.querySelectorAll("[data-band]")).toHaveLength(2);
    // The run after the gap is a single bucket: a dot, not joined to the line before.
    expect(container.querySelectorAll("[data-dot]")).toHaveLength(1);
    expect(container.querySelector("[data-line]")?.getAttribute("d")?.match(/M/g)).toHaveLength(1);
    expect(container.querySelector("[data-line-thin]")).not.toBeNull();
    expect(container.querySelectorAll("[data-gap]")).toHaveLength(1);
    expect(container.querySelector("[data-threshold]")).not.toBeNull();
    const legend = screen.getByRole("list");
    for (const name of ["Mean", "Range min–max", "partly measured", "No data", "Dry below 30 %"]) expect(within(legend).getByText(name)).toBeInTheDocument();
  });

  it("raw values are steps; a counter is bars without gaps", () => {
    const raw: SeriesDto = { id: "s", resolution: "raw", valueMode: "gauge", points: [[iso(FROM), 1], [iso(FROM + H), 0]] };
    const a = renderChart(raw);
    expect(a.container.querySelector("[data-line]")?.getAttribute("d")).toMatch(/H/);
    a.unmount();
    const rain: SeriesDto = { id: "r", resolution: "hour", valueMode: "counter", points: [[iso(FROM), 1.2], [iso(FROM + 3 * H), 0.4]] };
    const b = renderChart(rain);
    expect(b.container.querySelectorAll("[data-bar]")).toHaveLength(2);
    expect(b.container.querySelectorAll("[data-gap]")).toHaveLength(0);
  });

  it("the summary is the accessible name; arrows, Home and End walk the points", () => {
    renderChart(hourly);
    const slider = screen.getByRole("slider", { name: "Soil moisture, last 6 hours: 24 % to 31 %" });
    expect(slider).toHaveAttribute("aria-valuetext", "Soil moisture, last 6 hours: 24 % to 31 %");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "h0: 30 % (min 28 %, max 31 %)");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.getAttribute("aria-valuetext")).toBe("h2: 28 % (min 27 %, max 29 %) · partly measured");
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider.getAttribute("aria-valuetext")).toMatch(/^h5: 25 %/);
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.getAttribute("aria-valuetext")).toMatch(/^h0/);
    // The tooltip shows the same point.
    expect(screen.getByText("h0", { selector: "p" })).toBeInTheDocument();
  });

  it("Show as table: every point and the gap, in time order, with mean, min and max", () => {
    renderChart(hourly);
    const toggle = screen.getByRole("button", { name: "Show as table" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const table = screen.getByRole("table", { name: "Soil moisture, last 6 hours: 24 % to 31 %" });
    const rows = within(table).getAllByRole("row").slice(1).map((r) => r.textContent);
    expect(rows).toEqual([
      "h030 %28 %31 %",
      "h129 %27 %30 %",
      "h2 · partly measured28 %27 %29 %",
      "gap h3-h5No data",
      "h525 %24 %26 %",
    ]);
    expect(within(table).getAllByRole("columnheader").map((c) => c.textContent)).toEqual(["Time", "Mean", "Min", "Max"]);
  });

  it("without data: no table button, the gap over the whole window", () => {
    const { container } = renderChart({ id: "s", resolution: "hour", valueMode: "gauge", points: [] });
    expect(screen.queryByRole("button", { name: "Show as table" })).toBeNull();
    expect(container.querySelectorAll("[data-gap]")).toHaveLength(1);
  });

  it("Escape leaves a shown point; with none shown it is not swallowed (the dialog closes)", () => {
    renderChart(hourly);
    const slider = screen.getByRole("slider");
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.keyDown(slider, { key: "Escape" })).toBe(true);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(fireEvent.keyDown(slider, { key: "Escape" })).toBe(false);
    expect(slider).toHaveAttribute("aria-valuetext", "Soil moisture, last 6 hours: 24 % to 31 %");
    expect(fireEvent.keyDown(slider, { key: "Escape" })).toBe(true);
  });

  it("ArrowUp and ArrowDown step like Right and Left", () => {
    renderChart(hourly);
    const slider = screen.getByRole("slider");
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    expect(slider.getAttribute("aria-valuetext")).toMatch(/^h1:/);
    fireEvent.keyDown(slider, { key: "ArrowDown" });
    expect(slider.getAttribute("aria-valuetext")).toMatch(/^h0:/);
  });

  it("yTicks fix the axis: exactly those ticks", () => {
    const raw: SeriesDto = { id: "s", resolution: "raw", valueMode: "gauge", points: [[iso(FROM), 0], [iso(FROM + H), 1]] };
    const { container } = renderChart(raw, { yTicks: [0, 1], formatValue: (v) => (v >= 1 ? "open" : "closed") });
    const labels = [...container.querySelectorAll("svg text")].map((t) => t.textContent).filter((l) => l === "open" || l === "closed");
    expect(labels).toEqual(["closed", "open"]);
  });
});
