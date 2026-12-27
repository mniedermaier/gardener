import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useDroppable } from "@dnd-kit/core";
import { Check, TriangleAlert, NotebookText, Footprints, CalendarDays, Clock } from "lucide-react";
import type { Bed } from "@/types/garden";
import type { CellStatus } from "@/lib/occupancy";
import type { Plant } from "@/types/plant";
import type { CellConflict, CellSide } from "@/lib/placementValidation";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { cn } from "@/lib/cn";
import { familyColors, familyOf } from "@/data/plantFamilies";
import { useFormat } from "@/hooks/useFormat";
import { bedLayout, DEFAULT_METRIC_GRID_CM, plantsPerKey, squareFootprintMarks, type SquareFootprintMark } from "@/lib/plantCounts";
import { SquareFootprintOutline, TrellisMark } from "./SquareBedMarks";
import type { IntercropMark } from "@/lib/intercropMarks";

/**
 * Cell tint = the crop's family (same colours as the crop-rotation legend):
 * Mangold, Spinat and Rote Bete share one, so a bed reads as rotation groups.
 */
const familyTint = (plant: Plant | undefined) => (plant ? familyColors[familyOf(plant.id, plant)] : "transparent");

export type GridMode = "inspect" | "place" | "path";

/**
 * What a cell shows on the time axis (design §4.3), built by GardenPlanner
 * with translated, formatted texts. Absent = today's look.
 */
export interface CellTimeInfo {
  /** Status of the planting the cell shows; for a ghost, of the upcoming plan. */
  status: CellStatus;
  /** Now view, empty cell: a plan due within 14 days, shown faded. */
  ghostPlantId?: string;
  /** "planned from 12 Aug", "cleared on 3 Sep" … */
  statusText?: string;
  /** The first warning of the planting at this cell ("overlaps radish by 6 days"). */
  issueText?: string;
  /** Other plantings of the cell in the same month (a handover). */
  alsoText?: string;
}

const EDGE: Record<CellSide, string> = {
  top: "inset 0 3px 0 0 var(--color-warning)",
  right: "inset -3px 0 0 0 var(--color-warning)",
  bottom: "inset 0 -3px 0 0 var(--color-warning)",
  left: "inset 3px 0 0 0 var(--color-warning)",
};

function conflictShadow(conflict?: CellConflict): string | undefined {
  if (!conflict || conflict.sides.length === 0) return undefined;
  return conflict.sides.map((s) => EDGE[s]).join(", ");
}

/** Stone-slab pattern for path cells. */
function PathMark({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" className="text-gray-500 dark:text-earth-300">
      <rect x="3" y="3" width="7" height="5" rx="1" fill="currentColor" opacity="0.45" />
      <rect x="12" y="3" width="9" height="5" rx="1" fill="currentColor" opacity="0.3" />
      <rect x="2" y="10" width="9" height="4" rx="1" fill="currentColor" opacity="0.3" />
      <rect x="13" y="10" width="8" height="4" rx="1" fill="currentColor" opacity="0.45" />
      <rect x="4" y="16" width="7" height="5" rx="1" fill="currentColor" opacity="0.4" />
      <rect x="13" y="16" width="8" height="5" rx="1" fill="currentColor" opacity="0.3" />
    </svg>
  );
}

// --- Editable cell ----------------------------------------------------------

interface CellProps {
  bedId: string;
  x: number;
  y: number;
  plant?: Plant;
  label: string;
  title: string;
  hasNotes: boolean;
  isPath: boolean;
  mode: GridMode;
  hint?: "good" | "bad";
  conflict?: CellConflict;
  selected: boolean;
  cellSize: number;
  iconSize: number;
  onActivate: (x: number, y: number) => void;
  status?: CellStatus;
  ghost?: Plant;
  timeWarning?: boolean;
  handover?: boolean;
  /** Square beds: plants per square (unrounded); drawn from 44 px as dots (n × n up to 16) or a badge. */
  perSquare?: number;
  /** perSquare formatted for the badge ("16", "3,3"). */
  perSquareText?: string;
  footprint?: SquareFootprintMark;
  /** The chosen first corner of a one-plant footprint: pressed while empty. */
  corner?: boolean;
  /** The first intercrop the cell shows (design intercropping §8.1); absent = no chip. */
  intercrop?: Plant;
  /** How many more intercrops the cell shows ("+n" from 56 px). */
  intercropMore?: number;
  /** The first intercrop is not growing (a plan, or cleared in a past month): the chip fades. */
  intercropFaded?: boolean;
  /** The cell belongs to the selected intercrop: an inset sky ring. */
  intercropSelected?: boolean;
}

/** Plants per square drawn as an n × n dot pattern when the number is a perfect square (4, 9, 16). */
function dotSide(perSquare: number): number | null {
  const n = Math.round(Math.sqrt(perSquare));
  return n >= 2 && n <= 4 && n * n === perSquare ? n : null;
}

/** The classic square-foot pattern: n × n dots spread over the square, behind the crop icon. */
function DotPattern({ n }: { n: number }) {
  const dots = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) dots.push(<circle key={`${x}-${y}`} cx={(x + 0.5) * (24 / n)} cy={(y + 0.5) * (24 / n)} r={n === 4 ? 1.1 : 1.4} />);
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" data-dots={n * n} className="pointer-events-none absolute inset-1 size-[calc(100%-0.5rem)] fill-gray-500/70 dark:fill-gray-300/60">
      {dots}
    </svg>
  );
}

/** Squares smaller than this show only the icon: the count is in the name and the inspector. */
const COUNT_MIN_CELL = 44;
/** Intercrop chip (design intercropping §8.1): "+n" from this cell size, the icon alone from CHIP_ICON_CELL, a dot below. */
const CHIP_MORE_CELL = 56;
const CHIP_ICON_CELL = 44;

/**
 * The intercrop chip, centred on the bottom edge between the plan badge (bottom left) and the notes badge (bottom
 * right): the first intercrop's icon in a 16 px pill, "+n" for more from 56 px cells, the icon alone from 44 px, a 6 px
 * dot below. Shape and icon carry it, not colour; the names are in the cell's accessible name.
 */
function IntercropChip({ plant, more, faded, cellSize }: { plant: Plant; more: number; faded: boolean; cellSize: number }) {
  if (cellSize < CHIP_ICON_CELL) {
    return <span aria-hidden="true" data-intercrop-chip="dot" className={cn("absolute bottom-0.5 left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-gray-700 ring-1 ring-white dark:bg-gray-200 dark:ring-gray-900", faded && "opacity-55")} />;
  }
  const showMore = more > 0 && cellSize >= CHIP_MORE_CELL;
  return (
    <span
      aria-hidden="true"
      data-intercrop-chip={showMore ? "more" : "icon"}
      className={cn(
        "absolute -bottom-1 left-1/2 flex h-4 min-w-4 -translate-x-1/2 items-center justify-center gap-px rounded-full bg-white shadow-xs ring-1 ring-gray-200 dark:bg-gray-800 dark:ring-white/10",
        showMore && "pr-1 pl-0.5",
      )}
    >
      <span className={cn("flex", faded && "opacity-55")}>
        <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={12} />
      </span>
      {showMore && <span className="text-[11px] leading-4 font-semibold text-gray-700 tabular-nums dark:text-gray-200">+{more}</span>}
    </span>
  );
}

const PlannerCell = memo(function PlannerCell({
  bedId, x, y, plant, label, title, hasNotes, isPath, mode, hint, conflict, selected, cellSize, iconSize, onActivate,
  status, ghost, timeWarning, handover, perSquare, perSquareText, footprint, corner = false, intercrop, intercropMore = 0, intercropFaded = false, intercropSelected = false,
}: CellProps) {
  const { setNodeRef, isOver } = useDroppable({ id: `cell-${bedId}-${x}-${y}`, data: { bedId, x, y } });
  const empty = !plant && !isPath;
  // Planned and overdue plans: dashed outline + badge, the icon faded (never colour alone).
  const planned = !!plant && (status === "planned" || status === "overdue");
  const overdue = (!!plant || !!ghost) && status === "overdue";
  const cleared = !!plant && status === "cleared";
  const showGhost = empty && !!ghost;
  // Square beds from 44 px: a perfect square up to 16 as dots, anything else above one as a badge.
  const showCount = !!plant && !isPath && perSquare !== undefined && cellSize >= COUNT_MIN_CELL;
  const dots = showCount ? dotSide(perSquare) : null;
  const badge = showCount && !dots && perSquare !== 1 && !!perSquareText;

  const style: CSSProperties & Record<"--tint", string> = { width: cellSize, height: cellSize, "--tint": familyTint(plant) };
  const shadow = conflictShadow(conflict);
  if (shadow) style.boxShadow = shadow;

  return (
    <button
      ref={setNodeRef}
      type="button"
      data-planted={plant ? "true" : undefined}
      data-status={showGhost ? "ghost" : plant && status && status !== "growing" ? status : undefined}
      data-x={x}
      data-y={y}
      aria-label={label}
      aria-pressed={plant || corner ? selected : undefined}
      title={title}
      onClick={() => onActivate(x, y)}
      className={cn(
        "relative flex items-center justify-center rounded-md transition-colors focus-visible:z-10",
        // Dark: an earthy path, not a grey block that reads as "disabled".
        isPath && "bg-gray-200 dark:bg-earth-700/40",
        empty && mode === "place" && hint === "bad" && "cursor-copy bg-warning/10 hover:bg-warning/20",
        empty && mode === "place" && hint === "good" && "cursor-copy bg-positive/15 hover:bg-positive/25",
        // Dark: empty cells sit below the planted ones (dashed, darker), never look raised.
        empty && "dark:border dark:border-dashed dark:border-white/10",
        empty && mode === "place" && !hint && "cursor-copy bg-white/80 hover:bg-garden-100 dark:bg-white/[0.03] dark:hover:bg-garden-500/20",
        empty && mode === "path" && "cursor-pointer bg-white/60 hover:bg-gray-200 dark:bg-white/[0.03] dark:hover:bg-white/10",
        empty && mode === "inspect" && "bg-white/60 dark:bg-white/[0.03]",
        // Dark: one neutral cell surface, the family colour as a bottom bar (side-by-side tints turned muddy).
        plant && "bg-(--tint)/15 dark:bg-white/[0.07] dark:shadow-[inset_0_-3px_0_0_color-mix(in_oklab,var(--tint)_65%,white)]",
        plant && mode !== "path" && "cursor-pointer hover:brightness-95 dark:hover:brightness-125",
        plant && mode === "path" && "cursor-pointer",
        planned && !overdue && "outline-2 -outline-offset-2 outline-dashed outline-garden-600/80 dark:outline-garden-300/80",
        overdue && "outline-2 -outline-offset-2 outline-dashed outline-warning",
        showGhost && !overdue && "outline-1 -outline-offset-2 outline-dashed outline-gray-400 dark:outline-white/30",
        selected && "ring-2 ring-garden-600 ring-offset-1 ring-offset-gray-100 dark:ring-garden-300 dark:ring-offset-gray-900",
        isOver && !isPath && "ring-2 ring-garden-500",
      )}
      style={style}
    >
      {isPath && <PathMark size={Math.round(iconSize * 0.95)} />}
      {dots && <DotPattern n={dots} />}
      {footprint && <SquareFootprintOutline mark={footprint} />}
      {plant && !isPath && (!footprint || footprint.anchor) && (
        <span className={cn("relative flex", planned && "opacity-55", cleared && "opacity-40")}>
          <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={dots ? Math.round(iconSize * 0.8) : iconSize} />
        </span>
      )}
      {badge && (
        <span aria-hidden="true" data-count-badge className="absolute top-0.5 left-0.5 min-w-4 rounded-full bg-white/90 px-1 text-center text-[11px] leading-4 font-semibold text-gray-800 tabular-nums shadow-xs ring-1 ring-gray-200 dark:bg-gray-800/90 dark:text-gray-100 dark:ring-white/10">
          {perSquareText}
        </span>
      )}
      {showGhost && (
        <span className="flex opacity-35">
          <PlantIconDisplay plantId={ghost.id} emoji={ghost.icon} size={Math.round(iconSize * 0.85)} />
        </span>
      )}
      {(planned || showGhost) && (
        <span aria-hidden="true" className={cn(
          "absolute -bottom-1 -left-1 flex size-4 items-center justify-center rounded-full shadow-xs ring-1",
          overdue ? "bg-warning text-white ring-white dark:text-gray-950 dark:ring-gray-900" : "bg-white text-garden-700 ring-gray-200 dark:bg-gray-800 dark:text-garden-300 dark:ring-white/10",
        )}>
          {overdue ? <Clock size={10} strokeWidth={2.5} /> : <CalendarDays size={10} />}
        </span>
      )}
      {handover && (
        <span aria-hidden="true" className="absolute top-0.5 left-0.5 size-1.5 rounded-full bg-gray-500 dark:bg-gray-300" />
      )}
      {empty && mode === "place" && hint === "good" && <Check size={14} aria-hidden="true" className="text-positive" />}
      {empty && mode === "place" && hint === "bad" && <TriangleAlert size={13} aria-hidden="true" className="text-warning" />}
      {plant && (conflict || timeWarning) && (
        <span aria-hidden="true" className="absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full bg-warning text-white shadow-xs dark:text-gray-950">
          <TriangleAlert size={10} strokeWidth={2.5} />
        </span>
      )}
      {plant && hasNotes && (
        <span aria-hidden="true" className="absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-white text-gray-600 shadow-xs ring-1 ring-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:ring-white/10">
          <NotebookText size={10} />
        </span>
      )}
      {intercrop && !isPath && <IntercropChip plant={intercrop} more={intercropMore} faded={intercropFaded} cellSize={cellSize} />}
      {/* Its own layer: the conflict shadow is an inline box-shadow and would hide a ring class on the cell. */}
      {intercropSelected && <span aria-hidden="true" data-intercrop-selected className="pointer-events-none absolute inset-0 rounded-md ring-2 ring-sky-600 ring-inset dark:ring-sky-400" />}
    </button>
  );
});

interface EditableGridProps {
  bed: Bed;
  plantMap: Map<string, Plant>;
  getPlantName: (id: string) => string;
  mode: GridMode;
  hints?: Map<string, "good" | "bad">;
  conflicts: Map<string, CellConflict>;
  selectedKey: string | null;
  zoom: number;
  onActivate: (x: number, y: number) => void;
  /** Time-axis look per cell key (planned, overdue, ghosts, warnings). */
  timeInfo?: Map<string, CellTimeInfo>;
  /** The global cell size (Settings); square beds read their own. */
  gridCellSizeCm?: number;
  /** Intercrops per key as the viewed time shows them (lib/intercropMarks); absent = none. */
  intercrops?: Map<string, IntercropMark[]>;
  /** Keys of the selected intercrop (inset sky ring). */
  intercropKeys?: ReadonlySet<string>;
  /** The first corner chosen for a one-plant footprint (design plant-counts §7.2): pressed and named in its label. */
  cornerKey?: string | null;
}

const GAP = 4;
const PAD = 6;
const MIN_CELL = 32;
const MAX_CELL = 72;

/**
 * Cell size at zoom 1: the bed fills the width it gets, and stays short
 * enough to be seen whole below the header and mode bar. Zoom multiplies it.
 */
function fitCell(width: number, maxHeight: number, cols: number, rows: number): number {
  const byWidth = (width - 2 * PAD - (cols - 1) * GAP) / cols;
  const byHeight = (maxHeight - 2 * PAD - (rows - 1) * GAP) / rows;
  return Math.floor(Math.max(MIN_CELL, Math.min(MAX_CELL, byWidth, byHeight)));
}

/** Usable bed height in the editor (read once, see EditableBedGrid). */
function editorMaxHeight(): number {
  return typeof window === "undefined" ? 600 : Math.max(260, window.innerHeight - (window.innerWidth >= 768 ? 300 : 320));
}

/**
 * Width of the grid when its height is the limit (tall beds on wide screens),
 * so a side-by-side layout can give the grid exactly that column instead of
 * centring it in empty space.
 */
export function heightBoundBedWidth(cols: number, rows: number): number {
  const cell = fitCell(Number.POSITIVE_INFINITY, editorMaxHeight(), cols, rows);
  return cols * cell + (cols - 1) * GAP + 2 * PAD;
}

/** The bed grid in the editor: every cell is a button and a drop target. */
export const EditableBedGrid = memo(function EditableBedGrid({ bed, plantMap, getPlantName, mode, hints, conflicts, selectedKey, zoom, onActivate, timeInfo, gridCellSizeCm = DEFAULT_METRIC_GRID_CM, intercrops, intercropKeys, cornerKey = null }: EditableGridProps) {
  const { t } = useTranslation();
  const { formatNumber, formatList } = useFormat();
  const squares = bedLayout(bed) === "squares";
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  // Read once: a later viewport height change (address bar, keyboard) must not resize the bed under the finger.
  const [maxHeight] = useState(editorMaxHeight);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);
  const base = width > 0 ? fitCell(width, maxHeight, bed.width, bed.height) : 48;
  const cellSize = Math.round(base * zoom);
  const iconSize = Math.round(cellSize / 2);

  const byKey = useMemo(() => new Map(bed.cells.map((c) => [`${c.cellX}-${c.cellY}`, c])), [bed.cells]);
  const paths = useMemo(() => new Set(bed.paths ?? []), [bed.paths]);
  // Square beds: plants per square of each planting the grid shows (its count, else the crop's default).
  const perSquareOf = useMemo(() => {
    if (!squares) return null;
    const out = new Map<string, number>();
    for (const p of bed.plantings) out.set(p.id, plantsPerKey(p, plantMap.get(p.plantId), bed, gridCellSizeCm));
    return out;
  }, [squares, bed, plantMap, gridCellSizeCm]);

  const footprints = useMemo(() => squareFootprintMarks(bed), [bed]);
  const trellis = squares ? bed.trellis?.edge : undefined;
  const cells = [];
  for (let y = 0; y < bed.height; y++) {
    for (let x = 0; x < bed.width; x++) {
      const key = `${x}-${y}`;
      const isPath = paths.has(key);
      const cell = isPath ? undefined : byKey.get(key);
      const plant = cell ? plantMap.get(cell.plantId) : undefined;
      const conflict = conflicts.get(key);
      const info = isPath ? undefined : timeInfo?.get(key);
      const ghost = !plant && info?.ghostPlantId ? plantMap.get(info.ghostPlantId) : undefined;
      const pos = t(squares ? "planner.squarePosition" : "planner.cellPosition", { row: y + 1, col: x + 1 });
      const name = plant ? getPlantName(plant.id) : "";
      const footprint = footprints.get(key);
      const perSquare = plant && !footprint && cell?.plantingId !== undefined ? perSquareOf?.get(cell.plantingId) : undefined;
      // "16 plants" for a whole number, "≈ 3.3 per square" for an uneven density (design plant-counts §7.2).
      const perSquareText = perSquare === undefined ? undefined : formatNumber(perSquare, { maximumFractionDigits: 1 });
      const countText = footprint ? t("planner.footprint.occupied", { count: footprint.squares })
        : perSquare === undefined ? ""
        : Number.isInteger(perSquare) ? t("planner.cellPlants", { count: perSquare })
        : t("planner.perSquareCaption", { perSquare: perSquareText });
      const conflictText = conflict ? t("planner.conflictWith", { plants: conflict.partners.map(getPlantName).join(", ") }) : "";
      // "Lettuce, planned from 12 Aug, overlaps radish by 6 days, row 1, column 2"
      const timeParts = info ? [info.statusText, info.issueText, info.alsoText] : [];
      // Intercrops (design intercropping §8.3): "Corn, with Bean and Pumpkin as intercrops"; an empty cell appends them.
      const marks = isPath ? undefined : intercrops?.get(key);
      const icNames = marks ? [...new Set(marks.map((m) => getPlantName(m.planting.plantId)))] : [];
      const icList = icNames.length > 0 ? formatList(icNames) : "";
      const nameWithIc = icList ? t("planner.intercrop.a11yCell", { plant: name, list: icList, count: icNames.length }) : name;
      const emptyText = t(squares ? "planner.emptySquare" : "planner.emptyCell", { position: pos });
      const icAlone = icList ? t("planner.intercrop.a11yAlone", { list: icList, count: icNames.length }) : "";
      const label = isPath
        ? `${t("planner.path")}, ${pos}`
        : plant
          ? [nameWithIc, cell?.variety, countText, ...timeParts, pos, conflictText].filter(Boolean).join(", ")
          : ghost
            ? [emptyText, getPlantName(ghost.id), ...timeParts, icAlone].filter(Boolean).join(", ")
            : [emptyText, icAlone].filter(Boolean).join(", ");
      const cornerText = cornerKey === key ? t("planner.footprint.firstCorner") : "";
      const title = isPath
        ? t("planner.path")
        : plant
          ? [name + (cell?.variety ? ` (${cell.variety})` : ""), countText, ...timeParts, conflictText, icAlone, cell?.notes ?? ""].filter(Boolean).join("\n")
          : ghost
            ? [pos, getPlantName(ghost.id), ...timeParts, icAlone].filter(Boolean).join("\n")
            : [pos, icAlone].filter(Boolean).join("\n");
      const firstIc = marks?.[0];
      cells.push(
        <PlannerCell
          key={key}
          bedId={bed.id}
          x={x}
          y={y}
          plant={plant}
          label={cornerText ? `${label}, ${cornerText}` : label}
          title={title}
          corner={!!cornerText}
          hasNotes={!!cell?.notes}
          isPath={isPath}
          mode={mode}
          hint={hints?.get(key)}
          conflict={conflict}
          // A selected intercrop carries the sky ring instead of the main selection ring.
          selected={selectedKey === key && !intercropKeys}
          cellSize={cellSize}
          iconSize={iconSize}
          onActivate={onActivate}
          status={info?.status}
          ghost={ghost}
          timeWarning={!!info?.issueText}
          handover={!!info?.alsoText}
          perSquare={perSquare}
          perSquareText={perSquareText}
          footprint={footprint}
          intercrop={firstIc ? plantMap.get(firstIc.planting.plantId) : undefined}
          intercropMore={marks ? marks.length - 1 : 0}
          intercropFaded={!!firstIc && firstIc.status !== "growing"}
          intercropSelected={!!intercropKeys?.has(key)}
        />,
      );
    }
  }

  return (
    // flex + mx-auto: centred while it fits, scrolls from the left edge once zoomed wider.
    <div ref={wrapRef} data-bed-grid className="flex scroll-mt-32 overflow-x-auto overscroll-x-contain pb-1" style={{ touchAction: "pan-x pan-y pinch-zoom" }}>
      <div
        role="group"
        aria-label={t(squares ? "planner.squareGridLabel" : "planner.gridLabel", { name: bed.name, cols: bed.width, rows: bed.height })}
        className="relative mx-auto inline-grid shrink-0 gap-1 rounded-xl bg-gray-100 p-1.5 dark:bg-white/[0.04]"
        style={{ gridTemplateColumns: `repeat(${bed.width}, ${cellSize}px)` }}
      >
        {cells}
        {trellis && <TrellisMark edge={trellis} />}
      </div>
    </div>
  );
});

// --- Mini grid (overview) ---------------------------------------------------

interface MiniGridProps {
  bed: Bed;
  plantMap: Map<string, Plant>;
  conflicts: Map<string, CellConflict>;
  /** Available width in px; the cell size adapts (14–26 px). */
  maxWidth?: number;
}

/** Read-only miniature of a bed for the overview: plant icons only. */
export const MiniBedGrid = memo(function MiniBedGrid({ bed, plantMap, conflicts, maxWidth = 300 }: MiniGridProps) {
  const cell = Math.max(14, Math.min(26, Math.floor((maxWidth - 8) / bed.width) - 2));
  const icon = Math.round(cell * 0.72);
  const byKey = useMemo(() => new Map(bed.cells.map((c) => [`${c.cellX}-${c.cellY}`, c.plantId])), [bed.cells]);
  const paths = useMemo(() => new Set(bed.paths ?? []), [bed.paths]);

  const cells = [];
  for (let y = 0; y < bed.height; y++) {
    for (let x = 0; x < bed.width; x++) {
      const key = `${x}-${y}`;
      const plantId = byKey.get(key);
      const plant = plantId ? plantMap.get(plantId) : undefined;
      const isPath = paths.has(key);
      const conflict = !!plant && !!conflicts.get(key)?.partners.length;
      cells.push(
        <span
          key={key}
          className={cn(
            "relative flex items-center justify-center rounded-[3px]",
            isPath ? "bg-gray-300/70 dark:bg-earth-700/40" : plant ? "bg-(--tint)/15 dark:bg-white/[0.08] dark:shadow-[inset_0_-2px_0_0_color-mix(in_oklab,var(--tint)_65%,white)]" : "bg-white/70 dark:bg-white/[0.03]",
          )}
          style={{ width: cell, height: cell, ...(plant ? { "--tint": familyTint(plant) } : {}) } as CSSProperties}
        >
          {plant && <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={icon} />}
          {/* The same ⚠ as in the editor and on the card's "ungünstige Nachbarn" badge — no unexplained edge marks. */}
          {conflict && (
            <span className="absolute -top-1 -right-1 flex size-3 items-center justify-center rounded-full bg-warning text-white ring-1 ring-white dark:text-gray-950 dark:ring-gray-900">
              <TriangleAlert size={8} strokeWidth={3} />
            </span>
          )}
          {isPath && cell >= 20 && <Footprints size={10} aria-hidden="true" className="text-gray-500 dark:text-earth-300" />}
        </span>,
      );
    }
  }

  return (
    <div
      aria-hidden="true"
      data-mini-grid
      className="inline-grid gap-0.5 rounded-lg bg-gray-100 p-1 dark:bg-white/[0.04]"
      style={{ gridTemplateColumns: `repeat(${bed.width}, ${cell}px)` }}
    >
      {cells}
    </div>
  );
});
