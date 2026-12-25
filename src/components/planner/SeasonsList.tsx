import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, CalendarDays, History, LayoutGrid } from "lucide-react";
import type { Garden, SeasonArchive } from "@/types/garden";
import { gardenSeasonsList, seasonMiddleMonth, type SeasonEntry } from "@/lib/lifecycle";
import { seasonOf, type OccupancyCtx } from "@/lib/occupancy";
import { useFormat } from "@/hooks/useFormat";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { usePlantName } from "@/hooks/usePlantName";
import { List, ListRow } from "@/components/ui/List";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { seasonOpeningMonth } from "./planTime";

interface Props {
  garden: Garden;
  archives: SeasonArchive[];
  ctx: OccupancyCtx;
  /** Opens a bed of the garden in the planner at `month` (a past month is read-only history). */
  onOpenBed: (bedId: string, month: Date) => void;
}

/**
 * The garden's seasons (design §4.4), replacing the archive list: one row per
 * season with history, plans or an archive. A row opens the season read-only:
 * its beds and crops, from the beds' history, plus the beds an older archive
 * still holds that never reached history (deleted beds). Live beds open in the
 * planner at that season's month.
 */
export const SeasonsList = memo(function SeasonsList({ garden, archives, ctx, onOpenBed }: Props) {
  const { t } = useTranslation();
  const gridCellSizeCm = useStore(useShallow((s) => s.gridCellSizeCm));
  const entries = useMemo(() => gardenSeasonsList(garden, archives, ctx, gridCellSizeCm), [garden, archives, ctx, gridCellSizeCm]);
  const [open, setOpen] = useState<number | null>(null);
  const current = seasonOf(ctx.today, ctx.locationLat);
  const shown = entries.find((e) => e.season === open) ?? null;

  if (entries.length === 0) return null;

  const badge = (season: number) => season === current
    ? <Badge tone="positive">{t("planner.plan.thisSeason")}</Badge>
    : season > current ? <Badge tone="info" icon={CalendarDays}>{t("season.planned")}</Badge> : undefined;

  return (
    <>
      <List header={t("season.seasons")}>
        {entries.map((e) => (
          <ListRow
            key={e.season}
            leading={<History size={18} aria-hidden="true" className="text-gray-500 dark:text-gray-400" />}
            title={t("season.current", { year: e.season })}
            badges={badge(e.season)}
            meta={[e.beds.length > 0 && t("season.beds", { count: e.beds.length }), e.plants > 0 && t("season.plants", { count: e.plants })]}
            onClick={() => setOpen(e.season)}
            clickLabel={t("season.openSeason", { year: e.season })}
          />
        ))}
      </List>
      {shown && (
        <SeasonDialog
          entry={shown}
          ctx={ctx}
          onClose={() => setOpen(null)}
          onOpenBed={(bedId, month) => { setOpen(null); onOpenBed(bedId, month); }}
        />
      )}
    </>
  );
});

function SeasonDialog({ entry, ctx, onClose, onOpenBed }: { entry: SeasonEntry; ctx: OccupancyCtx; onClose: () => void; onOpenBed: (bedId: string, month: Date) => void }) {
  const { t } = useTranslation();
  const { formatDate } = useFormat();
  const getPlantName = usePlantName();
  const month = seasonMiddleMonth(entry.season, ctx) ?? seasonOpeningMonth(entry.season, ctx);

  return (
    <Modal
      open
      size="lg"
      onClose={onClose}
      title={t("season.current", { year: entry.season })}
      description={entry.archivedAt ? t("season.archivedOn", { date: formatDate(entry.archivedAt, "short") }) : t("season.readOnly")}
      footer={<Button variant="secondary" onClick={onClose}>{t("common.close")}</Button>}
    >
      {entry.beds.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{t("season.emptySeason")}</p>
      ) : (
        <ul className="space-y-3">
          {entry.beds.map((bed) => {
            const bedName = bed.name || t("planner.bed");
            return (
            <li key={`${bed.fromArchive ? "a" : "h"}-${bed.bedId}`} className="rounded-lg border border-gray-200 p-3 dark:border-white/10">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-900 dark:text-gray-100">{bedName}</h3>
                {bed.fromArchive && <Badge tone="neutral" icon={Archive}>{t("season.fromArchive")}</Badge>}
                {bed.live && !bed.fromArchive && (
                  <Button size="sm" variant="secondary" onClick={() => onOpenBed(bed.bedId, month)} aria-label={t("season.openBedIn", { bed: bedName, month: formatDate(month, "monthYear") })}>
                    <LayoutGrid size={16} aria-hidden="true" />
                    {t("season.openBed")}
                  </Button>
                )}
              </div>
              {bed.fromArchive && !bed.live && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("season.bedGone")}</p>}
              <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5" aria-label={t("season.cropsIn", { bed: bedName })}>
                {bed.crops.map((crop) => (
                  <li key={crop.plantId} className="flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300">
                    <PlantIconDisplay plantId={crop.plantId} emoji={ctx.plantMap.get(crop.plantId)?.icon ?? ""} size={18} />
                    <span>{getPlantName(crop.plantId)}</span>
                    <span className="text-xs text-gray-500 tabular-nums dark:text-gray-400">{t("season.cells", { count: crop.cells })}</span>
                  </li>
                ))}
              </ul>
            </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
