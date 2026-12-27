import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Printer, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { useFormat } from "@/hooks/useFormat";
import type { Bed, Garden, Planting } from "@/types/garden";
import { bedCellCm, bedLayout, squareFootprintMarks } from "@/lib/plantCounts";
import { SquareFootprintOutline, TrellisMark } from "./SquareBedMarks";
import { cropLabel } from "@/hooks/usePlantName";
import { freeIntercrops } from "@/lib/freeBeds";
import { FreeBedPicture } from "./FreeBedPicture";
import type { Plant } from "@/types/plant";
import { useToday } from "@/hooks/useToday";

/** Room for a free bed on the page, px, and its largest scale in px per cm (a classic 30 cm cell prints at 48 px). */
const PRINT_WIDTH = 640;
const PRINT_HEIGHT = 800;
const PRINT_SCALE = 1.6;

interface PrintBedLayoutProps {
  garden: Garden;
  /** The viewed month (the beds are bedAt views of it); null = Now. */
  month?: Date | null;
  plants: Plant[];
  gridCellSizeCm: number;
  getPlantName: (id: string) => string;
  /** Free beds: the intercrops standing in the viewed month (absent: the growing ones), drawn as outlines. */
  intercropsOf?: (bed: Bed) => readonly Planting[] | undefined;
}

export function PrintBedLayout({ garden, month = null, plants, gridCellSizeCm, getPlantName, intercropsOf }: PrintBedLayoutProps) {
  const now = useToday();
  const { t } = useTranslation();
  const { formatDate, formatDimensions } = useFormat();

  const plantMap = useMemo(() => {
    const map = new Map<string, Plant>();
    for (const p of plants) map.set(p.id, p);
    return map;
  }, [plants]);

  const today = formatDate(now, "long");

  return (
    <>
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #print-bed-layout, #print-bed-layout * { visibility: visible !important; }
          #print-bed-layout {
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 100% !important;
            background: white !important;
            color: black !important;
            padding: 16px !important;
          }
          .no-print { display: none !important; }
        }
      `}</style>
      <div id="print-bed-layout">
        {/* Header controls - hidden when printing */}
        <div className="no-print mb-4 flex items-center gap-3">
          <Button onClick={() => window.print()} size="sm">
            <Printer size={16} aria-hidden="true" />
            {t("planner.print")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              // Dispatch a custom event so the parent can close us
              window.dispatchEvent(new CustomEvent("close-print-view"));
            }}
          >
            <X size={16} aria-hidden="true" />
            {t("common.close")}
          </Button>
        </div>

        {/* Print header */}
        <div className="mb-6 border-b border-gray-300 pb-3 print:border-black">
          <h1 className="text-2xl font-bold text-gray-900 print:text-black">
            {garden.name} — {t("planner.printTitle")}
          </h1>
          <p className="mt-1 text-sm text-gray-500 print:text-gray-700">
            {[t("season.current", { year: garden.season }), month ? t("planner.plan.printMonth", { month: formatDate(month, "monthYear") }) : null, today].filter(Boolean).join(" · ")}
          </p>
        </div>

        {/* Beds */}
        <div className="space-y-8">
          {garden.beds.map((bed) => {
            const cellCm = bedCellCm(bed, gridCellSizeCm);
            const widthCm = bed.width * cellCm;
            const heightCm = bed.height * cellCm;
            const pathSet = new Set(bed.paths ?? []);

            // Collect unique plants in this bed
            const bedPlantIds = new Set<string>();
            for (const cell of bed.cells) bedPlantIds.add(cell.plantId);
            const free = bedLayout(bed) === "free";
            const footprints = squareFootprintMarks(bed);
            const trellis = bedLayout(bed) === "squares" ? bed.trellis?.edge : undefined;
            const shownIntercrops = free ? intercropsOf?.(bed) : undefined;
            // Free beds draw their intercrops (design intercropping §8.2): their crops get a legend line of their own.
            const icPlantIds = new Set(free ? freeIntercrops(bed, shownIntercrops).map((g) => g.plantId) : []);

            // Build cell lookup
            const cellMap = new Map<string, string>();
            for (const cell of bed.cells) {
              cellMap.set(`${cell.cellX}-${cell.cellY}`, cell.plantId);
            }

            return (
              <div key={bed.id} className="break-inside-avoid">
                <h2 className="mb-2 text-lg font-semibold text-gray-800 print:text-black">
                  {bed.name}
                  <span className="ml-2 text-sm font-normal text-gray-500 print:text-gray-700">
                    {formatDimensions(widthCm, heightCm)}
                  </span>
                </h2>

                {/* Free beds to scale, one shape per planting; the others as their grid */}
                {free ? (
                  <FreeBedPicture
                    bed={bed}
                    intercrops={shownIntercrops}
                    cellCm={cellCm}
                    scale={Math.min(PRINT_WIDTH / widthCm, PRINT_HEIGHT / heightCm, PRINT_SCALE)}
                    plantMap={plantMap}
                    namesOf={(g) => [cropLabel(getPlantName(g.plantId), g.variety), getPlantName(g.plantId)]}
                    className="max-w-full"
                  />
                ) : (
                  <div
                    className="relative inline-block border border-gray-400 print:border-black"
                    style={{ lineHeight: 0 }}
                  >
                    {Array.from({ length: bed.height }, (_, y) => (
                      <div key={y} className="flex" style={{ lineHeight: "normal" }}>
                        {Array.from({ length: bed.width }, (_, x) => {
                          const key = `${x}-${y}`;
                          const isPath = pathSet.has(key);
                          const plantId = cellMap.get(key);
                          const plant = plantId ? plantMap.get(plantId) : undefined;
                          const footprint = footprints.get(key);

                          return (
                            <div
                              key={key}
                              className={`relative flex flex-col items-center justify-center border border-gray-200 text-center print:border-gray-400 ${
                                isPath
                                  ? "bg-gray-300 print:bg-gray-300"
                                  : plant
                                    ? "bg-white print:bg-white"
                                    : "bg-gray-50 print:bg-white"
                              }`}
                              style={{ width: 48, height: 48 }}
                            >
                              {footprint && <SquareFootprintOutline mark={footprint} />}
                              {isPath ? (
                                <span className="text-[11px] text-gray-500" aria-label={t("planner.path")}>{"///"}</span>
                              ) : plant && (!footprint || footprint.anchor) ? (
                                <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={28} />
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                    {trellis && <TrellisMark edge={trellis} />}
                  </div>
                )}

                {/* Legend */}
                {(bedPlantIds.size > 0 || icPlantIds.size > 0) && (
                  <div className="mt-2">
                    <p className="mb-1 text-xs font-semibold text-gray-600 print:text-black">
                      {t("planner.legend")}:
                    </p>
                    <div className="flex flex-wrap gap-3">
                      {Array.from(bedPlantIds).map((pid) => {
                        const p = plantMap.get(pid);
                        if (!p) return null;
                        return (
                          <span
                            key={pid}
                            className="inline-flex items-center gap-1 text-xs text-gray-700 print:text-black"
                          >
                            <PlantIconDisplay plantId={pid} emoji={p.icon} size={16} />
                            {getPlantName(pid)}
                          </span>
                        );
                      })}
                    </div>
                    {icPlantIds.size > 0 && (
                      <div className="mt-1 flex flex-wrap items-center gap-3" data-print-intercrops>
                        <span className="text-xs font-semibold text-gray-600 print:text-black">{t("planner.intercrop.cropListTitle")}:</span>
                        {Array.from(icPlantIds).map((pid) => {
                          const p = plantMap.get(pid);
                          if (!p) return null;
                          return (
                            <span key={pid} className="inline-flex items-center gap-1 text-xs text-gray-700 print:text-black">
                              <PlantIconDisplay plantId={pid} emoji={p.icon} size={16} />
                              {getPlantName(pid)}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
