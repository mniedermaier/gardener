import { memo } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "@/hooks/useFormat";

/**
 * A "nice" length (1, 2 or 5 × 10ⁿ of the user's unit, m or ft) that spans
 * 60–140 px at `s` px per cm (§4); the one closest to 100 px when none does.
 */
export function niceScaleLengthCm(s: number, imperial: boolean): number {
  const unitCm = imperial ? 30.48 : 100;
  let best = unitCm;
  let bestScore = Infinity;
  for (let n = -3; n <= 5; n++) {
    for (const m of [1, 2, 5]) {
      const cm = m * 10 ** n * unitCm;
      const px = cm * s;
      const score = px >= 60 && px <= 140 ? -px : Math.abs(px - 100) + 1000;
      if (score < bestScore) {
        bestScore = score;
        best = cm;
      }
    }
  }
  return best;
}

/** Scale bar for the map's corner: a bar of a nice length, labelled through formatLength. */
export const ScaleBar = memo(function ScaleBar({ s }: { s: number }) {
  const { t } = useTranslation();
  const { formatLength, unitSystem } = useFormat();
  const cm = niceScaleLengthCm(s, unitSystem === "imperial");
  const px = Math.round(cm * s);
  return (
    <div className="rounded-md bg-white/85 px-2 py-1 text-xs text-gray-700 shadow-xs dark:bg-gray-800/90 dark:text-gray-200" role="img" aria-label={t("site.scaleBar", { length: formatLength(cm) })}>
      <span className="block tabular-nums" aria-hidden="true">{formatLength(cm)}</span>
      <span className="mt-0.5 block h-1.5 border-x-2 border-b-2 border-gray-700 dark:border-gray-200" style={{ width: px }} aria-hidden="true" />
    </div>
  );
});
