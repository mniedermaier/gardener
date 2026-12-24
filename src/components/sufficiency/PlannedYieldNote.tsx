import { memo } from "react";
import { useTranslation } from "react-i18next";
import { CalendarClock } from "lucide-react";
import { useFormat } from "@/hooks/useFormat";
import type { PlannedForecast } from "@/lib/sufficiency";

/** Below this a season's plans are not worth a line (rounds to 0,0 kg). */
const MIN_KG = 0.05;

/**
 * "Planned, not yet planted: 4,2 kg in season 2027" — the expected yield of
 * plans, apart from the forecast of what grows (design seasonal-planning §6.1).
 * Text with an icon, never colour alone; nothing when no season has plans.
 */
export const PlannedYieldNote = memo(function PlannedYieldNote({ forecasts, className = "" }: { forecasts: PlannedForecast[]; className?: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const shown = forecasts.filter((p) => p.totalKg >= MIN_KG);
  if (shown.length === 0) return null;
  const items = shown.map((p) => t("metrics.plannedSeason", { kg: f.formatWeight(p.totalKg * 1000, "kg"), year: p.season })).join(" · ");
  return (
    <p data-planned-yield className={`flex items-start gap-1.5 text-xs text-gray-600 dark:text-gray-400 ${className}`}>
      <CalendarClock size={14} aria-hidden="true" className="mt-px shrink-0 text-gray-500 dark:text-gray-400" />
      <span>{t("metrics.plannedNote", { items })}</span>
    </p>
  );
});
