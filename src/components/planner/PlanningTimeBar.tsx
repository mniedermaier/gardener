import { memo } from "react";
import { useTranslation } from "react-i18next";
import { CalendarRange, ChevronLeft, ChevronRight, History, Undo2 } from "lucide-react";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Select } from "@/components/ui/Select";
import { IconButton } from "@/components/ui/IconButton";
import { Button } from "@/components/ui/Button";
import { useFormat } from "@/hooks/useFormat";
import { seasonOf } from "@/lib/occupancy";
import { isPastMonth } from "./planTime";

type Segment = "now" | "this" | "next" | "other";

interface Props {
  /** First day of the viewed month; null = Now. */
  month: Date | null;
  today: Date;
  locationLat: number | null;
  /** Seasons the year select offers (newest first). */
  seasons: number[];
  /** Opens a season (at its opening month). */
  onSeason: (season: number) => void;
  onNow: () => void;
  onStep: (delta: number) => void;
}

/**
 * Time navigation of the bed editor (design §4.1): Now · This season · Next
 * season, a month stepper while a season is shown, and a select for other
 * seasons. The stepper comes right after the segments, the select last: beside
 * the planner palette on a laptop (a ~600 px card at 1280 px) segments and
 * stepper share the first row in every locale and only the select wraps below.
 * One row where everything fits; in a narrow card (phones, and beside the
 * planner palette on tablets, where the card is ~376 px) the segments span the
 * first row (long labels wrap inside them) and the rest wraps below, so nothing
 * is cut off in any locale. The bar is its own container: it lays out by the
 * card's width, not the window's. The live line announces
 * every change for screen readers; PlanModeBanner says it visibly.
 */
export const PlanningTimeBar = memo(function PlanningTimeBar({ month, today, locationLat, seasons, onSeason, onNow, onStep }: Props) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const current = seasonOf(today, locationLat);
  const season = month ? seasonOf(month, locationLat) : null;
  const segment: Segment = season === null ? "now" : season === current ? "this" : season === current + 1 ? "next" : "other";
  const monthLabel = month ? formatDate(month, "monthYear") : "";
  const past = month ? isPastMonth(month, today) : false;

  return (
    <div
      role="group"
      data-time-bar
      aria-label={t("planner.plan.timeBarLabel")}
      className="@container flex flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 sm:px-4 dark:border-white/5"
    >
      <SegmentedControl<Segment>
        fullWidth="container"
        label={t("planner.plan.viewLabel")}
        value={segment}
        onChange={(v) => {
          if (v === "now") onNow();
          else if (v === "this") onSeason(current);
          else if (v === "next") onSeason(current + 1);
        }}
        options={[
          { value: "now", label: t("planner.plan.now") },
          { value: "this", label: t("planner.plan.thisSeason") },
          { value: "next", label: t("planner.plan.nextSeason") },
        ]}
      />
      {month && (
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton icon={ChevronLeft} label={t("planner.plan.prevMonth")} onClick={() => onStep(-1)} />
          <span className="min-w-24 text-center text-sm font-medium whitespace-nowrap text-gray-900 tabular-nums dark:text-gray-100">
            <time dateTime={`${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`}>{monthLabel}</time>
          </span>
          <IconButton icon={ChevronRight} label={t("planner.plan.nextMonth")} onClick={() => onStep(1)} />
        </div>
      )}
      <Select
        aria-label={t("planner.plan.seasonSelect")}
        wrapperClassName="shrink-0"
        className="w-auto"
        value={season !== null ? String(season) : ""}
        placeholder={t("planner.plan.otherSeason")}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (e.target.value && Number.isFinite(v)) onSeason(v);
          else onNow();
        }}
        options={[...new Set(season !== null ? [...seasons, season] : seasons)].sort((a, b) => b - a)
          .map((s) => ({ value: String(s), label: t("season.current", { year: String(s) }) }))}
      />
      <p aria-live="polite" className="sr-only">
        {month
          ? t(past ? "planner.plan.announceHistory" : "planner.plan.announcePlanned", { month: monthLabel })
          : t("planner.plan.announceNow")}
      </p>
    </div>
  );
});

/**
 * The persistent plan-mode banner (design §4.3): visible whenever a month is
 * shown instead of Now, with icon, text and a way back, so it never relies on
 * colour or the screen reader alone.
 */
export const PlanModeBanner = memo(function PlanModeBanner({ month, today, onNow }: { month: Date; today: Date; onNow: () => void }) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const past = isPastMonth(month, today);
  const label = formatDate(month, "monthYear");
  const Icon = past ? History : CalendarRange;
  return (
    // Opaque base under the tint: the banner is sticky and the bed scrolls beneath it.
    <div data-plan-banner className="bg-white dark:bg-gray-900">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-info/30 bg-info/10 px-3 py-2 text-sm text-gray-900 sm:px-4 dark:bg-info/15 dark:text-gray-100">
      <Icon size={18} aria-hidden="true" className="shrink-0 text-info" />
      <span className="min-w-0 flex-1">
        {t(past ? "planner.plan.bannerHistory" : "planner.plan.bannerPlanning", { month: label })}
      </span>
      <Button size="sm" variant="secondary" onClick={onNow}>
        <Undo2 size={16} aria-hidden="true" />
        {t("planner.plan.backToNow")}
      </Button>
    </div>
    </div>
  );
});
