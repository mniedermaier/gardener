import { memo, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ArrowLeft, CalendarDays, Copy, Eraser, Footprints, Pencil, Trash2, Wand2, ZoomIn, ZoomOut, Check, MousePointerClick, ShieldCheck, TriangleAlert, MapPin } from "lucide-react";
import type { Bed } from "@/types/garden";
import { getFrostProtectionWeeks } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { CellConflict, ConflictPair } from "@/lib/placementValidation";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Menu } from "@/components/ui/Menu";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { EnvironmentChip } from "./environment";
import { EditableBedGrid, heightBoundBedWidth, type CellTimeInfo, type GridMode } from "./BedGrid";
import { BedStats } from "./BedStats";
import { BedCropList } from "./BedCropList";
import { GuildPicker } from "./GuildPicker";
import { usePointerFine } from "./usePointerFine";
import { bedCellCm, bedCellCount, GRID_LIMITS, plantsOnRows } from "@/lib/plantCounts";

const SM_QUERY = "(min-width: 640px)";
const subscribeSm = (cb: () => void) => {
  const mq = window.matchMedia(SM_QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

interface Props {
  gardenId: string;
  bed: Bed;
  plantMap: Map<string, Plant>;
  gridCellSizeCm: number;
  mode: GridMode;
  placingPlant: Plant | null;
  hints?: Map<string, "good" | "bad">;
  conflicts: ConflictPair[];
  conflictMap: Map<string, CellConflict>;
  companionPairs: number;
  selectedKey: string | null;
  zoom: number;
  feedback: string | null;
  /** Changes with every message, also a repeated one (useTransientFeedback). */
  feedbackId?: number;
  onZoom: (zoom: number) => void;
  onActivate: (x: number, y: number) => void;
  onBack: () => void;
  onStopMode: () => void;
  onSelectCell: (x: number, y: number) => void;
  onEdit: () => void;
  onAutoFill: () => void;
  onPathMode: () => void;
  onClear: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  /** Set when the garden has a property map: "Show on map" (placed) or "Place on map" (§10). */
  onShowOnMap?: () => void;
  placedOnMap?: boolean;
  /** The viewed month (null = Now): `bed` is then bedAt's month view. */
  planMonth?: Date | null;
  /** A past month: history, nothing to plan. */
  readOnly?: boolean;
  timeInfo?: Map<string, CellTimeInfo>;
  feedbackTone?: "warning" | "info";
  /** PlanningTimeBar, under the header. */
  timeBar?: ReactNode;
  /** PlanModeBanner, sticky with the mode bar so it stays in view. */
  banner?: ReactNode;
  /** BedTimeline, a closed disclosure at the foot of the card. */
  timeline?: ReactNode;
  /** BedSensorStrip: the bed's sensors, above the key figures (renders nothing without a sensor backend). */
  sensors?: ReactNode;
}

/**
 * The single-bed editor: header with actions, an explicit mode bar
 * (placing / paths), the grid, conflict explanations and key figures.
 */
/** Icon + label inside the placing hint (Trans component): the same marks as the grid and the legend. */
function HintMark({ kind, children }: { kind: "good" | "bad"; children?: ReactNode }) {
  return (
    <span className="whitespace-nowrap">
      {kind === "good"
        ? <Check size={12} strokeWidth={3} aria-hidden="true" className="mr-0.5 inline-block align-[-1px] text-positive" />
        : <TriangleAlert size={12} aria-hidden="true" className="mr-0.5 inline-block align-[-1px] text-warning" />}
      {children}
    </span>
  );
}

/** Hint text without the <good>/<bad> markup, for the tooltip of a shortened hint. */
const plainText = (s: string) => s.replace(/<\/?\w+>/g, "");

interface Feedback {
  text: string;
  tone: "warning" | "info";
  id?: number;
}

/**
 * Message in the mode bar ("No room here"): replaces the hint for a few seconds, the buttons stay. No role of its own:
 * the mode bar is the one live region, and a new message (new id, new node) is announced there, also the same text twice.
 */
function FeedbackText({ feedback, className }: { feedback: Feedback; className: string }) {
  const info = feedback.tone === "info";
  const Icon = info ? CalendarDays : TriangleAlert;
  return (
    <span data-feedback title={feedback.text} className={`font-medium ${info ? "text-gray-900 dark:text-gray-100" : "text-warning"} ${className}`}>
      <Icon size={14} aria-hidden="true" className={`mr-1 inline-block align-[-2px] ${info ? "text-info" : ""}`} />
      {feedback.text}
    </span>
  );
}

/**
 * Name and hint of a mode in the bar. Narrow card: the name on one line, the hint (with its neighbour marks) on up to two
 * below; from @xl/bed one flowing text of two lines. The full text is the title. Feedback takes the hint's place, the name
 * stays, so it is still clear which mode is on.
 */
function ModeText({ title, name, hint, feedback }: { title: string; name: ReactNode; hint: ReactNode; feedback: Feedback | null }) {
  return (
    <span data-mode-text className="min-w-0 flex-1 @max-xl/bed:flex @max-xl/bed:flex-col @xl/bed:line-clamp-2" title={feedback?.text ?? title}>
      <span className="font-semibold @max-xl/bed:truncate">{name}</span>{" "}
      {feedback ? (
        <FeedbackText key={feedback.id} feedback={feedback} className="text-xs @max-xl/bed:line-clamp-2 @xl/bed:pl-1" />
      ) : (
        <span className="text-xs text-garden-800 @max-xl/bed:line-clamp-2 @xl/bed:pl-1 dark:text-garden-200">{hint}</span>
      )}
    </span>
  );
}

export const BedEditor = memo(function BedEditor(props: Props) {
  const {
    gardenId, bed, plantMap, gridCellSizeCm, mode, placingPlant, hints, conflicts, conflictMap, companionPairs,
    selectedKey, zoom, feedback, onZoom, onActivate, onBack, onStopMode, onSelectCell, onEdit, onAutoFill, onPathMode, onClear, onDuplicate, onDelete, onShowOnMap, placedOnMap,
    planMonth = null, readOnly = false, timeInfo, feedbackTone = "warning", feedbackId, timeBar, banner, timeline, sensors,
  } = props;
  // Auto-fill and Clear bed act on today's crops: only offered in the Now view.
  const planView = !!planMonth;
  const message: Feedback | null = feedback ? { text: feedback, tone: feedbackTone, id: feedbackId } : null;
  // The sticky banner + mode bar vary in height (banner in plan views, wrapping on phones): their measured height is the
  // scroll margin of the cells, so a focused cell never lands underneath.
  const rootRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const top = topRef.current;
    if (!root || !top) return;
    const update = () => root.style.setProperty("--bed-top-h", `${top.offsetHeight}px`);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(top);
    return () => ro.disconnect();
  }, []);
  const { t } = useTranslation();
  const fine = usePointerFine();
  // From sm on the zoom buttons sit in the header; on phones they move into the bed menu.
  const wide = useSyncExternalStore(subscribeSm, () => window.matchMedia(SM_QUERY).matches, () => true);
  const { formatNumber, formatPercent, formatDimensions } = useFormat();
  const getPlantName = usePlantName();
  const placingName = placingPlant ? t(planView ? "planner.plan.planning" : "planner.placing", { plant: getPlantName(placingPlant.id) }) : "";
  const placingHint = planView
    ? (fine ? "planner.plan.planHintClick" : "planner.plan.planHint")
    : (fine ? "planner.placingHintClick" : "planner.placingHint");
  const envType = bed.environmentType ?? "outdoor_bed";
  const frostWeeks = getFrostProtectionWeeks(bed);
  const sideBySide = bed.height > bed.width;
  const cellCm = bedCellCm(bed, gridCellSizeCm);
  const size = formatDimensions(bed.width * cellCm, bed.height * cellCm);
  const plants = plantsOnRows(bed, plantMap, gridCellSizeCm);
  // A bed above largeBedCells renders through BedGrid only after the user agreed (design plant-counts §9).
  const cellCount = bedCellCount(bed);
  const [largeBedShown, setLargeBedShown] = useState<string | null>(null);
  const holdLargeBed = cellCount > GRID_LIMITS.largeBedCells && largeBedShown !== bed.id;
  const zoomLevel = formatPercent(zoom, 0);

  // Group conflict pairs by plant combination: "Tomate ↔ Gurke · 2 Stellen".
  const conflictGroups = useMemo(() => {
    const groups = new Map<string, { a: string; b: string; pairs: ConflictPair[] }>();
    for (const pair of conflicts) {
      const [a, b] = [pair.a.plantId, pair.b.plantId].sort();
      const key = `${a}|${b}`;
      const g = groups.get(key) ?? { a, b, pairs: [] };
      g.pairs.push(pair);
      groups.set(key, g);
    }
    return [...groups.values()];
  }, [conflicts]);

  // @container/bed: the mode bar lays out by the card's width, not the window's (beside the palette at 768–1100 px the
  // card is phone-narrow). Below @xl (36rem) the compact layout: short hints, icon-only Done, name above the hint.
  return (
    <div ref={rootRef} className="@container/bed rounded-xl border border-gray-200 bg-white shadow-xs dark:border-white/10 dark:bg-gray-900">
      {/* Header, laid out by the card's width (@container/bed): beside the palette at 768–1100 px the card is ~376 px,
          so below @xl/bed the type icon and the zoom percentage step aside (the type is in the meta line), and below
          @2xl/bed the frost badge becomes a line under the meta line. The name wraps to two lines before it truncates. */}
      <div data-bed-header className="flex items-center gap-x-2 border-b border-gray-100 px-3 py-3 sm:px-4 @xl/bed:gap-x-3 dark:border-white/5">
        <IconButton icon={ArrowLeft} label={t("planner.allBeds")} onClick={onBack} className="-ml-1" />
        <span className="hidden @xl/bed:contents"><EnvironmentChip type={envType} /></span>
        {/* w-0: the title must not widen the card to its full text width. */}
        <div className="w-0 min-w-0 flex-1">
          <h2 className="line-clamp-2 text-lg font-semibold break-words text-gray-900 dark:text-gray-100" title={bed.name}>{bed.name}</h2>
          {/* Wraps instead of truncating; each part stays whole ("1,2 × 2,4 m", "32 Pflanzen"). */}
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {[size, t(`planner.environmentTypes.${envType}`), plants > 0 ? t("season.plants", { count: plants }) : null]
              .filter((part): part is string => !!part)
              .map((part) => part.replace(/ /g, "\u00a0"))
              .join(" · ")}
          </p>
          {/* Until the badge fits inline (@2xl/bed), the frost protection is a meta line of its own, which wraps instead of
              truncating like a badge would in the narrow column. Phones keep the header to name and meta, as before. */}
          {frostWeeks > 0 && (
            <p className="mt-0.5 hidden items-start gap-1 text-xs text-gray-500 sm:flex @2xl/bed:hidden dark:text-gray-400">
              <ShieldCheck size={12} aria-hidden="true" className="mt-px shrink-0 text-info" />
              {t("planner.frostProtectionBadge", { count: frostWeeks })}
            </p>
          )}
        </div>
        {frostWeeks > 0 && <span className="hidden @2xl/bed:contents"><Badge tone="info" icon={ShieldCheck}>{t("planner.frostProtectionBadge", { count: frostWeeks })}</Badge></span>}
        {/* Phones: zoom lives in the menu, so the bed name and its meta line get the width. */}
        <div className="-mr-1 flex shrink-0 items-center sm:mr-0 sm:gap-0.5">
          <IconButton className="max-sm:hidden" icon={ZoomOut} label={t("planner.zoomOut")} title={t("planner.zoomButtonTitle", { action: t("planner.zoomOut"), level: zoomLevel })} aria-description={t("planner.zoomLevel", { level: zoomLevel })} onClick={() => onZoom(Math.max(0.6, Math.round((zoom - 0.2) * 10) / 10))} disabled={zoom <= 0.6} />
          {/* Hidden on a narrow card; the buttons carry the level (tooltip, aria-description), so it is never out of reach. */}
          <span className="hidden w-11 text-center text-xs text-gray-500 tabular-nums @xl/bed:inline dark:text-gray-400">{zoomLevel}</span>
          <IconButton className="max-sm:hidden" icon={ZoomIn} label={t("planner.zoomIn")} title={t("planner.zoomButtonTitle", { action: t("planner.zoomIn"), level: zoomLevel })} aria-description={t("planner.zoomLevel", { level: zoomLevel })} onClick={() => onZoom(Math.min(1.6, Math.round((zoom + 0.2) * 10) / 10))} disabled={zoom >= 1.6} />
          <Menu
            label={t("planner.bedActions", { name: bed.name })}
            items={[
              ...(wide ? [] : [
                { label: t("planner.zoomIn"), icon: ZoomIn, disabled: zoom >= 1.6, onSelect: () => onZoom(Math.min(1.6, Math.round((zoom + 0.2) * 10) / 10)) },
                { label: t("planner.zoomOut"), icon: ZoomOut, disabled: zoom <= 0.6, onSelect: () => onZoom(Math.max(0.6, Math.round((zoom - 0.2) * 10) / 10)) },
                "separator" as const,
              ]),
              { label: t("planner.editBed"), icon: Pencil, onSelect: onEdit },
              ...(planView ? [] : [{ label: t("planner.autoFill"), icon: Wand2, onSelect: onAutoFill }]),
              // Past months are history: paths are edited in the present.
              ...(readOnly ? [] : [{ label: mode === "path" ? t("planner.pathModeDone") : t("planner.pathMode"), icon: Footprints, onSelect: onPathMode }]),
              { label: t("common.duplicate"), icon: Copy, onSelect: onDuplicate },
              ...(onShowOnMap ? [{ label: t(placedOnMap ? "site.list.showOnMap" : "site.list.placeOnMap"), icon: MapPin, onSelect: onShowOnMap }] : []),
              "separator",
              ...(planView ? [] : [{ label: t("planner.clearBed"), icon: Eraser, disabled: bed.cells.length === 0, onSelect: onClear }]),
              { label: t("planner.deleteBed"), icon: Trash2, danger: true, onSelect: onDelete },
            ]}
          />
        </div>
      </div>

      {timeBar}

      {/* Plan-mode banner and mode bar stay in view together while the bed scrolls. The negative top cancels <main>'s
          top padding (p-4, md:p-6), which would leave a gap the grid shows through. */}
      <div ref={topRef} data-bed-top className="sticky -top-4 z-20 md:-top-6">
      {banner}
      {/* Mode bar: always says what a tap on the grid will do. Fixed height in every mode, and messages
          ("no room here") replace the hint inside it: nothing above the bed changes height, so the bed never jumps. */}
      <div
        data-mode-bar
        aria-live="polite"
        className={`flex h-[4.5rem] items-center gap-x-3 overflow-hidden border-b px-3 py-2 text-sm @xl/bed:h-16 @xl/bed:px-4 ${mode === "inspect" && selectedKey ? "max-md:invisible " : ""}${
          mode === "place"
            ? "border-garden-200 bg-garden-50/95 text-garden-900 backdrop-blur dark:border-garden-500/30 dark:bg-garden-950/90 dark:text-garden-100"
            : mode === "path"
              ? "border-gray-200 bg-gray-100/95 text-gray-900 backdrop-blur dark:border-white/10 dark:bg-gray-800/95 dark:text-gray-100"
              : "border-gray-100 bg-white/95 text-gray-600 backdrop-blur dark:border-white/5 dark:bg-gray-900/95 dark:text-gray-400"
        }`}
      >
        {mode === "place" && placingPlant ? (
          <>
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-white dark:bg-white/10">
              <PlantIconDisplay plantId={placingPlant.id} emoji={placingPlant.icon} size={20} />
            </span>
            <ModeText
              title={`${placingName} ${plainText(t(placingHint))}`}
              name={placingName}
              hint={planView ? t(placingHint) : (
                <Trans i18nKey={placingHint} components={{ good: <HintMark kind="good" />, bad: <HintMark kind="bad" /> }} />
              )}
              feedback={message}
            />
            {/* Narrow card: only ✓, so the hint keeps two lines beside it. */}
            <Button size="sm" onClick={onStopMode} className="shrink-0 @max-xl/bed:min-w-11 @max-xl/bed:px-0" title={t("planner.done")}>
              <Check size={16} aria-hidden="true" />
              <span className="@max-xl/bed:sr-only">{t("planner.done")}</span>
            </Button>
          </>
        ) : mode === "path" ? (
          <>
            <Footprints size={18} aria-hidden="true" className="shrink-0" />
            {message ? <FeedbackText key={message.id} feedback={message} className="min-w-0 flex-1 @max-xl/bed:line-clamp-3 @max-xl/bed:text-xs @xl/bed:line-clamp-2" /> : (
              <>
                {/* Narrow card: a short hint in up to three lines (the full one does not fit beside the button in every language). */}
                <span data-mode-text className="line-clamp-3 min-w-0 flex-1 text-xs @xl/bed:hidden">{t(fine ? "planner.pathModeHintShortClick" : "planner.pathModeHintShort")}</span>
                <span data-mode-text className="line-clamp-2 min-w-0 flex-1 @max-xl/bed:hidden" title={t("planner.pathModeHint")}>{t("planner.pathModeHint")}</span>
              </>
            )}
            {/* Narrow card: only ✓, as in place mode. */}
            <Button size="sm" onClick={onStopMode} className="shrink-0 @max-xl/bed:min-w-11 @max-xl/bed:px-0" title={t("planner.pathModeDone")}>
              <Check size={16} aria-hidden="true" />
              <span className="@max-xl/bed:sr-only">{t("planner.pathModeDone")}</span>
            </Button>
          </>
        ) : (
          <>
            {/* A message brings its own warning sign; the click icon belongs to the hint only. */}
            {!message && <MousePointerClick size={16} aria-hidden="true" className="shrink-0" />}
            {message ? <FeedbackText key={message.id} feedback={message} className="min-w-0 flex-1 @max-xl/bed:line-clamp-3 @max-xl/bed:text-xs @xl/bed:line-clamp-2" /> : (
              <>
                {/* Narrow card: "how to place" is the sheet's or the palette's job ("Antippen, dann Felder im Beet tippen"), so only the inspect half here. */}
                <span data-mode-text className="line-clamp-2 min-w-0 flex-1 text-xs @xl/bed:hidden">{fine ? t("planner.inspectHintShortClick") : t("planner.inspectHintShort")}</span>
                <span data-mode-text className="line-clamp-2 min-w-0 flex-1 text-sm @max-xl/bed:hidden" title={fine ? t("planner.inspectHintClick") : t("planner.inspectHint")}>{fine ? t("planner.inspectHintClick") : t("planner.inspectHint")}</span>
              </>
            )}
          </>
        )}
      </div>
      </div>

      {/* Tall beds on a wide card: grid left, figures right, instead of a narrow grid above empty space. */}
      <div className="@container">
      {/* The grid column is as wide as the height-bound grid (+ its padding), so the side pane gets the rest instead of empty space around the bed. */}
      <div
        className={sideBySide ? "@2xl:grid @2xl:grid-cols-[minmax(0,min(var(--bed-col),60%))_minmax(16rem,1fr)] @2xl:items-start" : undefined}
        style={sideBySide ? ({ "--bed-col": `${heightBoundBedWidth(bed.width, bed.height) + 32}px` } as CSSProperties) : undefined}
      >
      {/* Cells scrolled into view (focus) keep clear of the sticky banner and mode bar above (--bed-top-h, measured). */}
      <div className="px-3 py-4 sm:px-4 [&_[data-x]]:scroll-mt-[calc(var(--bed-top-h,9rem)+0.5rem)]">
        {holdLargeBed ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-gray-200 p-4 text-sm text-gray-700 dark:border-white/10 dark:text-gray-300">
            <p>{t("planner.largeBedConfirm", { count: cellCount, cells: formatNumber(cellCount) })}</p>
            <Button variant="secondary" onClick={() => setLargeBedShown(bed.id)}>{t("planner.largeBedShow")}</Button>
          </div>
        ) : (
          <EditableBedGrid
            bed={bed}
            plantMap={plantMap}
            getPlantName={getPlantName}
            mode={mode}
            hints={hints}
            conflicts={conflictMap}
            selectedKey={selectedKey}
            zoom={zoom}
            onActivate={onActivate}
            timeInfo={timeInfo}
          />
        )}

        {(mode === "place" || conflicts.length > 0) && (
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400" aria-label={t("planner.legend")}>
            {mode === "place" && (
              <>
                <li className="inline-flex items-center gap-1.5"><span className="flex size-4 items-center justify-center rounded bg-positive/15"><Check size={12} aria-hidden="true" className="text-positive" /></span>{t("planner.legendGood")}</li>
                <li className="inline-flex items-center gap-1.5"><span className="flex size-4 items-center justify-center rounded bg-warning/10"><TriangleAlert size={11} aria-hidden="true" className="text-warning" /></span>{t("planner.legendBad")}</li>
              </>
            )}
            {conflicts.length > 0 && (
              <li className="inline-flex items-center gap-1.5">
                <span className="relative size-4 rounded bg-white shadow-[inset_-3px_0_0_0_var(--color-warning)] dark:bg-white/10">
                  <span className="absolute -top-1 -right-1 flex size-3 items-center justify-center rounded-full bg-warning text-white ring-1 ring-white dark:text-gray-950 dark:ring-gray-900">
                    <TriangleAlert size={8} strokeWidth={3} aria-hidden="true" />
                  </span>
                </span>
                {t("planner.legendConflict")}
              </li>
            )}
          </ul>
        )}
      </div>

      <div className={sideBySide ? "@2xl:self-stretch @2xl:border-l @2xl:border-gray-100 @2xl:[&>*:first-child]:border-t-0 @2xl:dark:border-white/5" : undefined}>
      {conflictGroups.length > 0 && (
        <section className="border-t border-gray-100 px-3 py-4 sm:px-4 dark:border-white/5" aria-labelledby={`conflicts-${bed.id}`}>
          <h3 id={`conflicts-${bed.id}`} className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {t("planner.conflictsTitle", { count: conflicts.length })}
          </h3>
          <p className="mt-0.5 mb-2 text-xs text-gray-500 dark:text-gray-400">{t("planner.conflictWhy")}</p>
          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-white/5 dark:border-white/10">
            {conflictGroups.map((g) => {
              const pa = plantMap.get(g.a);
              const pb = plantMap.get(g.b);
              const first = g.pairs[0].a;
              return (
                <li key={`${g.a}|${g.b}`}>
                  <button
                    type="button"
                    onClick={() => onSelectCell(first.x, first.y)}
                    className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-gray-50 dark:hover:bg-white/5"
                  >
                    {pa && <PlantIconDisplay plantId={pa.id} emoji={pa.icon} size={20} />}
                    <span aria-hidden="true" className="text-warning"><TriangleAlert size={14} /></span>
                    {pb && <PlantIconDisplay plantId={pb.id} emoji={pb.icon} size={20} />}
                    <span className="min-w-0 flex-1 font-medium text-gray-900 dark:text-gray-100">
                      {getPlantName(g.a)} ↔ {getPlantName(g.b)}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400">{t("planner.spots", { count: g.pairs.length })}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {sensors}

      {bed.cells.length > 0 ? (
        <div className="border-t border-gray-100 px-3 py-4 sm:px-4 dark:border-white/5">
          <BedStats bed={bed} plantMap={plantMap} gridCellSizeCm={gridCellSizeCm} companionPairs={companionPairs} conflictPairs={conflicts.length} />
        </div>
      ) : readOnly ? null : (
        <div className="border-t border-gray-100 px-3 py-4 sm:px-4 dark:border-white/5">
          <GuildPicker gardenId={gardenId} bedId={bed.id} bedWidth={bed.width} bedHeight={bed.height} view={planMonth ? bed : undefined} planMonth={planMonth} />
        </div>
      )}
      {/* Side pane only: on phones the same crops are one tap away in the grid. */}
      {sideBySide && bed.cells.length > 0 && (
        <div className="hidden @2xl:block">
          <BedCropList bed={bed} plantMap={plantMap} getPlantName={getPlantName} onSelectCell={onSelectCell} />
        </div>
      )}
      </div>
      </div>
      </div>
      {timeline}
    </div>
  );
});
