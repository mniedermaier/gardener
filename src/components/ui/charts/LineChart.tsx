import { memo, useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Table2 } from "lucide-react";
import type { ChartGap, ChartPoint, ChartSeries, TimeTick } from "@/lib/sensorSeries";
import { Button } from "@/components/ui/Button";
import { HatchPattern, Legend, type LegendItem } from "./Legend";
import { estimateLabelWidth, niceRange, niceScale, SERIES_FILL, SERIES_STROKE, SERIES_TEXT, useElementWidth, type SeriesColor } from "./scale";

export interface LineChartProps {
  /** One series of one unit (lib/sensorSeries `shapeSeries`). */
  series: ChartSeries;
  /** The time the chart spans (ms). */
  domain: [number, number];
  /** Time axis ticks at local boundaries (lib/sensorSeries `timeTicks`). */
  ticks: readonly TimeTick[];
  /** A value with its unit for tooltip and table ("23 %", "4,5 °C"). */
  formatValue: (n: number) => string;
  /** Axis tick text; defaults to formatValue. */
  formatTick?: (n: number) => string;
  /** A point's time for tooltip and table ("Mi., 14:00–15:00"). */
  formatTime: (p: ChartPoint) => string;
  /** A gap's time span for the table ("Mi., 02:00 – Mi., 07:00"). */
  formatGap: (g: ChartGap) => string;
  /** The text alternative: what the chart shows and finds ("Bodenfeuchte, letzte 7 Tage: 21 % bis 30 %, zuletzt 24 %"). */
  caption: string;
  /** Dashed reference line ("Trocken unter 30 %"), named in the legend. */
  threshold?: { value: number; label: string };
  /** Fixed bounds of the y axis (0–100 for percentages): the nice range stays inside. */
  clamp?: [number, number];
  /** Exact y ticks (a valve's 0 and 1); the axis spans them. */
  yTicks?: readonly number[];
  color?: SeriesColor;
  height?: number;
  className?: string;
}

const M = { top: 10, right: 10, bottom: 24 };
const r1 = (n: number) => Math.round(n * 10) / 10;
const mid = (p: ChartPoint) => (p.t + p.end) / 2;
const scaleX = (d0: number, d1: number, left: number, plotW: number) => (ms: number) => left + ((Math.min(d1, Math.max(d0, ms)) - d0) / Math.max(1, d1 - d0)) * plotW;
const scaleY = (lo: number, hi: number, plotH: number) => (v: number) => M.top + plotH - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo || 1)) * plotH;

/**
 * A time series in SVG (docs/design/iot.md §9.3): raw values as a step line,
 * hourly or daily means as a line with their min–max band, sums as bars.
 * Gaps stay gaps (the line breaks, a light hatched band marks the time
 * without data), thinly covered buckets are dashed, a threshold is a dashed
 * reference line. Hover and ←/→ (Home/End) show a point; "Show as table"
 * opens a real table of every point and gap. Nothing is told by colour
 * alone: band, line, dashes and hatching are named in the legend.
 */
export const LineChart = memo(function LineChart({
  series, domain, ticks, formatValue, formatTick = formatValue, formatTime, formatGap, caption, threshold, clamp, yTicks,
  color = "sky", height = 200, className = "",
}: LineChartProps) {
  const { t } = useTranslation();
  const uid = useId();
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const points = series.points;
  const bar = series.mark === "bar";

  const y = useMemo(() => {
    if (yTicks?.length) return { lo: Math.min(...yTicks), hi: Math.max(...yTicks), ticks: [...yTicks] };
    if (bar) {
      const { top, ticks: yt } = niceScale(Math.max(0, series.extent?.[1] ?? 0, threshold?.value ?? 0));
      return { lo: 0, hi: top, ticks: yt };
    }
    const lo = Math.min(series.extent?.[0] ?? threshold?.value ?? 0, threshold?.value ?? Infinity);
    const hi = Math.max(series.extent?.[1] ?? threshold?.value ?? 1, threshold?.value ?? -Infinity);
    return niceRange(lo, hi, 4, clamp);
  }, [bar, series.extent, threshold, clamp, yTicks]);

  const tickLabels = y.ticks.map((v) => formatTick(v));
  const left = Math.min(72, Math.max(30, Math.max(...tickLabels.map((l) => l.length)) * 6.4 + 10));
  const plotW = Math.max(10, width - left - M.right);
  const plotH = height - M.top - M.bottom;
  const [d0, d1] = domain;
  const span = Math.max(1, d1 - d0);
  const xOf = scaleX(d0, d1, left, plotW);
  const yOf = scaleY(y.lo, y.hi, plotH);

  const paths = useMemo(() => {
    if (width === 0) return null;
    const xOf = scaleX(d0, d1, left, plotW);
    const yOf = scaleY(y.lo, y.hi, plotH);
    const solid: string[] = [];
    const dashed: string[] = [];
    const bands: string[] = [];
    const dots: Array<{ x: number; y: number; thin: boolean }> = [];
    for (const seg of series.segments) {
      if (series.mark === "step") {
        solid.push(seg.map((p, i) => `${i ? "L" : "M"}${r1(xOf(p.t))},${r1(yOf(p.v))} H${r1(xOf(p.end))}`).join(" "));
      } else if (series.mark === "line") {
        if (seg.length === 1) {
          const p = seg[0];
          dots.push({ x: xOf(mid(p)), y: yOf(p.v), thin: !!p.thin });
          if (p.min !== undefined && p.max !== undefined && p.max > p.min) bands.push(`M${r1(xOf(mid(p)) - 1.5)},${r1(yOf(p.max))} h3 V${r1(yOf(p.min))} h-3 Z`);
          continue;
        }
        const up = seg.map((p, i) => `${i ? "L" : "M"}${r1(xOf(mid(p)))},${r1(yOf(p.max ?? p.v))}`).join(" ");
        const down = seg.toReversed().map((p) => `L${r1(xOf(mid(p)))},${r1(yOf(p.min ?? p.v))}`).join(" ");
        bands.push(`${up} ${down} Z`);
        for (let i = 1; i < seg.length; i++) {
          const a = seg[i - 1];
          const b = seg[i];
          (a.thin || b.thin ? dashed : solid).push(`M${r1(xOf(mid(a)))},${r1(yOf(a.v))} L${r1(xOf(mid(b)))},${r1(yOf(b.v))}`);
        }
      }
    }
    return { solid: solid.join(" "), dashed: dashed.join(" "), bands, dots };
  }, [series, width, d0, d1, y.lo, y.hi, plotH, plotW, left]);

  /** The point nearest to a time (binary search over the bucket middles). */
  const nearest = (ms: number): number | null => {
    if (!points.length) return null;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (mid(points[m]) < ms) lo = m + 1;
      else hi = m;
    }
    if (lo > 0 && Math.abs(mid(points[lo - 1]) - ms) <= Math.abs(mid(points[lo]) - ms)) return lo - 1;
    return lo;
  };

  const onPointer = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse" && e.type === "pointermove" && e.buttons === 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    if (px < left || px > left + plotW) return setActive(null);
    setActive(nearest(d0 + ((px - left) / plotW) * span));
  };

  const onKey = (e: KeyboardEvent) => {
    if (!points.length) return;
    const last = points.length - 1;
    const page = Math.max(1, Math.round(points.length / 10));
    if (e.key === "ArrowRight" || e.key === "ArrowUp") setActive((a) => Math.min(last, (a ?? -1) + 1));
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") setActive((a) => Math.max(0, (a ?? points.length) - 1));
    else if (e.key === "PageUp") setActive((a) => Math.min(last, (a ?? -1) + page));
    else if (e.key === "PageDown") setActive((a) => Math.max(0, (a ?? points.length) - page));
    else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(last);
    // Escape first leaves the point; with none shown it is the dialog's (closes it), not swallowed here.
    else if (e.key === "Escape" && active !== null) setActive(null);
    else return;
    e.preventDefault();
  };

  const valueText = (p: ChartPoint) => {
    const v = formatValue(p.v);
    const band = p.min !== undefined && p.max !== undefined && p.max > p.min ? ` (${t("charts.minMax", { min: formatValue(p.min), max: formatValue(p.max) })})` : "";
    return `${formatTime(p)}: ${v}${band}${p.thin ? ` · ${t("charts.thin")}` : ""}`;
  };
  const activePoint = active !== null ? points[active] : null;

  // Axis labels thinned by their measured width, the last tick kept.
  const tickXs = ticks.map((k) => xOf(k.t));
  const minGapPx = ticks.length > 1 ? Math.min(...tickXs.slice(1).map((x, i) => x - tickXs[i])) : plotW;
  const every = Math.max(1, Math.ceil(Math.max(0, ...ticks.map((k) => estimateLabelWidth(k.label))) / Math.max(1, minGapPx)));
  const shownTick = (i: number) => (ticks.length - 1 - i) % every === 0;

  const legend: LegendItem[] = [];
  if (series.mark === "line") {
    legend.push({ label: t("charts.mean"), color, swatch: "stroke" });
    if (points.some((p) => p.max !== undefined && p.min !== undefined && p.max > p.min)) legend.push({ label: t("charts.band"), color, swatch: "solid", muted: true });
    if (points.some((p) => p.thin)) legend.push({ label: t("charts.thin"), color, swatch: "dashed" });
  }
  if (series.gaps.length) legend.push({ label: t("charts.noData"), color: "muted", swatch: "hatched" });
  if (threshold) legend.push({ label: threshold.label, color: "muted", swatch: "line" });

  const tableId = `${uid}-table`;
  const rows = useMemo(() => {
    const items: Array<{ key: string; t: number; point?: ChartPoint; gap?: ChartGap }> = [
      ...points.map((p) => ({ key: `p${p.t}`, t: p.t, point: p })),
      ...series.gaps.map((g) => ({ key: `g${g.from}`, t: g.from, gap: g })),
    ];
    return items.sort((a, b) => a.t - b.t);
  }, [points, series.gaps]);
  const hasBand = series.mark === "line";

  return (
    <figure className={`min-w-0 ${className}`}>
      <div
        ref={ref}
        className="relative w-full min-w-0 touch-pan-y overflow-hidden rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        tabIndex={0}
        role="slider"
        aria-label={caption}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, points.length - 1)}
        aria-valuenow={active ?? Math.max(0, points.length - 1)}
        aria-valuetext={activePoint ? valueText(activePoint) : caption}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onPointerMove={onPointer}
        onPointerDown={onPointer}
        onPointerLeave={() => setActive(null)}
        data-line-chart
      >
        {width === 0 || !paths ? <div style={{ height }} aria-hidden="true" /> : (
          <svg width={width} height={height} aria-hidden="true" className="block max-w-full">
            <defs><HatchPattern id={`${uid}-gap`} className={SERIES_TEXT.muted} /></defs>
            {series.gaps.map((g) => (
              <rect key={g.from} data-gap x={xOf(g.from)} y={M.top} width={Math.max(1, xOf(g.to) - xOf(g.from))} height={plotH} fill={`url(#${uid}-gap)`} className="opacity-50" />
            ))}
            {y.ticks.map((v, i) => (
              <g key={v}>
                <line x1={left} x2={left + plotW} y1={yOf(v)} y2={yOf(v)} className={i === 0 ? "stroke-gray-300 dark:stroke-white/20" : "stroke-gray-100 dark:stroke-white/5"} />
                <text x={left - 6} y={yOf(v)} dy="0.32em" textAnchor="end" className="fill-gray-500 text-[11px] tabular-nums dark:fill-gray-400">{tickLabels[i]}</text>
              </g>
            ))}
            {ticks.map((k, i) => {
              const x = tickXs[i];
              const anchor = x - left < 16 ? "start" : left + plotW - x < 16 ? "end" : "middle";
              return (
                <g key={k.t}>
                  <line x1={x} x2={x} y1={M.top + plotH} y2={M.top + plotH + 4} className="stroke-gray-300 dark:stroke-white/20" />
                  {shownTick(i) && <text x={x} y={height - 6} textAnchor={anchor} className="fill-gray-500 text-[11px] dark:fill-gray-400">{k.label}</text>}
                </g>
              );
            })}
            {paths.bands.map((d, i) => <path key={i} data-band d={d} className={`${SERIES_FILL[color]} opacity-25 dark:opacity-30`} />)}
            {bar && points.map((p) => {
              const x0 = xOf(p.t) + 0.5;
              const w = Math.max(1.5, xOf(p.end) - xOf(p.t) - 1);
              const top = yOf(Math.max(0, p.v));
              return <rect key={p.t} data-bar x={x0} y={top} width={w} height={Math.max(p.v > 0 ? 1.5 : 0, yOf(0) - top)} rx={Math.min(2, w / 2)} className={SERIES_FILL[color]} />;
            })}
            {paths.solid && <path data-line d={paths.solid} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className={SERIES_STROKE[color]} />}
            {paths.dashed && <path data-line-thin d={paths.dashed} fill="none" strokeWidth={2} strokeDasharray="3 4" strokeLinecap="round" className={SERIES_STROKE[color]} />}
            {paths.dots.map((p) => (
              <circle key={`${p.x}`} data-dot cx={r1(p.x)} cy={r1(p.y)} r={2.5} strokeWidth={1.5} className={p.thin ? `fill-white dark:fill-gray-900 ${SERIES_STROKE[color]}` : SERIES_FILL[color]} />
            ))}
            {threshold && threshold.value >= y.lo && threshold.value <= y.hi && (
              <line data-threshold x1={left} x2={left + plotW} y1={yOf(threshold.value)} y2={yOf(threshold.value)} strokeDasharray="4 3" strokeWidth={1.5} className="stroke-gray-700 dark:stroke-gray-300" />
            )}
            {activePoint && (
              <g className="pointer-events-none">
                <line x1={xOf(bar ? mid(activePoint) : series.mark === "step" ? activePoint.t : mid(activePoint))} x2={xOf(bar ? mid(activePoint) : series.mark === "step" ? activePoint.t : mid(activePoint))} y1={M.top} y2={M.top + plotH} className="stroke-gray-900/30 dark:stroke-white/30" />
                <circle cx={xOf(series.mark === "step" ? activePoint.t : mid(activePoint))} cy={yOf(activePoint.v)} r={4} strokeWidth={2} className={`fill-white dark:fill-gray-900 ${SERIES_STROKE[color]}`} />
              </g>
            )}
          </svg>
        )}
        {activePoint && width > 0 && (
          <div
            className="pointer-events-none absolute z-10 min-w-32 -translate-x-1/2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs shadow-lg dark:border-white/10 dark:bg-gray-800"
            style={{ left: Math.min(width - 72, Math.max(72, xOf(mid(activePoint)))), top: 0 }}
          >
            <p className="mb-0.5 font-semibold text-gray-900 dark:text-gray-100">{formatTime(activePoint)}</p>
            <p className="font-medium tabular-nums text-gray-900 dark:text-gray-100">{formatValue(activePoint.v)}</p>
            {activePoint.min !== undefined && activePoint.max !== undefined && activePoint.max > activePoint.min && (
              <p className="tabular-nums text-gray-600 dark:text-gray-300">{t("charts.minMax", { min: formatValue(activePoint.min), max: formatValue(activePoint.max) })}</p>
            )}
            {activePoint.thin && <p className="text-gray-600 dark:text-gray-300">{t("charts.thin")}</p>}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        {legend.length > 0 ? <Legend items={legend} /> : <span />}
        {points.length > 0 && (
          <Button variant="ghost" size="sm" aria-expanded={table} aria-controls={tableId} onClick={() => setTable((v) => !v)} className="-mr-2">
            <Table2 size={16} aria-hidden="true" />
            {t(table ? "charts.hideTable" : "charts.showTable")}
          </Button>
        )}
      </div>
      {table && (
        <div id={tableId} className="mt-2 max-h-72 overflow-auto rounded-lg border border-gray-200 dark:border-white/10">
          <table className="w-full text-left text-xs tabular-nums">
            <caption className="sr-only">{caption}</caption>
            <thead className="sticky top-0 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">{t("charts.time")}</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">{t(bar ? "charts.sum" : hasBand ? "charts.mean" : "charts.value")}</th>
                {hasBand && <th scope="col" className="px-3 py-2 text-right font-medium">{t("charts.min")}</th>}
                {hasBand && <th scope="col" className="px-3 py-2 text-right font-medium">{t("charts.max")}</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-gray-800 dark:divide-white/5 dark:text-gray-200">
              {rows.map((r) => r.point ? (
                <tr key={r.key}>
                  <th scope="row" className="px-3 py-1.5 font-normal">{formatTime(r.point)}{r.point.thin && <span className="text-gray-500 dark:text-gray-400"> · {t("charts.thin")}</span>}</th>
                  <td className="px-3 py-1.5 text-right">{formatValue(r.point.v)}</td>
                  {hasBand && <td className="px-3 py-1.5 text-right">{formatValue(r.point.min ?? r.point.v)}</td>}
                  {hasBand && <td className="px-3 py-1.5 text-right">{formatValue(r.point.max ?? r.point.v)}</td>}
                </tr>
              ) : (
                <tr key={r.key} className="text-gray-500 dark:text-gray-400">
                  <th scope="row" className="px-3 py-1.5 font-normal">{formatGap(r.gap!)}</th>
                  <td colSpan={hasBand ? 3 : 1} className="px-3 py-1.5 text-right italic">{t("charts.noData")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
});
