import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ArrowRight, CircleCheck, Info, Pin, TriangleAlert, type LucideIcon } from "lucide-react";
import type { Garden } from "@/types/garden";
import { familyColors, rotationGroups, type PlantFamily } from "@/data/plantFamilies";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import type { Tone } from "@/components/ui/tone";
import { usePlantName } from "@/hooks/usePlantName";
import { useIssueText } from "@/hooks/useIssueText";
import { seasonOf, type OccupancyCtx } from "@/lib/occupancy";
import { gardenRotation, type BedRotation, type RotationConflict, type RotationStatus, type SeasonFamilies } from "@/lib/rotation";
import { formatAt, seasonOpeningMonth } from "./planTime";

const GROUP_KEYS = ["heavy", "medium", "light", "improver"] as const;

const STATUS: Record<RotationStatus, { tone: Tone; icon: LucideIcon }> = {
  conflict: { tone: "warning", icon: TriangleAlert },
  advice: { tone: "info", icon: Info },
  onTrack: { tone: "positive", icon: CircleCheck },
  exempt: { tone: "neutral", icon: Pin },
};

interface Props {
  garden: Garden;
  /** Occupancy context of the garden (useOccupancyCtx): today, hemisphere, plants. */
  ctx: OccupancyCtx;
}

/**
 * Crop rotation for the active garden (design §3.2, PR 5): per bed the plant
 * families of last season, this season and the plans for next season, with an
 * on-track / conflict status from the rotation rules of lib/occupancy.ts.
 * Each conflict names the crops and their seasons; each bed links into the
 * planner at the next season.
 */
export const CropRotation = memo(function CropRotation({ garden, ctx }: Props) {
  const { t } = useTranslation();
  const beds = useMemo(() => gardenRotation(garden, ctx), [garden, ctx]);
  const current = seasonOf(ctx.today, ctx.locationLat);
  const nextMonth = useMemo(() => formatAt(seasonOpeningMonth(current + 1, ctx)), [current, ctx]);

  // Stable across renders, so the memoised rows only re-render when their bed changes.
  const family = useCallback((f: PlantFamily) => t(`planner.families.${f}`), [t]);
  const group = useCallback((i: number) => t(`planner.rotation.groups.${GROUP_KEYS[i]}`), [t]);

  if (beds.length === 0) return null;

  return (
    <Card>
      <CardHeader title={t("planner.rotation.title")} description={t("planner.rotation.description")} />

      {/* A read-only sequence: numbered steps on a flat tint (no borders, so nothing looks like a button), equal width. */}
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("planner.rotation.order")}</p>
      <ol className="mb-5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4" aria-label={t("planner.rotation.order")}>
        {rotationGroups.map((g, i) => (
          <li key={GROUP_KEYS[i]} className="flex items-start gap-2 rounded-lg bg-gray-50 px-3 py-2 dark:bg-white/5">
            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-white text-xs font-semibold text-gray-700 tabular-nums ring-1 ring-gray-200 dark:bg-gray-900 dark:text-gray-200 dark:ring-white/10" aria-hidden="true">
              {i + 1}
            </span>
            {/* Long compounds ("Nachtschattengewächse") must wrap inside the tile, never run past its edge. */}
            <span className="min-w-0 break-words hyphens-auto">
              <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{group(i)}</span>
              <span className="block text-xs text-gray-500 dark:text-gray-400">{g.families.map(family).join(", ")}</span>
            </span>
          </li>
        ))}
      </ol>

      <ul className="divide-y divide-gray-100 dark:divide-white/5" aria-label={t("planner.rotation.bedsLabel")}>
        {beds.map((r) => (
          <BedRotationRow key={r.bed.id} rotation={r} href={`/planner?bed=${encodeURIComponent(r.bed.id)}&at=${nextMonth}`} family={family} group={group} />
        ))}
      </ul>
    </Card>
  );
});

const BedRotationRow = memo(function BedRotationRow({ rotation, href, family, group }: {
  rotation: BedRotation;
  href: string;
  family: (f: PlantFamily) => string;
  group: (i: number) => string;
}) {
  const { t } = useTranslation();
  const { bed, last, current, next, fixed, hasPerennials, status, conflicts, recommended } = rotation;
  const { tone, icon } = STATUS[status];
  const bedName = bed.name || t("planner.bed");
  const headingId = `rotation-${bed.id}`;
  const planLabel = t("planner.rotation.planNext", { year: next.season });

  return (
    <li className="py-4 first:pt-0 last:pb-0" aria-labelledby={headingId} data-rotation-status={status}>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 id={headingId} className="min-w-0 break-words text-sm font-semibold text-gray-900 dark:text-gray-100">{bedName}</h3>
        <Badge tone={tone} icon={icon}>{t(`planner.rotation.status.${status}`)}</Badge>
        {/* The accessible name starts with the visible text (label in name); the bed name tells the links apart. */}
        <Link
          to={href}
          aria-label={`${planLabel} · ${bedName}`}
          className="ml-auto inline-flex min-h-11 items-center gap-1 text-sm font-medium text-garden-700 hover:underline pointer-fine:sm:min-h-0 dark:text-garden-300"
        >
          {planLabel}
          <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>

      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <SeasonColumn label={t("planner.rotation.lastSeason", { year: last.season })} data={last} empty={t("planner.rotation.nothingGrew")} family={family} group={group} />
        <SeasonColumn label={t("planner.rotation.thisSeason", { year: current.season })} data={current} empty={t("planner.rotation.nothingGrows")} family={family} group={group} />
        <SeasonColumn label={t("planner.rotation.nextSeason", { year: next.season })} data={next} empty={t("planner.rotation.nothingPlanned")} family={family} group={group} />
      </dl>

      {fixed ? (
        <p className="mt-3 text-xs text-gray-600 dark:text-gray-400">{t(`planner.rotation.fixed.${fixed}`)}</p>
      ) : recommended >= 0 && next.group !== recommended ? (
        <p className="mt-3 text-xs text-gray-600 dark:text-gray-400">
          {t("planner.rotation.recommended", { year: next.season })}{" "}
          <span className="font-medium text-gray-900 dark:text-gray-100">{group(recommended)}</span>
        </p>
      ) : null}
      {hasPerennials && !fixed && <p className="mt-2 text-xs text-gray-600 dark:text-gray-400">{t("planner.rotation.perennialNote")}</p>}

      {conflicts.length > 0 && (
        <ul className="mt-3 space-y-2" aria-label={t("planner.rotation.conflictsIn", { bed: bedName })}>
          {conflicts.map((c) => <ConflictLine key={`${c.issue.type}-${c.plantId}-${c.season}-${c.otherPlantId ?? ""}-${c.otherSeason ?? ""}`} conflict={c} />)}
        </ul>
      )}
    </li>
  );
});

function SeasonColumn({ label, data, empty, family, group }: {
  label: string;
  data: SeasonFamilies;
  empty: string;
  family: (f: PlantFamily) => string;
  group: (i: number) => string;
}) {
  const total = data.families.reduce((s, f) => s + f.cells, 0);
  return (
    <div className="min-w-0 rounded-lg bg-gray-50 px-3 py-2 dark:bg-white/5">
      <dt className="text-xs font-medium text-gray-600 dark:text-gray-400">{label}</dt>
      {data.families.length === 0 ? (
        <dd className="mt-1 text-xs text-gray-500 dark:text-gray-400">{empty}</dd>
      ) : (
        <dd className="mt-1">
          {data.group >= 0 && <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{group(data.group)}</span>}
          <span className="my-1.5 flex h-2 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
            {data.families.map(({ family: f, cells }) => (
              <span key={f} className="h-full first:rounded-l-full last:rounded-r-full dark:opacity-85" style={{ width: `${(cells / total) * 100}%`, backgroundColor: familyColors[f] }} />
            ))}
          </span>
          <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-600 dark:text-gray-400">
            {data.families.map(({ family: f, cells }) => (
              <span key={f} className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: familyColors[f] }} aria-hidden="true" />
                {family(f)} <span className="tabular-nums text-gray-500 dark:text-gray-400">{cells}</span>
              </span>
            ))}
          </span>
        </dd>
      )}
    </div>
  );
}

function ConflictLine({ conflict }: { conflict: RotationConflict }) {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const issueText = useIssueText();
  const { issue, plantId, season, otherPlantId, otherSeason, done } = conflict;
  const warning = issue.severity === "warning";
  const pair = otherPlantId !== undefined && otherSeason !== undefined
    ? t("planner.rotation.pair", { plant: getPlantName(plantId), season, other: getPlantName(otherPlantId), otherSeason })
    : t("planner.rotation.single", { plant: getPlantName(plantId), season });
  return (
    <li className="flex gap-2 text-xs">
      {warning
        ? <TriangleAlert size={14} aria-hidden="true" className="mt-px shrink-0 text-warning" />
        : <Info size={14} aria-hidden="true" className="mt-px shrink-0 text-info" />}
      <span className="min-w-0">
        <span className="block font-medium text-gray-900 dark:text-gray-100">{pair}</span>
        <span className={`block ${warning ? "text-warning" : "text-gray-600 dark:text-gray-300"}`}>{issueText(issue)}</span>
        {done && <span className="block text-gray-500 dark:text-gray-400">{t("planner.rotation.alreadyHappened")}</span>}
      </span>
    </li>
  );
}
