import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, LocateFixed, Pencil, Trash2 } from "lucide-react";
import type { Bed } from "@/types/garden";
import type { SiteObject } from "@/types/site";
import { siteObjectName, siteObjectSize, type SiteCtx } from "@/lib/site";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { Menu } from "@/components/ui/Menu";
import { Button } from "@/components/ui/Button";
import { KIND_ICON, LIST_ORDER } from "./kinds";

interface Props {
  objects: SiteObject[];
  ctx: SiteCtx;
  unplaced: Bed[];
  onShow: (o: SiteObject) => void;
  onEdit: (o: SiteObject) => void;
  onRemove: (o: SiteObject) => void;
  onOpenPlanner: (bedId: string) => void;
  onPlace: (bedId: string) => void;
  placeDisabled: boolean;
}

/**
 * The map as a list (§8): every object grouped by kind, with the same
 * actions as on the plan (*Show on map*, *Edit*, *Open in planner*,
 * *Delete* or *Remove from map*), and the beds not on the map yet.
 * The text alternative for anyone who cannot use the canvas.
 */
export const SiteObjectList = memo(function SiteObjectList({ objects, ctx, unplaced, onShow, onEdit, onRemove, onOpenPlanner, onPlace, placeDisabled }: Props) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const plantName = usePlantName();
  const groups = useMemo(() => LIST_ORDER.map((kind) => ({
    kind,
    items: objects
      .filter((o) => o.kind === kind && (o.kind !== "bed" || ctx.beds.has(o.bedId)))
      .map((o) => ({ o, name: siteObjectName(o, ctx, t, plantName) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((g) => g.items.length > 0), [objects, ctx, t, plantName]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
      <div className="mx-auto max-w-3xl space-y-6">
        {groups.map(({ kind, items }) => {
          const Icon = KIND_ICON[kind];
          return (
            <section key={kind} aria-labelledby={`site-list-${kind}`}>
              <h2 id={`site-list-${kind}`} className="mb-2 flex items-center gap-2 text-sm font-semibold text-gray-700 dark:text-gray-300">
                <Icon size={16} aria-hidden="true" />
                {t(`site.kind.${kind}`)}
                <span className="font-normal text-gray-500 tabular-nums dark:text-gray-400">{fmt.formatNumber(items.length)}</span>
              </h2>
              <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white dark:divide-white/5 dark:border-white/10 dark:bg-gray-900">
                {items.map(({ o, name }) => {
                  const size = siteObjectSize(o, ctx, fmt);
                  return (
                    <li key={o.id} className="flex items-center gap-3 py-1 pr-1 pl-4">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{name}</p>
                        {size && <p className="text-xs text-gray-500 tabular-nums dark:text-gray-400">{size}</p>}
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => onShow(o)} aria-label={t("site.list.showOnMapNamed", { name })}>
                        <LocateFixed size={16} aria-hidden="true" />
                        <span className="hidden sm:inline">{t("site.list.showOnMap")}</span>
                      </Button>
                      <Menu
                        label={t("site.list.actions", { name })}
                        align="end"
                        items={[
                          { label: t("common.edit"), icon: Pencil, onSelect: () => onEdit(o) },
                          ...(o.kind === "bed" ? [{ label: t("site.inspector.openPlanner"), icon: ExternalLink, onSelect: () => onOpenPlanner(o.bedId) }] : []),
                          "separator" as const,
                          { label: o.kind === "bed" ? t("site.inspector.unplace") : t("common.delete"), icon: Trash2, danger: true, onSelect: () => onRemove(o) },
                        ]}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {unplaced.length > 0 && (
          <section aria-labelledby="site-list-unplaced">
            <h2 id="site-list-unplaced" className="mb-2 text-sm font-semibold text-gray-700 dark:text-gray-300">{t("site.list.unplaced")}</h2>
            <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white dark:divide-white/5 dark:border-white/10 dark:bg-gray-900">
              {unplaced.map((bed) => (
                <li key={bed.id} className="flex items-center gap-3 py-1 pr-1 pl-4">
                  <p className="min-w-0 flex-1 truncate text-sm text-gray-900 dark:text-gray-100">{bed.name}</p>
                  <Button size="sm" variant="ghost" onClick={() => onPlace(bed.id)} disabled={placeDisabled} aria-label={t("site.tray.placeNamed", { name: bed.name })}>
                    {t("site.tray.place")}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
});
