import { memo } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "@/hooks/useFormat";
import { formatDeg } from "@/lib/site";

/** North arrow in the map corner; it turns with the map's `northDeg` (0 = north up). */
export const CompassRose = memo(function CompassRose({ northDeg }: { northDeg: number }) {
  const { t } = useTranslation();
  const fmt = useFormat();
  return (
    <svg
      width={36}
      height={36}
      viewBox="-18 -18 36 36"
      role="img"
      aria-label={northDeg ? t("site.northAt", { angle: formatDeg(fmt, northDeg) }) : t("site.northUp")}
      className="rounded-full bg-white/85 shadow-xs dark:bg-gray-800/90"
    >
      <g transform={`rotate(${northDeg})`}>
        <text y={-5} textAnchor="middle" className="fill-gray-700 text-overline font-semibold dark:fill-gray-200">{t("site.northShort")}</text>
        <path d="M0 -2 L5 13 L0 9 L-5 13 Z" className="fill-gray-800 dark:fill-gray-100" />
      </g>
    </svg>
  );
});
