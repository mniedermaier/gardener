import { memo } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import type { Bed } from "@/types/garden";
import { Button } from "@/components/ui/Button";

interface Props {
  beds: Bed[];
  onPlace: (bedId: string) => void;
  onPlaceAll: () => void;
  disabled: boolean;
}

/**
 * Beds of the garden that have no place on the map yet (created in the
 * planner, or imported): a strip above the map; a tap on a bed places it at
 * the centre of the view, *Place all* lays them out with autoLayoutBeds (§7.1).
 */
export const UnplacedBedsTray = memo(function UnplacedBedsTray({ beds, onPlace, onPlaceAll, disabled }: Props) {
  const { t } = useTranslation();
  if (beds.length === 0) return null;
  const title = t("site.tray.count", { count: beds.length });
  // One row, scrolling sideways: the map keeps its height on a phone.
  return (
    <section aria-label={title} className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-gray-200 bg-white px-3 py-1 dark:border-white/10 dark:bg-gray-900">
      <h2 className="shrink-0 text-sm font-medium whitespace-nowrap text-gray-700 dark:text-gray-300">{title}</h2>
      <ul className="flex shrink-0 items-center gap-1">
        {beds.map((bed) => (
          <li key={bed.id}>
            <Button size="sm" variant="secondary" onClick={() => onPlace(bed.id)} disabled={disabled} aria-label={t("site.tray.placeNamed", { name: bed.name })}>
              <Plus size={16} aria-hidden="true" />
              <span className="max-w-32 truncate">{bed.name}</span>
            </Button>
          </li>
        ))}
      </ul>
      {beds.length > 1 && <Button size="sm" variant="ghost" className="shrink-0" onClick={onPlaceAll} disabled={disabled}>{t("site.tray.placeAll")}</Button>}
    </section>
  );
});
