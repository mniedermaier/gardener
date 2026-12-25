import { memo } from "react";
import { useTranslation } from "react-i18next";
import { format, startOfDay } from "date-fns";
import { Sparkles } from "lucide-react";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import type { Bed } from "@/types/garden";
import { GUILDS, type PlantGuild } from "@/data/guilds";
import { usePlantMap } from "@/hooks/usePlants";
import { useGuardUndo } from "@/hooks/useUndo";
import { useOccupancyCtx } from "@/hooks/useOccupancyCtx";
import { suggestPlannedDate } from "@/lib/occupancy";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { useToast } from "@/components/ui/Toast";

interface Props {
  gardenId: string;
  bedId: string;
  bedWidth: number;
  bedHeight: number;
  /** The bed at the viewed month (bedAt): its free cells take the guild. Absent = Now. */
  view?: Bed;
  /** The viewed month: the guild is planned there instead of planted. */
  planMonth?: Date | null;
}

/**
 * Ready-made plant communities for an empty bed — one tap fills a corner (or plans it in a month view).
 * The section is its own container: beside the bed grid on a laptop it is only ~320 px wide, so the
 * cards go two-up by the section's width (not the window's) and their text always wraps whole.
 */
export const GuildPicker = memo(function GuildPicker({ gardenId, bedId, bedWidth, bedHeight, view, planMonth }: Props) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const guardUndo = useGuardUndo();
  const plantMap = usePlantMap();
  const createdAt = useStore((s) => s.gardens.find((g) => g.id === gardenId)?.createdAt);
  const ctx = useOccupancyCtx(createdAt);
  const { setCell, setBedPlantings, addPlanting } = useStore(useShallow((s) => ({ setCell: s.setCell, setBedPlantings: s.setBedPlantings, addPlanting: s.addPlanting })));

  const storedBed = () => useStore.getState().gardens.find((g) => g.id === gardenId)?.beds.find((b) => b.id === bedId);

  const applyGuild = (guild: PlantGuild) => {
    const bed = storedBed();
    if (!bed) return;
    // Undo puts the plantings back as they were (snapshot, design §4.5).
    const before = bed.plantings;
    const inBed = guild.plants.filter((p) => p.offsetX < bedWidth && p.offsetY < bedHeight);
    let placed = 0;
    // Only free cells: never over a growing crop (Now) or what stands there that month, nor on paths.
    const taken = new Set((planMonth ? view ?? bed : bed).cells.map((c) => `${c.cellX}-${c.cellY}`));
    const paths = new Set(bed.paths ?? []);
    const free = (p: { offsetX: number; offsetY: number }) => !taken.has(`${p.offsetX}-${p.offsetY}`) && !paths.has(`${p.offsetX}-${p.offsetY}`);
    if (planMonth) {
      // A month view: plans on the cells that are free that month, one block per crop.
      const byPlant = new Map<string, string[]>();
      for (const p of inBed) {
        const key = `${p.offsetX}-${p.offsetY}`;
        if (!free(p)) continue;
        byPlant.set(p.plantId, [...(byPlant.get(p.plantId) ?? []), key]);
      }
      const today = format(startOfDay(ctx.today), "yyyy-MM-dd");
      for (const [plantId, keys] of byPlant) {
        let date = suggestPlannedDate(bed, plantId, keys, planMonth, ctx);
        if (date < today) date = today;
        if (addPlanting(gardenId, bedId, { plantId, cells: keys, plannedDate: date })) placed += keys.length;
      }
    } else {
      const targets = inBed.filter(free);
      for (const p of targets) setCell(gardenId, bedId, { cellX: p.offsetX, cellY: p.offsetY, plantId: p.plantId });
      const after = storedBed()?.cells ?? [];
      placed = targets.filter((p) => after.some((c) => c.cellX === p.offsetX && c.cellY === p.offsetY && c.plantId === p.plantId)).length;
    }
    if (placed === 0) {
      toast(t("guilds.noFreeCells"), "info");
      return;
    }
    toast(planMonth ? t("planner.plan.guildPlanned", { count: placed }) : t("planner.autoFillDone", { count: placed }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(() => setBedPlantings(gardenId, bedId, before)) },
    });
  };

  const availableGuilds = GUILDS.filter((g) => g.minWidth <= bedWidth && g.minHeight <= bedHeight);
  if (availableGuilds.length === 0) return null;

  return (
    <section aria-labelledby={`guilds-${bedId}`} className="@container">
      <h3 id={`guilds-${bedId}`} className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
        <Sparkles size={16} aria-hidden="true" className="text-garden-600 dark:text-garden-300" />
        {t("guilds.title")}
      </h3>
      <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">{t("guilds.hint")}</p>
      <ul className="grid gap-2 @xl:grid-cols-2">
        {availableGuilds.map((guild) => {
          const ids = [...new Set(guild.plants.map((p) => p.plantId))].slice(0, 4);
          return (
            <li key={guild.id}>
              <button
                type="button"
                onClick={() => applyGuild(guild)}
                className="flex min-h-14 w-full items-start gap-3 rounded-lg border border-gray-200 bg-white p-3 text-left transition-colors hover:border-garden-400 hover:bg-garden-50 dark:border-white/10 dark:bg-white/[0.03] dark:hover:border-garden-500/50 dark:hover:bg-garden-500/10"
              >
                <span className="flex shrink-0 -space-x-1.5 pt-0.5" aria-hidden="true">
                  {ids.map((id) => {
                    const p = plantMap.get(id);
                    return p ? (
                      <span key={id} className="flex size-7 items-center justify-center rounded-full bg-white ring-2 ring-white dark:bg-gray-800 dark:ring-gray-900">
                        <PlantIconDisplay plantId={id} emoji={p.icon} size={18} />
                      </span>
                    ) : null;
                  })}
                </span>
                <span className="min-w-0 flex-1 break-words">
                  <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{t(guild.nameKey)}</span>
                  <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">{t(guild.descriptionKey)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
});
