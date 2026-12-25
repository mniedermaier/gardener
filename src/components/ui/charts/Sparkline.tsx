import { memo } from "react";
import { SERIES_FILL, SERIES_STROKE, type SeriesColor } from "./scale";

interface SparklineProps {
  /** Evenly spaced values; `null` is a gap (no data for that step): the line breaks there. */
  values: readonly (number | null)[];
  /** Summary for screen readers: "Ernte der letzten 8 Wochen, zuletzt 2,1 kg". */
  label: string;
  width?: number;
  height?: number;
  color?: SeriesColor;
  /** "zero" (default): the scale starts at 0 (amounts). "data": from the lowest to the highest value (levels such as a temperature). */
  baseline?: "zero" | "data";
  className?: string;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Tiny trend line for stat tiles. 2 px line, last point marked; no axes.
 * Gaps (`null`) split the line into segments; a value standing alone between
 * gaps is drawn as a dot. Nothing is drawn with fewer than two values.
 */
export const Sparkline = memo(function Sparkline({ values, label, width = 96, height = 28, color = "brand", baseline = "zero", className = "" }: SparklineProps) {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (known.length < 2) return null;
  const max = Math.max(...known);
  const min = baseline === "data" ? Math.min(...known) : Math.min(0, ...known);
  const span = max - min || 1;
  const steps = Math.max(1, values.length - 1);
  const x = (i: number) => (i / steps) * (width - 4) + 2;
  // A flat series sits in the middle on a data baseline (there is no range to show).
  const y = (v: number) => (max === min && baseline === "data" ? height / 2 : height - 2 - ((v - min) / span) * (height - 4));

  const segments: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> | null = null;
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      current = null;
      return;
    }
    if (!current) {
      current = [];
      segments.push(current);
    }
    current.push([x(i), y(v)]);
  });
  const lines = segments.filter((s) => s.length > 1);
  const dots = segments.filter((s) => s.length === 1).map((s) => s[0]);
  const d = lines.map((s) => s.map(([px, py], i) => `${i ? "L" : "M"}${r1(px)},${r1(py)}`).join(" ")).join(" ");
  const last = segments[segments.length - 1];
  const [lx, ly] = last[last.length - 1];
  return (
    <svg width={width} height={height} role="img" aria-label={label} className={className}>
      {d && <path d={d} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className={SERIES_STROKE[color]} />}
      {dots.map(([px, py]) => <circle key={px} cx={r1(px)} cy={r1(py)} r={1.5} className={SERIES_FILL[color]} />)}
      <circle cx={r1(lx)} cy={r1(ly)} r={3} className={SERIES_FILL[color]} />
    </svg>
  );
});
