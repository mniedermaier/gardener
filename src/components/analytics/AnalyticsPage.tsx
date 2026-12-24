import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useNavigate } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import { Apple, BarChart3, TrendingDown, TrendingUp, Minus } from "lucide-react";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { usePlantMap } from "@/hooks/usePlants";
import { useGardenAnalytics } from "@/hooks/useGardenAnalytics";
import { useToday } from "@/hooks/useToday";
import { ADHERENCE_TOLERANCE_DAYS, type BedStats, type CropStats, type Ranking, type SeasonAnalytics, type YieldFigures } from "@/lib/analytics";
import type { Formatter } from "@/lib/format";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card, CardHeader } from "@/components/ui/Card";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { CompareBars, HowCalculated, KeyFigures, MonthStrip } from "@/components/ui/charts";

/** Below this the rest of a kg is noise from rounding (a gram). */
const EPS_KG = 0.0005;

/**
 * Season review (design docs/design/seasonal-planning.md §6.3): planned
 * against recorded harvests per crop and bed, bed use per month, plan
 * adherence and a productivity ranking across seasons. A tab of the
 * self-sufficiency section ("Analysis" group). All figures come from
 * lib/analytics.ts through useGardenAnalytics; this page only lays them out.
 */
export function AnalyticsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { gardens, activeGardenId } = useStore(useShallow((s) => ({ gardens: s.gardens, activeGardenId: s.activeGardenId })));
  const [gardenChoice, setGardenChoice] = useState<string | null>(null);
  const garden = gardens.find((g) => g.id === gardenChoice) ?? gardens.find((g) => g.id === activeGardenId) ?? gardens[0];
  const analytics = useGardenAnalytics(garden);
  const [seasonChoice, setSeasonChoice] = useState<number | null>(null);

  const seasons = analytics?.seasons ?? [];
  const current = analytics?.currentSeason ?? 0;
  // Today's season when it has anything, else the latest one before it, else the earliest planned one.
  const fallback = seasons.includes(current) ? current : (seasons.find((s) => s < current) ?? seasons[seasons.length - 1]);
  const season = seasonChoice !== null && seasons.includes(seasonChoice) ? seasonChoice : fallback;
  const data = analytics && season !== undefined ? analytics.season(season) : null;

  const header = (
    <PageHeader
      title={t("analytics.title")}
      description={t("analytics.subtitle")}
      actions={seasons.length > 0 || gardens.length > 1 ? (
        <div className="flex w-full flex-wrap items-end gap-3 sm:w-auto">
          {gardens.length > 1 && (
            <Select
              label={t("analytics.garden")}
              value={garden?.id ?? ""}
              onChange={(e) => setGardenChoice(e.target.value)}
              options={gardens.map((g) => ({ value: g.id, label: g.name }))}
              wrapperClassName="min-w-40 flex-1 sm:flex-none"
            />
          )}
          {seasons.length > 0 && (
            <Select
              label={t("analytics.season")}
              value={season !== undefined ? String(season) : ""}
              onChange={(e) => setSeasonChoice(Number(e.target.value))}
              options={seasons.map((s) => ({ value: String(s), label: t("season.current", { year: s }) }))}
              wrapperClassName="min-w-40 flex-1 sm:flex-none"
            />
          )}
        </div>
      ) : undefined}
    />
  );

  if (!analytics || !data) {
    return (
      <div>
        {header}
        <Card>
          <EmptyState
            icon={BarChart3}
            title={t("analytics.emptyTitle")}
            description={t("analytics.emptyText")}
            action={<Button onClick={() => navigate("/planner")}>{t("sufficiency.toPlanner")}</Button>}
          />
        </Card>
      </div>
    );
  }

  return (
    <div>
      {header}
      <div className="space-y-6">
        <SeasonFigures data={data} />
        <div className="grid gap-6 lg:grid-cols-2">
          <YieldCard kind="crop" data={data} />
          <YieldCard kind="bed" data={data} />
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          <BedUseCard data={data} current={current} />
          <AdherenceCard data={data} />
        </div>
        <RankingCard ranking={analytics.ranking()} />
      </div>
    </div>
  );
}

// --- key figures ---------------------------------------------------------------------------

const SeasonFigures = memo(function SeasonFigures({ data }: { data: SeasonAnalytics }) {
  const { t } = useTranslation();
  const f = useFormat();
  const { totals, adherence } = data;
  const kg = (v: number) => f.formatWeight(v * 1000);
  const share = totals.plannedKg > EPS_KG ? totals.actualKg / totals.plannedKg : null;
  const planted = adherence.onTime + adherence.early + adherence.late;
  return (
    <div>
      <KeyFigures
        hero={{
          label: t("analytics.recordedIn", { year: data.season }),
          value: kg(totals.actualKg),
          icon: Apple,
          tone: "brand",
          hint: data.inProgress
            ? t("analytics.running")
            : share !== null ? t("analytics.ofForecast", { percent: f.formatPercent(share) }) : t("analytics.noForecast"),
          visual: <CompareBars rows={[
            { label: t("metrics.forecast"), value: totals.plannedKg, display: kg(totals.plannedKg), color: "muted" },
            { label: t("metrics.actual"), value: totals.actualKg, display: kg(totals.actualKg), color: "brand" },
          ]} />,
          visualPlacement: "below",
        }}
        items={[
          {
            label: t("analytics.perArea"),
            value: totals.actualKgPerM2 !== null ? f.formatPerArea("kg", totals.actualKgPerM2) : "–",
            hint: totals.plannedKgPerM2 !== null ? t("analytics.forecastValue", { value: f.formatPerArea("kg", totals.plannedKgPerM2) }) : t("analytics.noArea"),
          },
          { label: t("analytics.bedUse"), value: f.formatPercent(data.bedUseRatio), hint: t("analytics.bedUseHint") },
          {
            label: t("analytics.onTime"),
            value: planted > 0 ? t("analytics.ofPlanted", { done: f.formatNumber(adherence.onTime), count: planted }) : "–",
            hint: planted > 0 ? t("analytics.toleranceHint", { count: ADHERENCE_TOLERANCE_DAYS }) : t("analytics.noPlantedPlans"),
          },
        ]}
      />
      <Notes data={data} />
      <HowCalculated className="mt-1">
        <p>{t("analytics.howActual")}</p>
        <p>{t("analytics.howForecast")}</p>
        <p>{t("analytics.howPerArea")}</p>
        <p>{t("analytics.howSeason")}</p>
      </HowCalculated>
    </div>
  );
});

/** What the figures leave out, as text: unlinked harvests, entries without weight, deleted beds. */
function Notes({ data }: { data: SeasonAnalytics }) {
  const { t } = useTranslation();
  const f = useFormat();
  const notes = [
    data.unattributedKg > EPS_KG && t("analytics.unattributed", { weight: f.formatWeight(data.unattributedKg * 1000) }),
    data.otherBedsKg > EPS_KG && t("analytics.otherBeds", { weight: f.formatWeight(data.otherBedsKg * 1000) }),
    data.withoutWeight > 0 && t("analytics.withoutWeight", { count: data.withoutWeight }),
  ].filter((n): n is string => typeof n === "string");
  if (notes.length === 0) return null;
  return (
    <ul className="mt-2 space-y-0.5 text-xs text-gray-500 dark:text-gray-400" data-analytics-notes>
      {notes.map((n) => <li key={n}>{n}</li>)}
    </ul>
  );
}

// --- planned vs actual per crop / bed --------------------------------------------------------------

function perAreaLine(t: TFunction, f: Formatter, row: YieldFigures): string {
  if (row.areaM2 <= 0) return t("analytics.noArea");
  return t("analytics.perAreaLine", {
    actual: row.actualKgPerM2 !== null ? f.formatPerArea("kg", row.actualKgPerM2) : "–",
    forecast: row.plannedKgPerM2 !== null ? f.formatPerArea("kg", row.plannedKgPerM2) : "–",
  });
}

const YieldCard = memo(function YieldCard({ kind, data }: { kind: "crop" | "bed"; data: SeasonAnalytics }) {
  const { t } = useTranslation();
  const f = useFormat();
  const navigate = useNavigate();
  const plantName = usePlantName();
  const plantMap = usePlantMap();
  const rows: Array<CropStats | BedStats> = kind === "crop" ? data.crops : data.beds;
  const kg = (v: number) => f.formatWeight(v * 1000);
  const noHarvests = data.totals.harvests === 0;
  const title = t(kind === "crop" ? "analytics.byCropTitle" : "analytics.byBedTitle");

  return (
    <Card>
      <CardHeader title={title} description={t("analytics.byDesc")} />
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{t("analytics.nothingPlanted")}</p>
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-white/5" aria-label={title}>
          {rows.map((row) => {
            const name = "plantId" in row ? plantName(row.plantId) : row.name || t("planner.bed");
            return (
              <li key={"plantId" in row ? row.plantId : row.bedId} className="py-3 first:pt-0 last:pb-0">
                <div className="mb-1.5 flex items-center gap-2">
                  {"plantId" in row && <PlantIconDisplay plantId={row.plantId} emoji={plantMap.get(row.plantId)?.icon ?? ""} size={20} />}
                  <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-gray-900 dark:text-gray-100">{name}</h3>
                  <span className="text-xs text-gray-500 dark:text-gray-400">{t("analytics.harvestCount", { count: row.harvests })}</span>
                </div>
                <CompareBars rows={[
                  { label: t("metrics.forecast"), value: row.plannedKg, display: kg(row.plannedKg), color: "muted" },
                  { label: t("metrics.actual"), value: row.actualKg, display: kg(row.actualKg), color: "brand" },
                ]} />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{perAreaLine(t, f, row)}</p>
              </li>
            );
          })}
        </ul>
      )}
      {noHarvests && rows.length > 0 && kind === "crop" && (
        <EmptyState
          compact
          className="mt-3"
          icon={Apple}
          title={t("analytics.noHarvestsTitle")}
          description={t("analytics.noHarvestsText")}
          action={<Button onClick={() => navigate("/harvest", { state: { openAdd: true } })}>{t("harvest.add")}</Button>}
        />
      )}
    </Card>
  );
});

// --- bed use ---------------------------------------------------------------------------------------

const BedUseCard = memo(function BedUseCard({ data, current }: { data: SeasonAnalytics; current: number }) {
  const { t } = useTranslation();
  const f = useFormat();
  const now = useToday();
  const { labels, names, todayIndex } = useMemo(() => {
    const months = data.bedUse.map((m) => new Date(m.year, m.month, 1));
    const long = new Intl.DateTimeFormat(f.locale, { month: "long", year: "numeric" });
    return {
      labels: months.map((d) => f.formatDate(d, "month")),
      // Months that have not begun count plans only: the accessible table says so.
      names: months.map((d) => (d > now ? t("analytics.plannedMonth", { month: long.format(d) }) : long.format(d))),
      todayIndex: data.season === current ? data.bedUse.findIndex((m) => m.year === now.getFullYear() && m.month === now.getMonth()) : -1,
    };
  }, [data, current, f, now, t]);
  const caption = t("analytics.bedUseCaption", { year: data.season, percent: f.formatPercent(data.bedUseRatio) });
  const usable = data.bedUse.some((m) => m.usable > 0);
  return (
    <Card>
      <CardHeader title={t("analytics.bedUseTitle")} description={t("analytics.bedUseDesc")} />
      {usable ? (
        <MonthStrip
          values={data.bedUse.map((m) => m.ratio)}
          monthLabels={labels}
          monthNames={names}
          formatValue={(r) => f.formatPercent(r)}
          current={todayIndex >= 0 ? todayIndex : undefined}
          currentLabel={todayIndex >= 0 ? t("charts.today") : undefined}
          threshold={0.5}
          caption={caption}
        />
      ) : (
        <p className="text-sm text-gray-500 dark:text-gray-400">{t("analytics.noBeds")}</p>
      )}
      <HowCalculated className="mt-2">
        <p>{t("analytics.howBedUse")}</p>
      </HowCalculated>
    </Card>
  );
});

// --- plan adherence ----------------------------------------------------------------------------------

const AdherenceCard = memo(function AdherenceCard({ data }: { data: SeasonAnalytics }) {
  const { t } = useTranslation();
  const f = useFormat();
  const a = data.adherence;
  const rows: Array<[string, number]> = [
    [t("analytics.adherence.onTime", { count: ADHERENCE_TOLERANCE_DAYS }), a.onTime],
    [t("analytics.adherence.early"), a.early],
    [t("analytics.adherence.late"), a.late],
    [t("analytics.adherence.skipped"), a.skipped],
    [t("analytics.adherence.overdue"), a.overdue],
    [t("analytics.adherence.open"), a.open],
  ];
  const delay = a.meanDelayDays === null ? null : Math.round(a.meanDelayDays);
  return (
    <Card>
      <CardHeader title={t("analytics.adherenceTitle")} description={t("analytics.adherenceDesc")} />
      {a.plans === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{t("analytics.noPlans")}</p>
      ) : (
        <>
          <p className="mb-3 text-sm text-gray-700 dark:text-gray-300">{t("analytics.plansCount", { count: a.plans })}</p>
          <dl className="divide-y divide-gray-100 text-sm dark:divide-white/5">
            {rows.filter(([, n]) => n > 0).map(([label, n]) => (
              <div key={label} className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-gray-600 dark:text-gray-400">{label}</dt>
                <dd className="font-medium tabular-nums text-gray-900 dark:text-gray-100">{f.formatNumber(n)}</dd>
              </div>
            ))}
          </dl>
          {delay !== null && (
            <p className="mt-3 text-sm text-gray-700 dark:text-gray-300">
              {delay === 0 ? t("analytics.meanOnDay") : delay > 0 ? t("analytics.meanLate", { count: delay }) : t("analytics.meanEarly", { count: -delay })}
            </p>
          )}
        </>
      )}
      {a.unplanned > 0 && <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t("analytics.unplanned", { count: a.unplanned })}</p>}
      <HowCalculated className="mt-2">
        <p>{t("analytics.howAdherence", { count: ADHERENCE_TOLERANCE_DAYS })}</p>
      </HowCalculated>
    </Card>
  );
});

// --- ranking -------------------------------------------------------------------------------------------

const RankingCard = memo(function RankingCard({ ranking }: { ranking: Ranking }) {
  const { t } = useTranslation();
  const f = useFormat();
  const plantName = usePlantName();
  const plantMap = usePlantMap();
  const rate = (v: number) => f.formatPerArea("kg", v);
  return (
    <Card>
      <CardHeader title={t("analytics.rankingTitle")} description={t("analytics.rankingDesc")} />
      {!ranking.enoughSeasons || ranking.rows.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-gray-300" data-ranking-empty>
          {!ranking.enoughSeasons ? t("analytics.rankingNeedMore", { count: ranking.seasons.length }) : t("analytics.rankingNoCrop")}
        </p>
      ) : (
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <table className="w-full min-w-[34rem] text-sm">
            <caption className="sr-only">{t("analytics.rankingCaption")}</caption>
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 dark:border-white/10 dark:text-gray-400">
                <th scope="col" className="py-2 pr-3 font-medium">{t("analytics.col.rank")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("analytics.col.crop")}</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">{t("analytics.col.mean")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("analytics.col.best")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("analytics.col.latest")}</th>
                <th scope="col" className="py-2 text-right font-medium">{t("analytics.col.seasons")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-white/5">
              {ranking.rows.map((row, i) => {
                // The running season is shown apart ("so far") and never takes part in the change.
                const finished = row.seasons.filter((x) => !x.running);
                const lastDone = finished[finished.length - 1];
                const running = row.seasons.find((x) => x.running);
                const change = row.change;
                const dir = change === null ? null : Math.abs(change) < 0.005 ? "flat" : change > 0 ? "up" : "down";
                const Icon = dir === "up" ? TrendingUp : dir === "down" ? TrendingDown : Minus;
                return (
                  <tr key={row.plantId}>
                    <td className="py-2 pr-3 tabular-nums text-gray-500 dark:text-gray-400">{f.formatNumber(i + 1)}</td>
                    <th scope="row" className="py-2 pr-3 text-left font-medium text-gray-900 dark:text-gray-100">
                      <span className="flex items-center gap-2">
                        <PlantIconDisplay plantId={row.plantId} emoji={plantMap.get(row.plantId)?.icon ?? ""} size={20} />
                        {plantName(row.plantId)}
                      </span>
                    </th>
                    <td className="py-2 pr-3 text-right tabular-nums text-gray-900 dark:text-gray-100">{rate(row.meanKgPerM2)}</td>
                    <td className="py-2 pr-3 tabular-nums text-gray-700 dark:text-gray-300">{t("analytics.bestValue", { year: row.best.season, value: rate(row.best.kgPerM2) })}</td>
                    <td className="py-2 pr-3">
                      {lastDone && (
                        <span className="flex flex-wrap items-center gap-1.5 tabular-nums text-gray-700 dark:text-gray-300">
                          {t("analytics.bestValue", { year: lastDone.season, value: rate(lastDone.kgPerM2) })}
                          {dir !== null && change !== null && (
                            <Badge tone="neutral" icon={Icon}>
                              {dir === "flat" ? t("analytics.changeFlat") : t(dir === "up" ? "analytics.changeUp" : "analytics.changeDown", { value: rate(Math.abs(change)) })}
                            </Badge>
                          )}
                        </span>
                      )}
                      {running && (
                        <span className="block text-xs tabular-nums text-gray-500 dark:text-gray-400">{t("analytics.soFar", { year: running.season, value: rate(running.kgPerM2) })}</span>
                      )}
                    </td>
                    <td className="py-2 text-right tabular-nums text-gray-700 dark:text-gray-300">{f.formatNumber(row.seasons.length)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {ranking.enoughSeasons && ranking.single.length > 0 && (
        <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">{t("analytics.singleSeason", { plants: ranking.single.map(plantName).join(", ") })}</p>
      )}
      <HowCalculated className="mt-2">
        <p>{t("analytics.howRanking")}</p>
      </HowCalculated>
    </Card>
  );
});
