import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { CalendarClock, CalendarDays, CircleSlash, Clock, LayoutGrid, Sprout } from "lucide-react";
import { startOfMonth } from "date-fns";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { endOfThisWeek, plansDueBy, type DuePlan } from "@/lib/lifecycle";
import { toDate } from "@/lib/format";
import { useToday } from "@/hooks/useToday";
import { useFormat } from "@/hooks/useFormat";
import { usePlantMap } from "@/hooks/usePlants";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { usePlantingLifecycle } from "@/hooks/usePlantingLifecycle";
import { Card } from "@/components/ui/Card";
import { ListRow } from "@/components/ui/List";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { EmptyState } from "@/components/ui/EmptyState";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { formatAt } from "@/components/planner/planTime";

/**
 * "Planned for this week" (design §4.4): plans across all gardens that go
 * into the ground by Sunday, overdue ones included. Each row opens the bed in
 * the planner at the plan's month and offers Mark planted, +1 week and Skip,
 * each with undo. Marking planted on cells where a crop still grows asks
 * before that crop is cleared.
 */
export const PlannedThisWeek = memo(function PlannedThisWeek() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { formatDate } = useFormat();
  const plantMap = usePlantMap();
  const getPlantName = usePlantName();
  const today = useToday();
  const gardens = useStore(useShallow((s) => s.gardens));
  const { promote, postpone, skip } = usePlantingLifecycle();
  const plans = useMemo(() => plansDueBy(gardens, today, endOfThisWeek(today)), [gardens, today]);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // After an action the row (and the pressed button) may be gone: focus moves to the heading.
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (focusTick > 0) headingRef.current?.focus();
  }, [focusTick]);
  const done = () => setFocusTick((n) => n + 1);

  const open = (plan: DuePlan) => {
    // A plan overdue from an earlier month opens at this month: past months are read-only.
    const planned = toDate(plan.planting.plannedDate!) ?? today;
    const month = startOfMonth(planned < today ? today : planned);
    navigate(`/planner?${new URLSearchParams({ bed: plan.bed.id, at: formatAt(month) }).toString()}`);
  };
  const multipleGardens = gardens.length > 1;

  return (
    <Card padding="none">
      <section aria-labelledby={headingId}>
        <div className="px-4 pt-4 pb-2">
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-base font-semibold text-gray-900 focus:outline-none dark:text-gray-50">
            {t("dashboard.plannedWeek.title")}
          </h2>
          {plans.length > 0 && <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">{t("dashboard.plannedWeek.subtitle")}</p>}
        </div>
        {plans.length === 0 ? (
          <EmptyState
            compact
            icon={CalendarDays}
            title={t("dashboard.plannedWeek.emptyTitle")}
            description={t("dashboard.plannedWeek.emptyText")}
            action={
              <Button variant="secondary" size="sm" onClick={() => navigate("/planner")}>
                <LayoutGrid size={14} aria-hidden="true" />
                {t("dashboard.openPlanner")}
              </Button>
            }
          />
        ) : (
          <ul className="divide-y divide-gray-100 border-t border-gray-100 dark:divide-white/5 dark:border-white/5" aria-labelledby={headingId}>
            {plans.map((plan) => {
              const { planting, bed } = plan;
              const plant = plantMap.get(planting.plantId);
              const name = cropLabel(getPlantName(planting.plantId), planting.variety);
              return (
                <ListRow
                  key={planting.id}
                  leading={<span className="flex opacity-80"><PlantIconDisplay plantId={planting.plantId} emoji={plant?.icon ?? ""} size={28} /></span>}
                  title={name}
                  badges={plan.overdue ? <Badge tone="warning" icon={Clock}>{t("planner.plan.status.overdue")}</Badge> : undefined}
                  meta={[
                    multipleGardens && plan.gardenName,
                    bed.name,
                    t("season.cells", { count: planting.cells.length }),
                    <time key="d" dateTime={planting.plannedDate}>{formatDate(planting.plannedDate!, "short")}</time>,
                  ]}
                  onClick={() => open(plan)}
                  clickLabel={t("dashboard.plannedWeek.openInPlanner", { plant: name, bed: bed.name })}
                  actions={
                    <>
                      <IconButton
                        icon={Sprout}
                        tone="brand"
                        label={t("dashboard.plannedWeek.promote", { plant: name })}
                        onClick={() => void promote(plan.gardenId, bed.id, planting).then((ok) => { if (ok) done(); })}
                      />
                      <IconButton icon={CalendarClock} label={t("dashboard.plannedWeek.postpone", { plant: name })} onClick={() => { postpone(plan.gardenId, bed.id, planting); done(); }} />
                      <IconButton icon={CircleSlash} label={t("dashboard.plannedWeek.skip", { plant: name })} onClick={() => { skip(plan.gardenId, bed.id, planting); done(); }} />
                    </>
                  }
                />
              );
            })}
          </ul>
        )}
      </section>
    </Card>
  );
});
