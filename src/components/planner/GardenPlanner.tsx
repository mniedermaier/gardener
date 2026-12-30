import { useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  Plus, Trash2, Download, Upload, CalendarCheck, Share2, Undo2, Copy, Printer, ChevronDown, ChevronUp, LayoutGrid, Fence, X, Sprout, Clipboard,
} from "lucide-react";
import {
  DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, DragOverlay,
  type DragStartEvent, type DragEndEvent,
} from "@dnd-kit/core";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { usePlants, usePlantMap } from "@/hooks/usePlants";
import { cropLabel, usePlantName } from "@/hooks/usePlantName";
import { useFormat } from "@/hooks/useFormat";
import { useUndo } from "@/hooks/useUndo";
import type { PlantingUpdate } from "@/store/gardenSlice";
import { useOccupancyCtx } from "@/hooks/useOccupancyCtx";
import { useOpenAddOnNavigate } from "@/hooks/useOpenAddOnNavigate";
import { restoreLayer, storedBed, usePlantingLifecycle } from "@/hooks/usePlantingLifecycle";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { Card } from "@/components/ui/Card";
import { Menu } from "@/components/ui/Menu";
import { Tabs } from "@/components/ui/Tabs";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { useToast, useConfirmDelete } from "@/components/ui/Toast";
import type { Bed, CellPlanting, Garden, Planting, SiteBedObject } from "@/types/garden";
import { getFrostProtectionWeeks } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { generateShareUrl } from "@/lib/sharing";
import { importedBedIntercrops, importedBedPlantings } from "@/lib/plantings";
import { bedIntercrops, findPlanting, layeredPlantings, layerOf, type Layer } from "@/lib/layers";
import { replacedBy, rotationPredecessors } from "@/lib/bedReplaces";
import { intercropLayerFull, intercropMarks, marksOver, type IntercropMark } from "@/lib/intercropMarks";
import { bedAt, isSkippedPlan, seasonOf, suggestPlannedDate } from "@/lib/occupancy";
import { historySeasonCount } from "@/lib/lifecycle";
import { toISODate } from "@/lib/format";
import { getGardenSowingAgenda, getPlantableNow } from "@/lib/advisor";
import { usePointerFine } from "./usePointerFine";
import { validatePlacement, analyzeNeighbours, getCellConflicts, getPlacementHints } from "@/lib/placementValidation";
import { bedCellCm, bedLayout, isSquareFootprint, plantsInBed, plantsOnRows } from "@/lib/plantCounts";
import { bedFreeRoom, dropCell, findFreeSpot, FREE_PLANTING_KEYS, freeConflictPartners, freeIntercrops, freeNeighbours, rectKeys, stationRect, takenKeys, type FreePlanting } from "@/lib/freeBeds";
import type { CellConflict, ConflictPair } from "@/lib/placementValidation";
import type { FreeEditResult } from "./FreeBedCanvas";
import { FreePlantingEditor } from "./FreePlantingEditor";
import { usePlantingSize } from "./usePlantingSize";
import { recommendBedPlanting, getRecommendedPlants, type PlantingStrategy, type PlantingDirection } from "@/lib/bedRecommendation";
import { CropRotation } from "./CropRotation";
import { BedTimeline } from "./BedTimeline";
import { PlantPalette } from "./PlantPalette";
import { PrintBedLayout } from "./PrintBedLayout";
import { BedOverviewCard } from "./BedOverviewCard";
import { BedSensorStrip } from "./BedSensorStrip";
import { BedEditor } from "./BedEditor";
import { CellInspector } from "./CellInspector";
import { CellTimeline, useFocusRequest } from "./CellTimeline";
import { useCellTimeInfo } from "./useCellTimeInfo";
import { usePlanActions } from "./usePlanActions";
import { PlanningTimeBar, PlanModeBanner } from "./PlanningTimeBar";
import { formatAt, gardenSeasons, isPastMonth, monthRange, parseAt, seasonOpeningMonth, stepMonth } from "./planTime";
import { AutoFillDialog, BedDialog } from "./PlannerDialogs";
import type { BedDraft, BedReplacement } from "./bedDraft";
import { useBedSave } from "./useBedSave";
import { EndSeasonDialog } from "./EndSeasonDialog";
import { SeasonsList } from "./SeasonsList";
import { useTransientFeedback } from "./useTransientFeedback";
import { IntercropInspector, IntercropPaletteHeader, IntercropSection } from "./IntercropInspector";
import { useIntercropActions } from "./useIntercropActions";
import { useIntercropSelection } from "./useIntercropSelection";
import { PlantingDateDialog } from "./PlantingDateDialog";

/** What updateFields writes: the editors' and the inspectors' fields of one planting. */
type FieldUpdate = Pick<PlantingUpdate, "count" | "rowDirection" | "variety" | "notes" | "plantedDate" | "onePlant">;

type BedDialogState = { open: false } | { open: true; bedId?: string };

const NO_MARKS: IntercropMark[] = [];



export function GardenPlanner() {
  const { t } = useTranslation();
  const pointerFine = usePointerFine();
  const { formatLength, formatPlantingSize } = useFormat();
  const plantingSize = usePlantingSize();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    gardens, storedActiveGardenId, addGarden, setActiveGarden, updateBed, deleteBed, deleteGarden,
    setCell, updateCell, removeCell, togglePath, seasonArchives, gridCellSizeCm, lastFrostDate,
    duplicateGarden, duplicateBed, restoreBed, restoreGarden, setBedPlantings, clearBed, endSeason, replaceGarden, canCloneSite,
    placePlanting, addPlanting, updatePlanting, deletePlanting, setPlantingKeys, splitPlantingIntoRects,
  } = useStore(useShallow((s) => ({
    gardens: s.gardens, storedActiveGardenId: s.activeGardenId, addGarden: s.addGarden, setActiveGarden: s.setActiveGarden,
    updateBed: s.updateBed, deleteBed: s.deleteBed, deleteGarden: s.deleteGarden, setCell: s.setCell,
    updateCell: s.updateCell, removeCell: s.removeCell, togglePath: s.togglePath,
    seasonArchives: s.seasonArchives, gridCellSizeCm: s.gridCellSizeCm, lastFrostDate: s.lastFrostDate,
    duplicateGarden: s.duplicateGarden, duplicateBed: s.duplicateBed, restoreBed: s.restoreBed, restoreGarden: s.restoreGarden,
    setBedPlantings: s.setBedPlantings, clearBed: s.clearBed, endSeason: s.endSeason, replaceGarden: s.replaceGarden,
    canCloneSite: s.canCloneSite,
    placePlanting: s.placePlanting, addPlanting: s.addPlanting, updatePlanting: s.updatePlanting, deletePlanting: s.deletePlanting,
    setPlantingKeys: s.setPlantingKeys, splitPlantingIntoRects: s.splitPlantingIntoRects,
  })));
  const plants = usePlants();
  const plantMap = usePlantMap();
  const getPlantName = usePlantName();
  const { toast, confirm } = useToast();
  const confirmDelete = useConfirmDelete();
  const { pushUndo, undo, canUndo, guardUndo } = useUndo();

  // Fall back to the first garden: a stale selection must not hide the beds.
  const activeGarden = gardens.find((g) => g.id === storedActiveGardenId) ?? gardens[0];
  const activeGardenId = activeGarden?.id ?? null;

  // The open bed lives in the URL (?bed=…) so the back button returns to the overview.
  const bedParam = searchParams.get("bed");
  const openBed = activeGarden?.beds.find((b) => b.id === bedParam) ?? null;
  // The beds the open bed replaces (Bed.replaces): only the rotation advice reads them. Memoised per bed list.
  const rotationHistory = openBed && activeGarden ? rotationPredecessors(openBed, activeGarden.beds) : undefined;

  // The viewed month lives in the URL too (?at=YYYY-MM, absent = Now), next to ?bed=.
  const atParam = searchParams.get("at");
  const viewMonth = useMemo(() => parseAt(atParam), [atParam]);
  const ctx = useOccupancyCtx(activeGarden?.createdAt);
  const today = ctx.today;
  const pastView = viewMonth ? isPastMonth(viewMonth, today) : false;
  const setAt = useCallback((month: Date | null) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (month) next.set("at", formatAt(month)); else next.delete("at");
      return next;
    });
  }, [setSearchParams]);
  // A deep link (?bed=…) into another garden switches to that garden.
  useEffect(() => {
    if (!bedParam || openBed) return;
    const owner = gardens.find((g) => g.beds.some((b) => b.id === bedParam));
    if (owner) setActiveGarden(owner.id);
  }, [bedParam, openBed, gardens, setActiveGarden]);

  // --- Modes: inspect (default) · place (a palette plant is chosen) · path ---
  const [initialPlant] = useState<Plant | null>(() => {
    const id = (location.state as { placePlantId?: string } | null)?.placePlantId;
    return (id && plantMap.get(id)) || null;
  });
  // One bed, or a deep link into a bed (?bed=… from "Jetzt säen"): place right away; else pick the bed first.
  const singleBed = (activeGarden?.beds.length ?? 0) === 1 || !!openBed;
  const [placingPlant, setPlacingPlant] = useState<Plant | null>(singleBed ? initialPlant : null);
  // Square beds (design plant-counts §7.2): "One plant footprint" places one plant across a rectangle chosen by two
  // corners. Both reset when the bed, the viewed time or the placed crop changes.
  const [footprintMode, setFootprintMode] = useState(false);
  const [footprintCorner, setFootprintCorner] = useState<{ x: number; y: number } | null>(null);
  const footprintContext = `${bedParam ?? ""}|${atParam ?? ""}|${placingPlant?.id ?? ""}`;
  const [lastFootprintContext, setLastFootprintContext] = useState(footprintContext);
  if (footprintContext !== lastFootprintContext) {
    setLastFootprintContext(footprintContext);
    setFootprintMode(false);
    setFootprintCorner(null);
  }
  const [pathMode, setPathMode] = useState(false);
  const [inspectKey, setInspectKey] = useState<string | null>(null);
  const {
    intercropSel, setIntercropSel, intercropHost, setIntercropHost,
    intercropPick, setIntercropPick, intercropFocus, setIntercropFocus,
  } = useIntercropSelection(inspectKey);
  const timelineFocus = useFocusRequest();
  const [pendingPlant, setPendingPlant] = useState<Plant | null>(singleBed ? null : initialPlant);
  const [activeDragPlant, setActiveDragPlant] = useState<Plant | null>(null);
  const [feedbackState, setFeedback] = useTransientFeedback();
  const feedback = feedbackState?.text ?? null;
  // 1 = the bed fits its column (BedGrid measures); zoom scales from there.
  const [zoom, setZoom] = useState(1);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Mobile sheet height: "peek" keeps the bed visible (actions only), "full" shows everything.
  const [sheetFull, setSheetFull] = useState(false);

  const [bedDialog, setBedDialog] = useState<BedDialogState>({ open: false });
  // "Beet hinzufügen" from other pages (useAddBed) lands here with the dialog open.
  useOpenAddOnNavigate(useCallback(() => setBedDialog({ open: true }), [setBedDialog]));
  const [autoFillBedId, setAutoFillBedId] = useState<string | null>(null);
  const [newGardenOpen, setNewGardenOpen] = useState(false);
  const [gardenName, setGardenName] = useState("");
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [showPrint, setShowPrint] = useState(false);
  const [endSeasonOpen, setEndSeasonOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Leaving or switching the bed (also via the URL / browser back) resets the
  // per-bed modes. The plant being placed belongs to the bed it was picked in:
  // it only survives the step from the overview into a bed (a plant chosen
  // there, or a deep link), never a switch to another bed.
  const [prevBedParam, setPrevBedParam] = useState(bedParam);
  if (prevBedParam !== bedParam) {
    setPrevBedParam(bedParam);
    setInspectKey(null);
    setPathMode(false);
    setSheetOpen(false);
    if (!bedParam || prevBedParam) setPlacingPlant(null);
    setZoom(1);
  }

  // Past months are read only: path mode does not apply there.
  const mode = pathMode && !pastView ? "path" : placingPlant ? "place" : "inspect";

  const openBedById = useCallback((bedId: string) => {
    setZoom(1);
    setInspectKey(null);
    setPathMode(false);
    setFeedback(null);
    if (pendingPlant) {
      setPlacingPlant(pendingPlant);
      setPendingPlant(null);
    }
    // The viewed month stays when another bed opens.
    setSearchParams((prev) => {
      const next = new URLSearchParams({ bed: bedId });
      const at = prev.get("at");
      if (at) next.set("at", at);
      return next;
    });
  }, [pendingPlant, setSearchParams, setZoom, setInspectKey, setPathMode, setFeedback, setPlacingPlant, setPendingPlant]);

  // Property map links (§10): only for a garden with a map this build can edit.
  const site = activeGarden?.site;
  const hasMap = site?.version === 1;
  const placedOnMap = useMemo(
    () => new Set(hasMap ? site.objects.flatMap((o) => (o.kind === "bed" ? [o.bedId] : [])) : []),
    [hasMap, site],
  );
  const showOnMap = useCallback((bedId: string) => navigate(`/map?focus=${encodeURIComponent(bedId)}`), [navigate]);

  const closeBed = useCallback(() => {
    setPlacingPlant(null);
    setPathMode(false);
    setInspectKey(null);
    setSheetOpen(false);
    setSearchParams((prev) => {
      const at = prev.get("at");
      return at ? new URLSearchParams({ at }) : new URLSearchParams();
    });
  }, [setSearchParams, setPlacingPlant, setPathMode, setInspectKey, setSheetOpen]);

  // Deep link from the plant detail page: navigate("/planner", { state: { placePlantId } }).
  // Read once on mount; with a single bed placing starts right away, otherwise
  // the overview asks for a bed first.
  const placePlantId = (location.state as { placePlantId?: string } | null)?.placePlantId;
  useEffect(() => {
    if (!placePlantId) return;
    const beds = activeGarden?.beds ?? [];
    navigate({ pathname: location.pathname, search: beds.length === 1 ? `?bed=${beds[0].id}` : location.search }, { replace: true, state: null });
  }, [placePlantId, activeGarden, navigate, location.pathname, location.search]);

  // Close the print view via the custom event from PrintBedLayout
  useEffect(() => {
    const handler = () => setShowPrint(false);
    window.addEventListener("close-print-view", handler);
    return () => window.removeEventListener("close-print-view", handler);
  }, []);

  // Keyboard: Esc leaves the current mode step by step, Ctrl/Cmd+Z undoes.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) {
        if (placingPlant) setPlacingPlant(null);
        else if (pathMode) setPathMode(false);
        else if (intercropHost) setIntercropHost(null);
        else if (intercropSel) { setIntercropFocus(intercropSel.id); setIntercropSel(null); }
        else if (inspectKey) setInspectKey(null);
      }
      if (!typing && (e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [placingPlant, pathMode, inspectKey, intercropHost, intercropSel, setIntercropHost, setIntercropSel, setIntercropFocus, undo]);

  // --- The bed at the viewed month (design §4.1) ------------------------------
  // Now: the stored bed, exactly as before. A month: bedAt's view, an ordinary
  // Bed whose cells are what stands in each cell that month (display and
  // checks only, never written back).
  const view = useMemo(() => {
    if (!openBed || !viewMonth) return null;
    const [from, to] = monthRange(viewMonth);
    return bedAt(openBed, from, to, ctx);
  }, [openBed, viewMonth, ctx]);
  const shownBed = view?.bed ?? openBed;
  const timeInfo = useCellTimeInfo(openBed, view, ctx, rotationHistory);

  // --- Analysis of the shown bed --------------------------------------------
  const frostWeeks = openBed ? getFrostProtectionWeeks(openBed) : 0;
  // Free beds: per planting, by the distance between their rectangles in cm (design plant-counts §5);
  // the per-cell analysis is meaningless at 10 cm.
  const openFree = !!openBed && bedLayout(openBed) === "free";
  // Intercrops at the viewed time (design intercropping §8.1, free beds §8.2). A bed without any gets one shared
  // empty map, so it renders exactly as before.
  const icMarks = useMemo(
    () => (openBed ? intercropMarks(openBed, viewMonth ? monthRange(viewMonth) : null, ctx) : null),
    [openBed, viewMonth, ctx],
  );
  // Free beds: each intercrop shown at the viewed time once, with its mark (the canvas draws them; selection finds them
  // by id, so a move does not lose it). Now: the growing ones are drawn; a month: every intercrop of that month.
  const freeIcMarks = useMemo(() => {
    const byId = new Map<string, IntercropMark>();
    if (!openFree || !icMarks) return byId;
    for (const list of icMarks.values()) for (const m of list) if (!byId.has(m.planting.id)) byId.set(m.planting.id, m);
    return byId;
  }, [openFree, icMarks]);
  const freeIcStanding = useMemo(
    () => [...freeIcMarks.values()].flatMap((m) => (viewMonth || m.status === "growing" ? [m.planting] : [])),
    [freeIcMarks, viewMonth],
  );
  const freeAnalysis = useMemo(
    () => (shownBed && openFree
      ? freeNeighbours(shownBed.cells, plantMap, bedCellCm(shownBed, gridCellSizeCm), freeIntercrops(shownBed, freeIcStanding))
      : null),
    [shownBed, openFree, plantMap, gridCellSizeCm, freeIcStanding],
  );
  const freePartners = useMemo(() => (freeAnalysis ? freeConflictPartners(freeAnalysis.conflicts) : undefined), [freeAnalysis]);
  const analysis = useMemo((): { conflicts: ConflictPair[]; companionPairs: number } => {
    if (freeAnalysis) {
      // One pair per two plantings, at their anchors: the conflict list selects the first.
      return {
        conflicts: freeAnalysis.conflicts.map((c) => ({ a: { x: c.a.x, y: c.a.y, plantId: c.a.plantId }, b: { x: c.b.x, y: c.b.y, plantId: c.b.plantId } })),
        companionPairs: freeAnalysis.companionPairs,
      };
    }
    return shownBed ? analyzeNeighbours(shownBed, plantMap) : { conflicts: [], companionPairs: 0 };
  }, [freeAnalysis, shownBed, plantMap]);
  const conflictMap = useMemo(() => {
    if (!freeAnalysis || !shownBed || !freePartners) return getCellConflicts(analysis.conflicts);
    // Free beds: every key of a planting carries its partners, so the inspector finds them from any key.
    const map = new Map<string, CellConflict>();
    for (const c of shownBed.cells) {
      const partners = c.plantingId !== undefined ? freePartners.get(c.plantingId) : undefined;
      if (partners) map.set(`${c.cellX}-${c.cellY}`, { sides: [], diagonal: false, partners });
    }
    return map;
  }, [freeAnalysis, freePartners, shownBed, analysis]);
  const hints = useMemo(
    () => (shownBed && placingPlant && !openFree ? getPlacementHints(placingPlant.id, shownBed, plantMap) : undefined),
    [shownBed, placingPlant, openFree, plantMap],
  );
  // In a bed: that bed's type and protection. On the overview: the union of all beds of the
  // garden (the same agenda as "Heute" and the calendar), so it never says less than a bed would.
  const plantableNow = useMemo(
    () => openBed
      ? getPlantableNow(plants, lastFrostDate, { frostProtectionWeeks: frostWeeks, environmentType: openBed.environmentType })
      : getGardenSowingAgenda(plants, lastFrostDate, (activeGarden?.beds ?? []).map((b) => ({
          id: b.id, name: b.name, environmentType: b.environmentType ?? "outdoor_bed", frostProtectionWeeks: getFrostProtectionWeeks(b),
          ...bedFreeRoom(b, gridCellSizeCm),
          plantIds: [...new Set(b.cells.map((c) => c.plantId))],
        }))).now.filter((r) => r.action !== "sow_indoors"),
    [plants, lastFrostDate, frostWeeks, openBed, activeGarden?.beds, gridCellSizeCm],
  );
  const bedFitIds = useMemo(
    () => (shownBed ? getRecommendedPlants(shownBed, plants, { gridCellSizeCm: bedCellCm(shownBed, gridCellSizeCm), lastFrostDate }).map((r) => r.plant.id) : []),
    [shownBed, plants, gridCellSizeCm, lastFrostDate],
  );

  const resolveParams = useCallback((params?: Record<string, string | number>): Record<string, string | number> => {
    if (!params) return {};
    const resolved = { ...params };
    if (typeof resolved.plant === "string") resolved.plant = getPlantName(resolved.plant);
    if (typeof resolved.neighbor === "string") resolved.neighbor = getPlantName(resolved.neighbor);
    // Distances come in cm: shown in the user's unit ("30 cm", "12 in").
    for (const k of ["spacing", "actual"] as const) if (typeof resolved[k] === "number") resolved[k] = formatLength(resolved[k] as number);
    return resolved;
  }, [getPlantName, formatLength]);

  /** Validate and place; returns false when refused (feedback explains why). */
  const placeAt = useCallback((bed: Bed, plantId: string, x: number, y: number): boolean => {
    if (!activeGardenId) return false;
    if ((bed.paths ?? []).includes(`${x}-${y}`)) {
      setFeedback(t("planner.onPath"));
      return false;
    }
    const result = validatePlacement(plantId, x, y, bed, plantMap, bedCellCm(bed, gridCellSizeCm));
    const error = result.issues.find((i) => i.severity === "error");
    if (error) {
      setFeedback(t(error.messageKey, resolveParams(error.messageParams)));
      return false;
    }
    const gid = activeGardenId;
    const bedId = bed.id;
    const before = bed.plantings;
    setCell(gid, bedId, { cellX: x, cellY: y, plantId, plantedDate: toISODate() });
    const revert = () => useStore.getState().setBedPlantings(gid, bedId, before);
    pushUndo({ label: "place", undo: revert });
    // Unfavourable neighbours: placed anyway, with a hint and a one-tap undo.
    const neighbour = result.issues.find((i) => i.type === "antagonist" && i.messageKey === "validation.antagonistDirect");
    if (neighbour) {
      toast(t(neighbour.messageKey, resolveParams(neighbour.messageParams)), "warning", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
      setFeedback(null);
    } else {
      setFeedback(result.issues.length > 0 ? t(result.issues[0].messageKey, resolveParams(result.issues[0].messageParams)) : null);
    }
    return true;
  }, [activeGardenId, plantMap, gridCellSizeCm, setCell, pushUndo, guardUndo, t, resolveParams, setFeedback, toast]);

  /**
   * A new planting on exactly `keys` (a rectangle: a free bed's station, a square bed's one-plant footprint): growing
   * now, or in a month view a plan for that month (suggestPlannedDate, never before today). One undo step that puts
   * the bed's plantings back. Returns the undo, or null when the store refused (its notice says why).
   */
  const placeRect = useCallback((bed: Bed, plantId: string, keys: string[], onePlant?: true): (() => void) | null => {
    if (!activeGardenId) return null;
    const gid = activeGardenId;
    const before = bed.plantings;
    const extra = onePlant ? { onePlant } : {};
    let id: string | null;
    if (viewMonth) {
      const today = toISODate(ctx.today);
      const date = suggestPlannedDate(bed, plantId, keys, viewMonth, ctx);
      id = addPlanting(gid, bed.id, { plantId, cells: keys, plannedDate: date < today ? today : date, ...extra });
    } else {
      id = placePlanting(gid, bed.id, { plantId, cells: keys, plantedDate: toISODate(), ...extra });
    }
    if (!id) return null;
    const revert = () => useStore.getState().setBedPlantings(gid, bed.id, before);
    pushUndo({ label: viewMonth ? "plan" : "place", undo: revert });
    return revert;
  }, [activeGardenId, viewMonth, ctx, addPlanting, placePlanting, pushUndo]);

  /**
   * Free beds, stage 3a (design plant-counts §7.3): the crop gets one station's rectangle
   * (stationRect) at `at` when that ground is free, else at the first free spot. Now: a
   * growing planting; a month view: a plan for that month. Undo restores the bed's plantings.
   */
  const placeFree = useCallback((bed: Bed, plantId: string, at?: { x: number; y: number }): boolean => {
    if (!activeGardenId) return false;
    if (pastView) {
      setFeedback(t("planner.plan.pastReadOnly"));
      return false;
    }
    const cm = bedCellCm(bed, gridCellSizeCm);
    const size = stationRect(plantMap.get(plantId), cm, bed);
    const sizeText = formatPlantingSize(size.w * cm, size.h * cm);
    // What stands on the ground at the viewed time: today's crops, or the month's.
    const rows = viewMonth && view && bed.id === openBed?.id ? view.bed.cells : bed.cells;
    const spot = findFreeSpot(bed, takenKeys(bed, rows), size, at);
    if (!spot) {
      setFeedback(t("planner.free.noRoom", { size: sizeText }));
      return false;
    }
    // Refused by the bed's byte budget: the store's notice says why.
    if (!placeRect(bed, plantId, rectKeys(spot))) return false;
    setFeedback(t("planner.free.placed", { plant: getPlantName(plantId), size: sizeText }), "info");
    return true;
  }, [activeGardenId, pastView, gridCellSizeCm, plantMap, formatPlantingSize, viewMonth, view, openBed?.id, placeRect, setFeedback, t, getPlantName]);

  /**
   * The free-bed editor (design plant-counts §7.3): a planting moved, resized or rotated
   * to `keys`. One undo step per edit; the selection follows the planting.
   */
  const editFree = useCallback((plantingId: string, keys: string[], turned = false): FreeEditResult => {
    if (!activeGardenId || !openBed || pastView) return { ok: false, refusal: "invalid" };
    const gid = activeGardenId;
    const bedId = openBed.id;
    // Either layer (design intercropping §8.2): undo puts that layer back, the other stays as it is.
    const layer = findPlanting(openBed, plantingId)?.layer ?? "main";
    const before = layerOf(openBed, layer);
    const result = setPlantingKeys(gid, bedId, plantingId, keys, { turned });
    if (result === "unchanged") return { ok: true };
    if (result !== "ok") return { ok: false, refusal: result === "invalid" ? "taken" : result };
    // Undo puts the planting back and, with it, the inspector (and a selected intercrop) on the cell it had.
    const inspectedBefore = inspectKey;
    const selBefore = layer === "intercrop" ? intercropSel : null;
    pushUndo({
      label: "edit",
      undo: () => {
        restoreLayer(gid, bedId, layer, before);
        setInspectKey(inspectedBefore);
        if (selBefore) setIntercropSel(selBefore);
      },
    });
    const bed = storedBed(gid, bedId);
    const stored = bed ? findPlanting(bed, plantingId)?.planting : undefined;
    if (stored && inspectKey !== null) {
      // The selection follows the planting; a selected intercrop stays selected at its new first key.
      setInspectKey(stored.cells[0]);
      if (layer === "intercrop" && intercropSel?.id === plantingId) setIntercropSel({ id: plantingId, key: stored.cells[0] });
    }
    return { ok: true };
  }, [activeGardenId, openBed, pastView, setPlantingKeys, pushUndo, inspectKey, intercropSel, setIntercropSel]);

  /**
   * Field edits of one planting, in any bed (design plant-counts §7.4): plants and arrangement from the editors,
   * variety, notes and planted date from the inspectors. Each is an undo step, so an earlier step's undo (it puts the
   * whole layer back) never takes a later edit with it (#125); a run of edits of the same field (typing, − / +) is one
   * step, and a write that changes nothing is none.
   */
  const updateFields = useCallback((plantingId: string, updates: FieldUpdate) => {
    if (!activeGardenId || !openBed) return;
    const gid = activeGardenId;
    const bedId = openBed.id;
    const current = storedBed(gid, bedId);
    const found = current ? findPlanting(current, plantingId) : null;
    if (!current || !found) return;
    const before = layerOf(current, found.layer);
    updatePlanting(gid, bedId, plantingId, updates);
    const bed = storedBed(gid, bedId);
    const after = bed ? findPlanting(bed, plantingId)?.planting : undefined;
    const fields = Object.keys(updates) as (keyof FieldUpdate)[];
    if (!after || fields.every((k) => JSON.stringify(after[k]) === JSON.stringify(found.planting[k]))) return;
    pushUndo({ label: "edit", coalesce: `planting:${plantingId}:${fields.sort().join(",")}`, undo: () => restoreLayer(gid, bedId, found.layer, before) });
  }, [activeGardenId, openBed, updatePlanting, pushUndo]);

  /**
   * A change to one layer of the open bed as an undo step, when it changed anything: the cell edits of classic and
   * square beds (`coalesce` per cell and field, as updateFields) and "This square only". `afterUndo` puts back what the
   * change moved elsewhere (a selection).
   */
  const withLayerUndo = useCallback(<T,>(layer: Layer, label: string, coalesce: string | undefined, change: () => T, afterUndo?: () => void): T | undefined => {
    if (!activeGardenId || !openBed) return undefined;
    const gid = activeGardenId;
    const bedId = openBed.id;
    const current = storedBed(gid, bedId);
    if (!current) return undefined;
    const before = layerOf(current, layer);
    const result = change();
    const bed = storedBed(gid, bedId);
    if (bed && layerOf(bed, layer) !== before) {
      pushUndo({ label, coalesce, undo: () => { restoreLayer(gid, bedId, layer, before); afterUndo?.(); } });
    }
    return result;
  }, [activeGardenId, openBed, pushUndo]);

  const splitFree = useCallback((plantingId: string) => {
    if (!activeGardenId || !openBed) return;
    const gid = activeGardenId;
    const bedId = openBed.id;
    // Within the planting's layer (design intercropping §8.2).
    const layer = findPlanting(openBed, plantingId)?.layer ?? "main";
    const before = layerOf(openBed, layer);
    const ids = splitPlantingIntoRects(gid, bedId, plantingId);
    if (!ids) return;
    pushUndo({ label: "split", undo: () => restoreLayer(gid, bedId, layer, before) });
    const bed = storedBed(gid, bedId);
    const first = bed ? findPlanting(bed, ids[0])?.planting : undefined;
    if (first) {
      setInspectKey(first.cells[0]);
      if (layer === "intercrop") setIntercropSel({ id: first.id, key: first.cells[0] });
    }
    setFeedback(t("planner.free.splitDone", { count: ids.length }), "info");
  }, [activeGardenId, openBed, splitPlantingIntoRects, pushUndo, setFeedback, t, setIntercropSel]);

  const { planAt, planNext, offerPlanAfter, changePlan } = usePlanActions({
    gardenId: activeGardenId, openBed, viewMonth, view, ctx, gridCellSizeCm, placingPlantId: placingPlant?.id ?? null,
    pushUndo, guardUndo, setFeedback, resolveParams,
  });
  const lifecycle = usePlantingLifecycle({ pushUndo });
  const intercropActions = useIntercropActions({ gardenId: activeGardenId, pushUndo, guardUndo });

  /**
   * Mobile: keep the selected cell visible between the top bar and the sheet.
   * Runs after the sheet has rendered, so its real height is known.
   */
  const [revealKey, setRevealKey] = useState<string | null>(null);
  const revealCell = useCallback((x: number, y: number) => {
    if (window.innerWidth >= 768) return;
    setSheetFull(false);
    setRevealKey(`${x}-${y}-${Date.now()}`);
  }, [setSheetFull, setRevealKey]);
  useEffect(() => {
    if (!revealKey) return;
    const [x, y] = revealKey.split("-");
    const frame = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-x="${x}"][data-y="${y}"]`);
      const main = el?.closest("main");
      const sheet = document.querySelector<HTMLElement>("[data-planner-sheet]");
      if (!el || !main || !sheet) return;
      const cell = el.getBoundingClientRect();
      // Banner and mode bar stick to the top of <main>; the cell must show below them.
      const stuck = document.querySelector("[data-bed-top]")?.getBoundingClientRect().bottom ?? 0;
      const top = Math.max(main.getBoundingClientRect().top, stuck) + 8;
      const bottom = sheet.getBoundingClientRect().top - 12;
      if (cell.top >= top && cell.bottom <= bottom) return;
      // Centre the cell in the visible strip above the sheet.
      main.scrollBy({ top: cell.top + cell.height / 2 - (top + bottom) / 2, behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [revealKey]);

  /** Mobile: after picking a plant, show the bed (the sheet collapses). */
  const revealGrid = useCallback(() => {
    if (window.innerWidth >= 768) return;
    // Scroll <main> only, and keep the bed header (name, mode) in view above the grid.
    requestAnimationFrame(() => {
      const main = document.getElementById("main");
      const anchor = document.querySelector("[data-bed-header]") ?? document.querySelector("[data-bed-grid]");
      if (!main || !anchor) return;
      main.scrollBy({ top: anchor.getBoundingClientRect().top - main.getBoundingClientRect().top - 8, behavior: "smooth" });
    });
  }, []);

  /**
   * "One plant footprint" (design plant-counts §7.2): the first tap picks a free corner, the second the opposite one
   * (the same square: 1 × 1). The rectangle must be free of crops and paths at the viewed time, at most
   * FREE_PLANTING_KEYS squares; every square is checked like placeAt (an error refuses, a bad neighbour is placed with a
   * warning and a one-tap undo).
   */
  const chooseSquareCorner = (bed: Bed, plantId: string, x: number, y: number) => {
    if (!activeGardenId || pastView) return;
    // What stands on the ground at the viewed time (a month view: that month's crops).
    const shown = bed.id === openBed?.id && shownBed ? shownBed : bed;
    const taken = takenKeys(bed, shown.cells);
    if (!footprintCorner) {
      if (taken.has(`${x}-${y}`)) {
        setFeedback(t("planner.footprint.firstTaken"));
        return;
      }
      setFootprintCorner({ x, y });
      setFeedback(t("planner.footprint.firstChosen", { row: y + 1, col: x + 1 }), "info");
      return;
    }
    const w = Math.abs(x - footprintCorner.x) + 1;
    const h = Math.abs(y - footprintCorner.y) + 1;
    if (w * h > FREE_PLANTING_KEYS) {
      setFeedback(t("planner.footprint.tooLarge"));
      return;
    }
    const x0 = Math.min(x, footprintCorner.x);
    const y0 = Math.min(y, footprintCorner.y);
    const keys = rectKeys({ x: x0, y: y0, w, h });
    if (keys.some((key) => taken.has(key))) {
      setFeedback(t("planner.footprint.noRoom"));
      return;
    }
    // Only the rectangle's edge squares: every neighbour outside it is at least as close to the nearest edge square as
    // to any inner one (on both axes), so the inner squares add no other issue. Each distinct issue once.
    const cm = bedCellCm(bed, gridCellSizeCm);
    const seen = new Set<string>();
    const issues = keys.flatMap((key) => {
      const [kx, ky] = key.split("-").map(Number);
      if (kx !== x0 && kx !== x0 + w - 1 && ky !== y0 && ky !== y0 + h - 1) return [];
      return validatePlacement(plantId, kx, ky, shown, plantMap, cm).issues.filter((i) => {
        const id = JSON.stringify([i.messageKey, i.messageParams]);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    });
    const error = issues.find((i) => i.severity === "error");
    if (error) {
      setFeedback(t(error.messageKey, resolveParams(error.messageParams)));
      return;
    }
    const revert = placeRect(bed, plantId, keys, true);
    if (!revert) {
      setFeedback(t("planner.footprint.noRoom"));
      return;
    }
    setFootprintCorner(null);
    // As placeAt: a bad neighbour comes as a toast with undo; any other issue stays in the mode line.
    const neighbour = issues.find((i) => i.type === "antagonist" && i.messageKey === "validation.antagonistDirect");
    if (neighbour) {
      toast(t(neighbour.messageKey, resolveParams(neighbour.messageParams)), "warning", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
      setFeedback(null);
    } else if (issues.length > 0) {
      setFeedback(t(issues[0].messageKey, resolveParams(issues[0].messageParams)));
    } else {
      setFeedback(t("planner.footprint.placed", { plant: getPlantName(plantId), columns: w, rows: h, count: w * h }), "info");
    }
  };

  // One handler for every cell tap; what it does depends on the mode.
  const handleActivate = (x: number, y: number) => {
    const bed = openBed;
    if (!bed || !activeGardenId) return;
    const key = `${x}-${y}`;
    // What the cell shows: today's crop, or the month's planting.
    const cell = (shownBed ?? bed).cells.find((c) => c.cellX === x && c.cellY === y);

    if (mode === "path") {
      if (bed.plantings.some((p) => p.status !== "cleared" && p.cells.includes(key) && isSquareFootprint(bed, p))) {
        setFeedback(t("planner.footprint.removeFirst"));
        return;
      }
      // A path also drops plans (and intercrop keys) from the cell: undo restores this bed's paths
      // and both planting layers (design §4.5, intercropping §4).
      const gid = activeGardenId;
      const bedId = bed.id;
      const before = { paths: bed.paths ?? [], plantings: bed.plantings, intercrops: bedIntercrops(bed) };
      togglePath(gid, bedId, x, y);
      pushUndo({ label: "path", undo: () => {
        const { updateBed: update, setBedPlantings: setPlantings } = useStore.getState();
        update(gid, bedId, { paths: before.paths });
        setPlantings(gid, bedId, before.plantings, before.intercrops);
      } });
      return;
    }
    if (placingPlant) {
      if (footprintMode && !pastView && bedLayout(bed) === "squares") {
        chooseSquareCorner(bed, placingPlant.id, x, y);
        return;
      }
      if (cell) {
        // Tapping a planted cell never overwrites it: it switches to inspecting that cell.
        setPlacingPlant(null);
        setInspectKey(key);
        setSheetOpen(true);
        revealCell(x, y);
        return;
      }
      if (bedLayout(bed) === "free") placeFree(bed, placingPlant.id, { x, y });
      else if (viewMonth) planAt(placingPlant.id, x, y);
      else placeAt(bed, placingPlant.id, x, y);
      return;
    }
    // Plans in the cell open its timeline too: Now only for upcoming plans, a month for any planting. So do intercrops.
    const hasPlans = bed.plantings.some((p) => p.cells.includes(key) && (viewMonth ? !isSkippedPlan(p) : p.status === "planned"));
    const hasIntercrops = !!icMarks?.get(key)?.length;
    if (cell || hasPlans || hasIntercrops) {
      // A tap selects the cell's main crop: with an intercrop of this cell selected, it goes back to the main crop.
      if (intercropSel && intercropSel.key === key && inspectKey === key) {
        setIntercropSel(null);
        return;
      }
      setInspectKey((prev) => (prev === key ? null : key));
      setSheetOpen(true);
      revealCell(x, y);
    } else {
      setInspectKey(null);
      setFeedback(t("planner.pickPlantFirst"));
      setSheetOpen(true);
      setSheetFull(true);
    }
  };
  // Stable callback for the memoised cells; always calls the latest handler.
  const activateRef = useRef(handleActivate);
  useLayoutEffect(() => { activateRef.current = handleActivate; });
  const onActivate = useCallback((x: number, y: number) => activateRef.current(x, y), []);

  const selectPaletteItem = useCallback((plant: Plant) => {
    setPathMode(false);
    setInspectKey(null);
    setFeedback(null);
    setPlacingPlant((prev) => (prev?.id === plant.id ? null : plant));
    setSheetOpen(false);
    revealGrid();
  }, [revealGrid, setPathMode, setInspectKey, setFeedback, setPlacingPlant, setSheetOpen]);

  const plantMore = useCallback((plant: Plant) => {
    setInspectKey(null);
    setPathMode(false);
    setPlacingPlant(plant);
    setSheetOpen(false);
    revealGrid();
  }, [revealGrid, setInspectKey, setPathMode, setPlacingPlant, setSheetOpen]);

  // --- DnD ---------------------------------------------------------------
  const handleDragStart = (event: DragStartEvent) => {
    const plantId = event.active.data.current?.plantId as string | undefined;
    const plant = plantId ? plantMap.get(plantId) ?? null : null;
    setActiveDragPlant(plant);
    // Intercrop mode stays until the drop: on the host planting it picks the intercrop (handleDragEnd).
    if (plant && icHost) {
      setSheetOpen(false);
      return;
    }
    if (plant) {
      setPathMode(false);
      setInspectKey(null);
      setPlacingPlant(plant);
      setSheetOpen(false);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragPlant(null);
    const { active, over } = event;
    const plantId = active.data.current?.plantId as string | undefined;
    const bedId = over?.data.current?.bedId as string | undefined;
    // Intercrop mode (design intercropping §8.1): a drop on a key of the host planting picks the intercrop (its date
    // dialog follows); a drop anywhere else ends the mode first and places as usual.
    if (icHost && plantId) {
      const plant = plantMap.get(plantId);
      // A free bed's canvas has no cells to drop on: the cell under the dragged item's centre.
      const at = over?.data.current?.free && openBed ? dropCell(active.rect.current.translated, over.rect, openBed) : undefined;
      const key = at ? `${at.x}-${at.y}` : over ? `${over.data.current?.x}-${over.data.current?.y}` : null;
      if (plant && bedId === openBed?.id && key && icHost.cells.includes(key)) {
        setIntercropPick(plant);
        setSheetOpen(true);
        return;
      }
      setIntercropHost(null);
      setIntercropPick(null);
      setPathMode(false);
      setInspectKey(null);
      setPlacingPlant(plant ?? null);
    }
    // A free bed's canvas: the crop goes where it was dropped (its centre), or the first free spot.
    if (plantId && bedId && over?.data.current?.free) {
      const bed = activeGarden?.beds.find((b) => b.id === bedId);
      if (!bed) return;
      placeFree(bed, plantId, dropCell(active.rect.current.translated, over.rect, bed));
      return;
    }
    const x = over?.data.current?.x as number | undefined;
    const y = over?.data.current?.y as number | undefined;
    if (!plantId || !bedId || x === undefined || y === undefined) return;
    const bed = activeGarden?.beds.find((b) => b.id === bedId);
    if (!bed) return;
    if (footprintMode && !pastView && bed.id === openBed?.id && bedLayout(bed) === "squares") {
      // A corner belongs to the crop being placed: dragging that crop picks the next corner; another crop drops as
      // usual (one square) and drops the corner chosen for the first one.
      if (plantId === placingPlant?.id) {
        chooseSquareCorner(bed, plantId, x, y);
        return;
      }
      setFootprintCorner(null);
    }
    // A month view plans, also on top of a crop (the overlap is reported, not refused).
    if (viewMonth && bed.id === openBed?.id) {
      planAt(plantId, x, y);
      return;
    }
    if (bed.cells.some((c) => c.cellX === x && c.cellY === y)) {
      offerPlanAfter(bed, plantId, x, y);
      return;
    }
    placeAt(bed, plantId, x, y);
  };

  // Touch: a short press-and-hold starts a drag, a swipe still scrolls.
  // Mouse: a few pixels of movement, so plain clicks keep selecting.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor),
  );

  // --- Bed actions ---------------------------------------------------------
  const findBed = useCallback((bedId: string) => activeGarden?.beds.find((b) => b.id === bedId), [activeGarden]);

  const handleDeleteBed = useCallback(async (bedId: string) => {
    const garden = activeGarden;
    const bed = findBed(bedId);
    if (!garden || !bed) return;
    // A bed with history takes it along: the confirmation says how many seasons.
    const historySeasons = historySeasonCount(bed, ctx);
    // A bed that replaces it (Bed.replaces) loses that history for its rotation hints too.
    const successor = historySeasons > 0 ? replacedBy(bed.id, garden.beds)[0] : undefined;
    const message = historySeasons > 0
      ? t("planner.confirmDeleteBedHistory", { name: bed.name, count: historySeasons })
        + (successor ? ` ${t("planner.confirmDeleteBedReplaced", { name: successor.name || t("planner.bed") })}` : "")
      : t("planner.confirmDeleteBed", { name: bed.name });
    if (!(await confirm(message, { confirmLabel: t("common.delete") }))) return;
    const index = garden.beds.findIndex((b) => b.id === bedId);
    // The map placement goes with the bed; undo brings it back.
    const placement = garden.site?.objects?.find((o): o is SiteBedObject => o.kind === "bed" && o.bedId === bedId);
    deleteBed(garden.id, bedId);
    setBedDialog({ open: false });
    if (bedParam === bedId) closeBed();
    toast(t("planner.bedDeleted", { name: bed.name }), "success", {
      action: { label: t("common.undo"), onClick: () => restoreBed(garden.id, bed, index, placement) },
    });
  }, [activeGarden, findBed, confirm, t, deleteBed, bedParam, closeBed, toast, restoreBed, setBedDialog, ctx]);

  const handleDuplicateBed = useCallback((bedId: string) => {
    if (!activeGardenId) return;
    // A free bed over its byte budget is not copied; the store's notice says why.
    if (!duplicateBed(activeGardenId, bedId)) return;
    toast(t("planner.bedDuplicated"), "success");
  }, [activeGardenId, duplicateBed, toast, t]);

  // Clear (design §4.4): every growing crop goes into the bed's history today; plans stay.
  const handleClearBed = async (bed: Bed) => {
    if (!activeGardenId) return;
    if (!(await confirm(t("planner.confirmClearBed", { name: bed.name }), { confirmLabel: t("planner.clearBed"), danger: false }))) return;
    const gid = activeGardenId;
    // Both layers: clearing the bed clears its intercrops too (design intercropping §4).
    const before = bed.plantings;
    const beforeIc = bedIntercrops(bed);
    // One write; crops entered with a future planting day stay (they offer "turn into plan").
    clearBed(gid, bed.id, toISODate(ctx.today));
    const stored = useStore.getState().gardens.find((g) => g.id === gid)?.beds.find((b) => b.id === bed.id);
    if (!stored || (stored.plantings === before && bedIntercrops(stored) === beforeIc)) {
      // Only crops with a future planting day: nothing cleared, nothing to undo.
      toast(t("planner.nothingCleared"), "info");
      return;
    }
    setInspectKey(null);
    const revert = () => setBedPlantings(gid, bed.id, before, beforeIc);
    pushUndo({ label: "clear", undo: revert });
    toast(t("planner.bedCleared"), "success", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
  };

  const handleRemoveCell = useCallback((cell: CellPlanting) => {
    if (!activeGardenId || !openBed) return;
    const gid = activeGardenId;
    const bedId = openBed.id;
    const before = openBed.plantings;
    const planting = openBed.plantings.find((p) => p.id === cell.plantingId && p.status === "growing");
    if (planting && (bedLayout(openBed) === "free" || isSquareFootprint(openBed, planting))) deletePlanting(gid, bedId, planting.id);
    else removeCell(gid, bedId, cell.cellX, cell.cellY);
    setInspectKey(null);
    toast(t("planner.plantRemoved", { name: getPlantName(cell.plantId) }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(() => useStore.getState().setBedPlantings(gid, bedId, before)) },
    });
  }, [activeGardenId, openBed, removeCell, deletePlanting, toast, t, getPlantName, setInspectKey, guardUndo]);

  /** Delete on a selected free-bed planting (design plant-counts §7.4): removed at once, with an undo toast. */
  const removeFree = useCallback((g: FreePlanting) => {
    if (!activeGardenId || !openBed || g.plantingId === undefined || pastView) return;
    // An intercrop goes with its own undo toast; the selection goes back to the main crop (design intercropping §8.2).
    const ic = g.layer === "intercrop" ? findPlanting(openBed, g.plantingId) : null;
    if (ic?.layer === "intercrop") {
      setIntercropSel(null);
      intercropActions.remove(openBed.id, ic.planting);
      return;
    }
    const gid = activeGardenId;
    const bedId = openBed.id;
    const before = openBed.plantings;
    deletePlanting(gid, bedId, g.plantingId);
    setInspectKey(null);
    toast(t("planner.plantRemoved", { name: getPlantName(g.plantId) }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(() => restoreLayer(gid, bedId, "main", before)) },
    });
  }, [activeGardenId, openBed, pastView, deletePlanting, toast, t, getPlantName, guardUndo, intercropActions, setIntercropSel]);

  const handleAutoFill = (strategy: PlantingStrategy, direction: PlantingDirection) => {
    const bed = autoFillBedId ? findBed(autoFillBedId) : undefined;
    setAutoFillBedId(null);
    if (!bed || !activeGardenId) return;
    const gid = activeGardenId;
    const taken = new Set([...bed.cells.map((c) => `${c.cellX}-${c.cellY}`), ...(bed.paths ?? [])]);
    const cells = recommendBedPlanting(bed, plants, { gridCellSizeCm: bedCellCm(bed, gridCellSizeCm), lastFrostDate, strategy, direction })
      .filter((c) => !taken.has(`${c.cellX}-${c.cellY}`));
    const before = bed.plantings;
    updateBed(gid, bed.id, { cells: [...bed.cells, ...cells] });
    // Plants, not cells: a square holds its crop's default count (design plant-counts §5).
    const stored = useStore.getState().gardens.find((g) => g.id === gid)?.beds.find((b) => b.id === bed.id);
    const placed = stored ? plantsOnRows(stored, plantMap, gridCellSizeCm) - plantsOnRows(bed, plantMap, gridCellSizeCm) : cells.length;
    toast(t("planner.autoFillDone", { count: placed }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(() => setBedPlantings(gid, bed.id, before)) },
    });
  };

  const saveBed = useBedSave(activeGardenId, { pushUndo, guardUndo });
  const handleSaveBed = (draft: BedDraft, replace?: BedReplacement) => {
    if (!activeGardenId || !bedDialog.open) return;
    const editing = bedDialog.bedId ? findBed(bedDialog.bedId) : undefined;
    const result = saveBed(draft, editing, replace);
    setBedDialog({ open: false });
    // A created bed (also the new bed with another grid) opens straight in the editor.
    if (result.kind === "created" || result.kind === "replaced") openBedById(result.bedId);
  };

  // --- Garden actions ------------------------------------------------------
  const handleCreateGarden = () => {
    if (!gardenName.trim()) return;
    addGarden(gardenName.trim());
    setGardenName("");
    setNewGardenOpen(false);
    closeBed();
  };

  const handleDeleteGarden = async () => {
    const garden = activeGarden;
    if (!garden) return;
    if (!(await confirmDelete("garden", garden.name, t("planner.confirmDeleteGarden")))) return;
    const index = gardens.findIndex((g) => g.id === garden.id);
    deleteGarden(garden.id);
    closeBed();
    toast(t("planner.gardenDeleted", { name: garden.name }), "success", {
      action: { label: t("common.undo"), onClick: () => restoreGarden(garden, index) },
    });
  };

  // A garden with a map is copied with it, unless all maps together would cross their size
  // limit: then the user is asked first whether to copy the garden without its map.
  const handleDuplicateGarden = async () => {
    const garden = activeGarden;
    if (!garden) return;
    let withSite = true;
    if (garden.site && !canCloneSite(garden.id)) {
      if (!(await confirm(t("site.duplicateWithoutMap"), { confirmLabel: t("site.duplicateWithoutMapAction"), danger: false }))) return;
      withSite = false;
    }
    const { siteCopied, refused } = duplicateGarden(garden.id, { withSite });
    if (refused) return;
    closeBed();
    if (siteCopied || !garden.site) toast(t("planner.gardenDuplicated"), "success");
    else toast(t("site.gardenDuplicatedWithoutMap"), "info");
  };

  const handleShare = () => {
    if (!activeGarden) return;
    const url = generateShareUrl(activeGarden, plantMap);
    navigator.clipboard.writeText(url).then(() => toast(t("planner.shareCopied"), "success")).catch(() => setShareUrl(url));
  };

  const handleExport = () => {
    const data = JSON.stringify(gardens, null, 2);
    const blob = new Blob([data], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gardener-gardens-${toISODate()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const imported = JSON.parse(ev.target?.result as string) as Garden[];
        if (!Array.isArray(imported)) throw new Error("Invalid format");
        const store = useStore.getState();
        let count = 0;
        for (const g of imported) {
          if (!g.id || !g.name || !Array.isArray(g.beds)) continue;
          const id = store.addGarden(g.name);
          count++;
          for (const bed of g.beds) {
            // addBed sanitises the size and grid fields (an untrusted file, design plant-counts §9).
            store.addBed(id, {
              name: bed.name, x: bed.x, y: bed.y, width: bed.width, height: bed.height,
              environmentType: bed.environmentType ?? "outdoor_bed", paths: bed.paths,
              greenhouseConfig: bed.greenhouseConfig, containerConfig: bed.containerConfig,
              raisedBedConfig: bed.raisedBedConfig, coldFrameConfig: bed.coldFrameConfig,
              cellSizeCm: bed.cellSizeCm, layout: bed.layout, gridUpdatedAt: bed.gridUpdatedAt, trellis: bed.trellis,
            });
            const newBed = useStore.getState().gardens.find((sg) => sg.id === id)?.beds.at(-1);
            // Plantings (history and plans included) come along with fresh ids; files without them carry cells only.
            const target = useStore.getState().gardens.find((sg) => sg.id === id);
            if (newBed && target) {
              const stamp = new Date().toISOString();
              // Intercrops too (sanitised, fresh ids); a file without them leaves the layer empty.
              useStore.getState().setBedPlantings(id, newBed.id, importedBedPlantings(target, newBed, bed, stamp), importedBedIntercrops(target, newBed, bed, stamp));
            }
          }
        }
        toast(t("planner.importDone", { count }), "success");
      } catch {
        toast(t("planner.importFileError"), "error");
      }
    };
    reader.readAsText(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // End season (design §4.4): one garden-level snapshot, undone with replaceGarden.
  const handleEndSeason = (clearIds: string[], date: string) => {
    const garden = activeGarden;
    setEndSeasonOpen(false);
    if (!garden) return;
    endSeason(garden.id, clearIds, date);
    closeBed();
    const revert = () => replaceGarden(garden);
    pushUndo({ label: "endSeason", undo: revert });
    toast(t("season.ended", { year: seasonOf(ctx.today, ctx.locationLat), count: clearIds.length }), "success", { action: { label: t("common.undo"), onClick: guardUndo(revert) } });
  };

  /** A bed of the Seasons list opens in the planner at that season's month. */
  const openSeasonBed = useCallback((bedId: string, month: Date) => {
    setZoom(1);
    setInspectKey(null);
    setPathMode(false);
    setFeedback(null);
    setSearchParams(new URLSearchParams({ bed: bedId, at: formatAt(month) }));
  }, [setSearchParams, setFeedback]);

  // --- Derived for rendering -------------------------------------------------
  // Both layers: the end-season dialog offers growing intercrops too (endSeasonItems).
  const hasGrowing = !!activeGarden?.beds.some((b) => layeredPlantings(b).some((e) => e.planting.status === "growing"));
  const totalPlants = useMemo(
    () => activeGarden?.beds.reduce((s, b) => s + plantsInBed(b, plantMap, gridCellSizeCm), 0) ?? 0,
    [activeGarden, plantMap, gridCellSizeCm],
  );
  const inspectedCell = shownBed && inspectKey ? shownBed.cells.find((c) => `${c.cellX}-${c.cellY}` === inspectKey) : undefined;
  const inspectedPlant = inspectedCell ? plantMap.get(inspectedCell.plantId) : undefined;
  const inspectedPlanting = inspectedCell?.plantingId ? openBed?.plantings.find((p) => p.id === inspectedCell.plantingId) : undefined;
  // Growing crops keep today's inspector (links, edit fields); plans and history get the timeline view.
  const inspectedEditable = !!inspectedCell && (!view || inspectedPlanting?.status === "growing");
  const inspectedPos = inspectKey ? inspectKey.split("-").map(Number) : null;
  // Free beds: "Intercrops here" lists every intercrop on the inspected planting, not only on one 10 cm key (§8.2).
  const freeHostMarks = useMemo(
    () => (openFree && icMarks && inspectedPlanting ? marksOver(icMarks, inspectedPlanting.cells) : null),
    [openFree, icMarks, inspectedPlanting],
  );
  const inspectedMarks = freeHostMarks ?? ((inspectKey && icMarks?.get(inspectKey)) || NO_MARKS);
  const inspecting = !!openBed && !!inspectKey && (!!inspectedCell || inspectedMarks.length > 0
    || openBed.plantings.some((p) => p.cells.includes(inspectKey) && (viewMonth ? !isSkippedPlan(p) : p.status === "planned")));
  // The selected intercrop, while it is still on the inspected key at the viewed time (cleared, removed from this cell
  // or deleted: back to the main crop).
  // Free beds find it by id among the intercrops shown, so it stays selected while it is moved.
  const selectedMark = intercropSel && intercropSel.key === inspectKey
    ? (openFree ? freeIcMarks.get(intercropSel.id) : inspectedMarks.find((m) => m.planting.id === intercropSel.id))
    : undefined;
  const selectedIntercrop = selectedMark?.planting;
  // Gone from the cell (cleared, removed, deleted, another month): the selection ends, so an undo does not reopen it.
  if (intercropSel && !selectedMark) setIntercropSel(null);
  // "Add intercrop" goes on the cell's main crop when it still grows or is planned (never in a past month).
  const icHostPlanting = !pastView && inspectedPlanting && inspectedPlanting.status !== "cleared" ? inspectedPlanting : undefined;
  // Free beds: what the canvas draws, the intercrops standing at the viewed time and a selected plan (drawn faded).
  const freeIcShown = useMemo(
    () => (selectedIntercrop && openFree && !freeIcStanding.includes(selectedIntercrop) ? [...freeIcStanding, selectedIntercrop] : freeIcStanding),
    [freeIcStanding, selectedIntercrop, openFree],
  );
  /** Selects an intercrop on `key` (one of its keys): the planner's one way in, from the canvas, the crop list and the inspector. */
  const selectIntercropAt = (id: string, key: string) => {
    const [x, y] = key.split("-").map(Number);
    setPlacingPlant(null);
    setPathMode(false);
    setIntercropSel({ id, key });
    setInspectKey(key);
    setSheetOpen(true);
    revealCell(x, y);
  };
  const icHost = intercropHost && intercropHost.key === inspectKey && icHostPlanting?.id === intercropHost.id ? icHostPlanting : undefined;
  const intercropKeys = useMemo(() => (selectedIntercrop ? new Set(selectedIntercrop.cells) : undefined), [selectedIntercrop]);
  // The mobile sheet's name (its landmark) and its visible title: intercrop mode, a selected intercrop, the inspected
  // cell, placing, or the palette.
  const icAddTitle = inspecting && icHost ? t("planner.intercrop.addTitle", { plant: getPlantName(icHost.plantId) }) : null;
  const sheetLabel = icAddTitle
    ?? (inspecting && selectedIntercrop ? t("planner.intercrop.inspectorLabel", { name: getPlantName(selectedIntercrop.plantId) })
    : inspecting ? t("planner.inspectorLabel", { name: inspectedPlant ? getPlantName(inspectedPlant.id) : t("planner.plan.cellTitle") }) : t("planner.paletteTitle"));
  const sheetTitle = icAddTitle
    ?? (inspecting && selectedIntercrop ? cropLabel(getPlantName(selectedIntercrop.plantId), selectedIntercrop.variety)
    : inspectedPlant && inspectedCell ? cropLabel(getPlantName(inspectedPlant.id), inspectedCell.variety)
    : inspecting ? t("planner.plan.cellTitle") : placingPlant ? t(viewMonth ? "planner.plan.planning" : "planner.placing", { plant: getPlantName(placingPlant.id) }) : t("planner.paletteTitle"));
  // The inspector closed (any path, or its cell emptied): a pending timeline focus request is dropped, and
  // focus that went with the inspector returns to the cell that was inspected.
  const lastInspectRef = useRef<string | null>(null);
  const openInspectKey = inspecting ? inspectKey : null;
  useEffect(() => {
    const prev = lastInspectRef.current;
    lastInspectRef.current = openInspectKey;
    if (openInspectKey || !prev) return;
    timelineFocus.take();
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const [x, y] = prev.split("-");
    // A free bed has no element per cell: its tab stop takes the focus, or the canvas once it is empty.
    (document.querySelector<HTMLElement>(`[data-bed-grid] [data-x="${x}"][data-y="${y}"]`)
      ?? document.querySelector<HTMLElement>('[data-free-bed] [data-planting-key][tabindex="0"]')
      ?? document.querySelector<HTMLElement>("[data-free-bed] svg"))?.focus();
  }, [openInspectKey, timelineFocus]);
  const seasons = useMemo(() => gardenSeasons(activeGarden, ctx), [activeGarden, ctx]);
  // The overview and print show every bed in the selected month.
  const gardenAtMonth = useMemo(() => {
    if (!activeGarden || !viewMonth) return activeGarden;
    const [from, to] = monthRange(viewMonth);
    return { ...activeGarden, beds: activeGarden.beds.map((b) => bedAt(b, from, to, ctx).bed) };
  }, [activeGarden, viewMonth, ctx]);
  const monthIntercropsOf = useMemo(() => {
    if (!viewMonth) return undefined;
    const range = monthRange(viewMonth);
    // One array per bed object, so the picture's memo holds between renders.
    const cache = new WeakMap<Bed, Planting[]>();
    return (bed: Bed) => {
      let list = cache.get(bed);
      if (!list) {
        const seen = new Set<Planting>();
        for (const marks of intercropMarks(bed, range, ctx).values()) for (const m of marks) seen.add(m.planting);
        list = [...seen];
        cache.set(bed, list);
      }
      return list;
    };
  }, [viewMonth, ctx]);
  const editingBed = bedDialog.open && bedDialog.bedId ? findBed(bedDialog.bedId) : undefined;
  const autoFillBed = autoFillBedId ? findBed(autoFillBedId) : undefined;

  const gardenMenu = activeGarden ? (
    <Menu
      label={t("planner.gardenMenu")}
      // One garden: a compact "…" (no dropdown that looks like a choice between gardens).
      trigger={gardens.length > 1 ? <><span className="max-w-40 truncate">{t("planner.gardenMenuLabel")}</span><ChevronDown size={16} aria-hidden="true" /></> : undefined}
      items={[
        { label: t("planner.newGarden"), icon: Plus, onSelect: () => setNewGardenOpen(true) },
        { label: t("planner.duplicateGarden"), icon: Copy, onSelect: () => void handleDuplicateGarden() },
        "separator",
        { label: t("planner.share"), icon: Share2, onSelect: handleShare },
        { label: t("planner.printTitle"), icon: Printer, onSelect: () => setShowPrint(true) },
        { label: t("planner.exportFile"), icon: Download, onSelect: handleExport },
        { label: t("planner.importFile"), icon: Upload, onSelect: () => fileInputRef.current?.click() },
        { label: t("season.endSeasonMore"), icon: CalendarCheck, disabled: !hasGrowing, onSelect: () => setEndSeasonOpen(true) },
        "separator",
        { label: t("planner.deleteGarden"), icon: Trash2, danger: true, onSelect: () => void handleDeleteGarden() },
      ]}
    />
  ) : null;

  const headerDescription = activeGarden
    ? [
        gardens.length > 1 ? null : activeGarden.name,
        viewMonth ? null : t("season.current", { year: activeGarden.season }),
        // No "0 Beete · 0 Pflanzen": the empty state already says so.
        activeGarden.beds.length > 0 ? t("season.beds", { count: activeGarden.beds.length }) : null,
        !viewMonth && totalPlants > 0 ? t("season.plants", { count: totalPlants }) : null,
      ]
        .filter((part): part is string => !!part)
        // Each part wraps as a whole ("90 Pflanzen" never splits across lines).
        .map((part) => part.replace(/ /g, " "))
        .join(" · ")
    : t("planner.subtitle");

  // Free beds: position, size and plants of the inspected planting, while it can be edited (growing now, a plan in a coming month).
  const freePlanting = openFree && inspectedPlanting && !pastView
    && (viewMonth ? inspectedPlanting.status !== "cleared" : inspectedPlanting.status === "growing") ? inspectedPlanting : undefined;
  const freePlant = freePlanting ? plantMap.get(freePlanting.plantId) : undefined;
  const freeEditor = freePlanting && freePlant && openBed && shownBed && activeGardenId ? (
    <FreePlantingEditor
      key={freePlanting.id}
      bed={openBed}
      shownBed={shownBed}
      planting={freePlanting}
      plant={freePlant}
      onKeys={(keys, turned) => editFree(freePlanting.id, keys, turned)}
      onSplit={() => splitFree(freePlanting.id)}
      onUpdate={(updates) => updateFields(freePlanting.id, updates)}
    />
  ) : undefined;

  // Free beds: the selected intercrop's position, size and plants, under the same rule as a main planting (design
  // intercropping §8.2).
  const freeIntercrop = openFree && selectedIntercrop && !pastView
    && (viewMonth ? selectedIntercrop.status !== "cleared" : selectedIntercrop.status === "growing") ? selectedIntercrop : undefined;
  const freeIntercropPlant = freeIntercrop ? plantMap.get(freeIntercrop.plantId) : undefined;
  const freeIntercropEditor = freeIntercrop && freeIntercropPlant && openBed && shownBed && activeGardenId ? (
    <FreePlantingEditor
      key={freeIntercrop.id}
      bed={openBed}
      shownBed={shownBed}
      planting={freeIntercrop}
      plant={freeIntercropPlant}
      intercrop
      onKeys={(keys, turned) => editFree(freeIntercrop.id, keys, turned)}
      onSplit={() => splitFree(freeIntercrop.id)}
      onUpdate={(updates) => updateFields(freeIntercrop.id, updates)}
    />
  ) : undefined;

  const paletteOrInspector = (variant: "desktop" | "sheet") =>
    inspecting && openBed && activeGardenId && inspectKey && inspectedPos && icHost ? (
      // Intercrop mode (design intercropping §8.1): the palette picks the crop, the date dialog follows.
      <>
        <IntercropPaletteHeader hostPlantId={icHost.plantId} variant={variant} onCancel={() => setIntercropHost(null)} />
        <PlantPalette selectedPlantId={intercropPick?.id ?? null} onSelectPlant={setIntercropPick} plantableNow={plantableNow} bedFitIds={bedFitIds} />
      </>
    ) : inspecting && openBed && activeGardenId && inspectKey && inspectedPos && selectedMark && selectedIntercrop ? (
      <IntercropInspector
        gardenId={activeGardenId}
        bed={openBed}
        planting={selectedIntercrop}
        plant={plantMap.get(selectedIntercrop.plantId)}
        cellX={inspectedPos[0]}
        cellY={inspectedPos[1]}
        status={selectedMark.status}
        todayIso={toISODate(today)}
        readOnly={pastView}
        onBack={() => { setIntercropFocus(selectedIntercrop.id); setIntercropSel(null); }}
        onClose={() => setInspectKey(null)}
        onPromote={(p, date, keys) => void lifecycle.promote(activeGardenId, openBed.id, p, { date, keys, confirmed: true })}
        onClear={(p, date, keys) => lifecycle.clear(activeGardenId, openBed.id, p, { date, keys })}
        onRemoveFromCell={(p) => intercropActions.removeFromCell(openBed.id, p, inspectKey)}
        onDelete={(p) => intercropActions.remove(openBed.id, p)}
        onUpdate={(fields) => updateFields(selectedIntercrop.id, fields)}
        onCount={(id, plants) => updateFields(id, { count: plants })}
        onSplitSquare={(p) => {
          // The square's own intercrop stays selected (its count is what the field edits next).
          // Undo puts the whole intercrop back, selected on this key again.
          const key = inspectKey;
          const id = withLayerUndo("intercrop", "split", undefined, () => useStore.getState().splitIntercropKey(activeGardenId, openBed.id, p.id, key),
            () => setIntercropSel({ id: p.id, key }));
          if (id) setIntercropSel({ id, key });
        }}
        hideHeader={variant === "sheet"}
        compact={variant === "sheet" && !sheetFull}
        freeEditor={freeIntercropEditor}
      />
    ) : inspecting && openBed && activeGardenId && inspectKey && inspectedPos ? (
      <CellInspector
        gardenId={activeGardenId}
        bed={openBed}
        cellX={inspectedPos[0]}
        cellY={inspectedPos[1]}
        cell={inspectedCell}
        plant={inspectedPlant}
        editable={inspectedEditable}
        timeline={
          <CellTimeline
            key={inspectKey}
            focusRequest={timelineFocus}
            readOnly={pastView}
            bed={openBed}
            cellKey={inspectKey}
            ctx={ctx}
            history={rotationHistory}
            planMonth={viewMonth ?? today}
            onPostpone={(p) => changePlan(p, "postpone")}
            onSkip={(p) => changePlan(p, "skip")}
            onDelete={(p) => changePlan(p, "delete")}
            onPlanNext={(req) => planNext(openBed.id, req)}
            onPromote={(p, date, keys) => void lifecycle.promote(activeGardenId, openBed.id, p, { date, keys, confirmed: true })}
            onClear={(p, date, keys) => lifecycle.clear(activeGardenId, openBed.id, p, { date, keys })}
            onTurnIntoPlan={(p) => lifecycle.turnIntoPlan(activeGardenId, openBed.id, p)}
          />
        }
        frostProtectionWeeks={frostWeeks}
        conflictPartners={conflictMap.get(inspectKey!)?.partners ?? []}
        onClose={() => setInspectKey(null)}
        onPlantMore={plantMore}
        onRemove={handleRemoveCell}
        onUpdate={(updates) => {
          // Crops with one footprint are edited together.
          if (inspectedPlanting?.status === "growing" && (openFree || isSquareFootprint(openBed, inspectedPlanting))) {
            const fields: FieldUpdate = {};
            for (const k of ["variety", "notes", "plantedDate"] as const) if (k in updates) fields[k] = updates[k];
            updateFields(inspectedPlanting.id, fields);
          } else {
            // Classic and square beds edit the cell (a block's cell may leave it), one undo step per cell and field.
            const [x, y] = inspectedPos;
            withLayerUndo("main", "edit", `cell:${openBed.id}:${x}-${y}:${Object.keys(updates).sort().join(",")}`,
              () => updateCell(activeGardenId, openBed.id, x, y, updates));
          }
        }}
        onCount={(id, plants) => updateFields(id, { count: plants })}
        onCountPerSquare={(id) => updateFields(id, { onePlant: null })}
        onSplitSquare={() => withLayerUndo("main", "split", undefined, () => useStore.getState().splitCell(activeGardenId, openBed.id, inspectedPos[0], inspectedPos[1]))}
        hideHeader={variant === "sheet"}
        freeEditor={freeEditor}
        compact={variant === "sheet" && !sheetFull}
        onExpand={() => { setSheetFull(true); if (inspectKey) setRevealKey(`${inspectKey}-${Date.now()}`); }}
        intercrops={(
          <IntercropSection
            marks={inspectedMarks}
            plantMap={plantMap}
            host={icHostPlanting}
            // Free beds: the intercrop goes on the whole main planting, so all of its keys count (§8.2).
            layerFull={intercropLayerFull(openBed, openFree && icHostPlanting ? icHostPlanting.cells : [inspectKey])}
            focusId={intercropFocus}
            compact={variant === "sheet" && !sheetFull}
            onSelect={(id) => {
              if (!openFree) { setIntercropSel({ id, key: inspectKey }); return; }
              // Free beds: on a key of the intercrop, preferably the inspected one or one of the main planting, so
              // "Back to main crop" returns to this planting.
              const cells = freeIcMarks.get(id)?.planting.cells ?? [];
              const host = new Set(inspectedPlanting?.cells ?? []);
              const key = cells.includes(inspectKey) ? inspectKey : cells.find((k) => host.has(k)) ?? cells[0];
              if (key) selectIntercropAt(id, key);
            }}
            onAdd={icHostPlanting ? () => { setIntercropHost({ id: icHostPlanting.id, key: inspectKey }); setIntercropPick(null); setSheetFull(true); } : undefined}
          />
        )}
      />
    ) : (
      <>
        {variant === "desktop" && (
          <div className="mb-3">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">{t("planner.paletteTitle")}</h2>
            <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{pointerFine ? t("planner.dragPlantClick") : t("planner.dragPlant")}</p>
          </div>
        )}
        <PlantPalette
          selectedPlantId={placingPlant?.id ?? null}
          onSelectPlant={selectPaletteItem}
          plantableNow={plantableNow}
          bedFitIds={bedFitIds}
        />
      </>
    );

  const timeBar = (
    <PlanningTimeBar
      month={viewMonth}
      today={today}
      locationLat={ctx.locationLat}
      seasons={seasons}
      onSeason={(season) => setAt(seasonOpeningMonth(season, ctx))}
      onNow={() => setAt(null)}
      onStep={(delta) => setAt(stepMonth(viewMonth ?? today, delta))}
    />
  );

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <div>
        {/* Mobile bed view: the top bar already names the page; every pixel goes to the bed. */}
        <div className={openBed ? "max-md:hidden" : undefined}>
        <PageHeader
          title={t("planner.title")}
          description={headerDescription}
          actions={
            <>
              {canUndo && <IconButton icon={Undo2} label={t("planner.undo")} onClick={undo} />}
              {/* Primary first, overflow after it (same order as Aufgaben).
                  Not while a bed is open (it would add a sibling, not edit this one) or while the empty state offers the same button. */}
              {activeGarden && !openBed && activeGarden.beds.length > 0 ? (
                <Button onClick={() => setBedDialog({ open: true })}>
                  <Plus size={16} aria-hidden="true" />
                  {t("planner.addBed")}
                </Button>
              ) : null}
              {/* A brand-new garden: no lone "…" row; the empty state offers its two useful items. */}
              {(activeGarden?.beds.length || gardens.length > 1) ? gardenMenu : null}
            </>
          }
          tabs={
            gardens.length > 1 && activeGardenId ? (
              <Tabs
                label={t("planner.gardens")}
                value={activeGardenId}
                onChange={(id) => { setActiveGarden(id); closeBed(); }}
                items={gardens.map((g) => ({ value: g.id, label: g.name, count: g.beds.length }))}
              />
            ) : undefined
          }
        />
        </div>
        <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={handleImport} aria-hidden="true" tabIndex={-1} />

        {!activeGarden ? (
          <Card>
            <EmptyState
              icon={LayoutGrid}
              title={t("planner.emptyGardenTitle")}
              description={t("planner.emptyGardenText")}
              action={<Button onClick={() => setNewGardenOpen(true)}><Plus size={16} aria-hidden="true" />{t("planner.newGarden")}</Button>}
              secondaryAction={<Button variant="ghost" onClick={() => fileInputRef.current?.click()}><Upload size={16} aria-hidden="true" />{t("planner.importFile")}</Button>}
            />
          </Card>
        ) : showPrint ? (
          <PrintBedLayout garden={gardenAtMonth ?? activeGarden} month={viewMonth} plants={plants} gridCellSizeCm={gridCellSizeCm} getPlantName={getPlantName} intercropsOf={monthIntercropsOf} />
        ) : openBed ? (
          /* ------------------------------------------------ bed editor */
          <>
            <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_320px]">
              <BedEditor
                gardenId={activeGarden.id}
                bed={shownBed ?? openBed}
                planMonth={viewMonth}
                readOnly={pastView}
                timeInfo={timeInfo}
                feedbackTone={feedbackState?.tone ?? "warning"}
                feedbackId={feedbackState?.id}
                timeBar={timeBar}
                banner={viewMonth ? <PlanModeBanner month={viewMonth} today={today} onNow={() => setAt(null)} /> : null}
                timeline={<BedTimeline bed={openBed} ctx={ctx} season={seasonOf(viewMonth ?? today, ctx.locationLat)} month={viewMonth} />}
                // Measured now: the bed as it stands today (its crops set the dry threshold), also in a plan view.
                sensors={<BedSensorStrip gardenId={activeGarden.id} bed={openBed} plantMap={plantMap} />}
                plantMap={plantMap}
                gridCellSizeCm={gridCellSizeCm}
                mode={mode}
                placingPlant={placingPlant}
                hints={hints}
                conflicts={analysis.conflicts}
                conflictMap={conflictMap}
                companionPairs={analysis.companionPairs}
                selectedKey={footprintCorner ? `${footprintCorner.x}-${footprintCorner.y}` : inspectKey}
                footprintCornerKey={footprintCorner ? `${footprintCorner.x}-${footprintCorner.y}` : null}
                footprintStep={!footprintMode ? undefined : footprintCorner ? "last" : "first"}
                onToggleFootprint={bedLayout(openBed) === "squares" && !pastView ? () => {
                  setFootprintMode((on) => !on);
                  setFootprintCorner(null);
                  setFeedback(null);
                } : undefined}
                zoom={zoom}
                feedback={feedback}
                onZoom={setZoom}
                onActivate={onActivate}
                onBack={closeBed}
                onStopMode={() => { setPlacingPlant(null); setPathMode(false); setFootprintMode(false); setFootprintCorner(null); }}
                onSelectCell={(x, y) => { setPlacingPlant(null); setPathMode(false); setIntercropSel(null); setInspectKey(`${x}-${y}`); setSheetOpen(true); revealCell(x, y); }}
                onEdit={() => setBedDialog({ open: true, bedId: openBed.id })}
                onAutoFill={() => setAutoFillBedId(openBed.id)}
                onPathMode={() => { setPlacingPlant(null); setInspectKey(null); setPathMode((p) => !p); }}
                onClear={() => void handleClearBed(openBed)}
                onDuplicate={() => handleDuplicateBed(openBed.id)}
                onDelete={() => void handleDeleteBed(openBed.id)}
                onShowOnMap={hasMap ? () => showOnMap(openBed.id) : undefined}
                placedOnMap={placedOnMap.has(openBed.id)}
                onPlaceFree={openFree && placingPlant ? () => placeFree(openBed, placingPlant.id) : undefined}
                intercrops={icMarks ?? undefined}
                freeIntercrops={openFree ? freeIcShown : undefined}
                intercropKeys={intercropKeys}
                selectedIntercropId={selectedIntercrop?.id ?? null}
                onSelectIntercrop={(id, x, y) => selectIntercropAt(id, `${x}-${y}`)}
                onEditFree={openFree && !pastView ? (g, keys, turned) => (g.plantingId !== undefined ? editFree(g.plantingId, keys, turned) : { ok: false, refusal: "invalid" }) : undefined}
                onRemoveFree={openFree && !pastView ? removeFree : undefined}
                // Escape: a selected intercrop goes back to its main crop first (as the planner's Escape does).
                onDeselect={() => {
                  if (intercropSel) { setIntercropFocus(intercropSel.id); setIntercropSel(null); } else setInspectKey(null);
                }}
                freeConflicts={freePartners}
              />
              <aside className="sticky top-4 hidden max-h-[calc(100dvh-7rem)] overflow-y-auto rounded-xl border border-gray-200 bg-white p-4 shadow-xs md:block dark:border-white/10 dark:bg-gray-900">
                {paletteOrInspector("desktop")}
              </aside>
            </div>

            {/* Mobile: palette / inspector in a bottom sheet that reaches down behind the
                bottom nav (no strip of page content between them). Inspecting opens it as a
                peek (actions only, ~30 % height) so the bed and the selected cell stay
                visible; "Details" pulls it up. The spacer lets the last rows scroll above it. */}
            {/* Room for the sheet below the bed. Closed, it is only its handle row, which main's bottom padding already covers. */}
            <div className={!sheetOpen ? "hidden" : sheetFull || !inspecting ? "h-[72dvh] md:hidden" : "h-[40dvh] md:hidden"} aria-hidden="true" />
            <section
              data-planner-sheet
              aria-label={sheetLabel}
              className="fixed inset-x-0 bottom-0 z-30 rounded-t-2xl border-t border-gray-200 bg-white pb-[calc(3.5rem+1px+env(safe-area-inset-bottom))] shadow-[0_-8px_24px_-12px_rgb(0_0_0/0.25)] sm:pb-0 md:hidden dark:border-white/10 dark:bg-gray-900"
            >
              {sheetOpen && inspecting && (
                <button
                  type="button"
                  onClick={() => { setSheetFull((f) => !f); if (inspectKey) setRevealKey(`${inspectKey}-${Date.now()}`); }}
                  aria-label={sheetFull ? t("planner.sheetLess") : t("planner.sheetMore")}
                  aria-expanded={sheetFull}
                  className="flex h-4 w-full items-start justify-center pt-1.5"
                >
                  <span aria-hidden="true" className="h-1 w-10 rounded-full bg-gray-300 dark:bg-white/20" />
                </button>
              )}
              <div className="flex items-center gap-1 pr-2">
                <button
                  type="button"
                  onClick={() => { setSheetOpen((o) => !o); setSheetFull(!inspecting); }}
                  aria-expanded={sheetOpen}
                  className={`flex min-w-0 flex-1 items-center gap-3 pl-4 text-left ${sheetOpen && inspecting ? "min-h-12" : "min-h-14"}`}
                >
                  {placingPlant ? (
                    <PlantIconDisplay plantId={placingPlant.id} emoji={placingPlant.icon} size={24} />
                  ) : inspecting && selectedIntercrop ? (
                    <PlantIconDisplay plantId={selectedIntercrop.plantId} emoji={plantMap.get(selectedIntercrop.plantId)?.icon ?? ""} size={24} />
                  ) : inspectedPlant ? (
                    <PlantIconDisplay plantId={inspectedPlant.id} emoji={inspectedPlant.icon} size={24} />
                  ) : (
                    <Sprout size={20} aria-hidden="true" className="text-garden-700 dark:text-garden-300" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                      {sheetTitle}
                    </span>
                    <span className="block truncate text-xs text-gray-500 dark:text-gray-400">
                      {inspecting && openFree && (selectedIntercrop ?? inspectedPlanting)
                        ? plantingSize((selectedIntercrop ?? inspectedPlanting)!, openBed)
                        : inspecting && inspectedPos
                        ? t(bedLayout(openBed) === "squares" ? "planner.squarePosition" : "planner.cellPosition", { row: inspectedPos[1] + 1, col: inspectedPos[0] + 1 })
                        : placingPlant ? t("planner.sheetChangePlant") : t("planner.sheetPickHint")}
                    </span>
                  </span>
                  {sheetOpen ? <ChevronDown size={20} aria-hidden="true" className="shrink-0 text-gray-500" /> : <ChevronUp size={20} aria-hidden="true" className="shrink-0 text-gray-500" />}
                </button>
                {inspecting && <IconButton icon={X} label={t("planner.closeInspector")} onClick={() => { setInspectKey(null); setSheetOpen(false); }} />}
              </div>
              {sheetOpen && (
                <div className={`${sheetFull || !inspecting ? "max-h-[62dvh]" : "max-h-[34dvh]"} overflow-y-auto overscroll-contain border-t border-gray-100 px-4 pt-3 pb-4 dark:border-white/5`}>
                  {paletteOrInspector("sheet")}
                </div>
              )}
            </section>
          </>
        ) : (
          /* ------------------------------------------------ overview */
          <div className="space-y-8">
            {pendingPlant && (
              <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-garden-200 bg-garden-50 px-4 py-3 text-sm text-garden-900 dark:border-garden-500/30 dark:bg-garden-500/10 dark:text-garden-100">
                <PlantIconDisplay plantId={pendingPlant.id} emoji={pendingPlant.icon} size={24} />
                <span className="min-w-0 flex-1">{t("planner.chooseBedFor", { plant: getPlantName(pendingPlant.id) })}</span>
                <Button size="sm" variant="ghost" onClick={() => setPendingPlant(null)}><X size={16} aria-hidden="true" />{t("common.cancel")}</Button>
              </div>
            )}

            {activeGarden.beds.length === 0 ? (
              <Card>
                <EmptyState
                  icon={Fence}
                  title={t("planner.emptyBedsTitle")}
                  description={pointerFine ? t("planner.emptyBedsTextClick") : t("planner.emptyBedsText")}
                  action={<Button onClick={() => setBedDialog({ open: true })}><Plus size={16} aria-hidden="true" />{t("planner.addBed")}</Button>}
                  // A second garden right after creating the first only distracts; importing a shared bed plan stays.
                  secondaryAction={gardens.length > 1 ? undefined : (
                    <Button variant="ghost" size="sm" onClick={() => fileInputRef.current?.click()}><Upload size={16} aria-hidden="true" />{t("planner.importFile")}</Button>
                  )}
                />
              </Card>
            ) : (
              <section aria-label={t("planner.bedsOverview")} className="space-y-4">
                <div className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-white/10 dark:bg-gray-900">
                  {timeBar}
                </div>
                <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                  {(gardenAtMonth ?? activeGarden).beds.map((bed, index) => (
                    <li key={bed.id} className="flex">
                      <div className="flex w-full">
                        <BedOverviewCard
                          gardenId={activeGarden.id}
                          bed={bed}
                          monthIntercrops={monthIntercropsOf?.(bed)}
                          sensorBed={activeGarden.beds[index]}
                          plantMap={plantMap}
                          gridCellSizeCm={gridCellSizeCm}
                          onOpen={openBedById}
                          onEdit={(id) => setBedDialog({ open: true, bedId: id })}
                          onAutoFill={setAutoFillBedId}
                          onDuplicate={handleDuplicateBed}
                          onDelete={(id) => void handleDeleteBed(id)}
                          onShowOnMap={hasMap ? showOnMap : undefined}
                          placedOnMap={placedOnMap.has(bed.id)}
                        />
                      </div>
                    </li>
                  ))}
                  {/* Phones already have "Beet hinzufügen" in the header; the tile is the wide-screen affordance. */}
                  <li className="hidden sm:flex">
                    <button
                      type="button"
                      onClick={() => setBedDialog({ open: true })}
                      className="flex min-h-40 w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-gray-300 p-4 text-sm font-medium text-gray-600 transition-colors hover:border-garden-500 hover:bg-garden-50 hover:text-garden-800 dark:border-white/15 dark:text-gray-300 dark:hover:border-garden-400 dark:hover:bg-garden-500/10 dark:hover:text-garden-200"
                    >
                      <Plus size={22} aria-hidden="true" />
                      {t("planner.addBed")}
                    </button>
                  </li>
                </ul>
              </section>
            )}

            <CropRotation garden={activeGarden} ctx={ctx} />

            <SeasonsList garden={activeGarden} archives={seasonArchives} ctx={ctx} onOpenBed={openSeasonBed} />
          </div>
        )}

        <DragOverlay>
          {activeDragPlant ? (
            <div className="flex size-12 items-center justify-center rounded-lg bg-white shadow-lg ring-2 ring-garden-500 dark:bg-gray-800">
              <PlantIconDisplay plantId={activeDragPlant.id} emoji={activeDragPlant.icon} size={28} />
            </div>
          ) : null}
        </DragOverlay>

        {/* New garden */}
        <Modal
          open={newGardenOpen}
          onClose={() => setNewGardenOpen(false)}
          title={t("planner.newGarden")}
          footer={
            <>
              <Button variant="secondary" onClick={() => setNewGardenOpen(false)}>{t("common.cancel")}</Button>
              <Button onClick={handleCreateGarden} disabled={!gardenName.trim()}>{t("common.save")}</Button>
            </>
          }
        >
          <Input label={t("planner.gardenName")} value={gardenName} onChange={(e) => setGardenName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && handleCreateGarden()} autoFocus />
        </Modal>

        <BedDialog
          key={bedDialog.open ? bedDialog.bedId ?? "new" : "closed"}
          open={bedDialog.open}
          bed={editingBed}
          gridCellSizeCm={gridCellSizeCm}
          placedOnMap={!!editingBed && placedOnMap.has(editingBed.id)}
          onClose={() => setBedDialog({ open: false })}
          onSave={handleSaveBed}
          onDelete={(bed) => void handleDeleteBed(bed.id)}
        />

        {endSeasonOpen && activeGarden && (
          <EndSeasonDialog
            garden={activeGarden}
            ctx={ctx}
            onClose={() => setEndSeasonOpen(false)}
            onConfirm={handleEndSeason}
            onTurnIntoPlan={(bedId, p) => lifecycle.turnIntoPlan(activeGarden.id, bedId, p, { inline: true })}
          />
        )}

        {intercropPick && icHost && openBed && inspectKey && (
          <PlantingDateDialog
            mode="intercrop"
            planting={icHost}
            bed={openBed}
            cellKey={inspectKey}
            todayIso={toISODate(today)}
            intercropPlantId={intercropPick.id}
            // A planned main crop or a month view starts as a plan (on the plan's day, else the month's first day).
            planFrom={icHost.status === "planned" ? icHost.plannedDate : viewMonth ? toISODate(viewMonth) : undefined}
            onClose={() => setIntercropPick(null)}
            onConfirm={(date, keys, planned) => {
              const id = intercropActions.add(openBed.id, intercropPick.id, keys ?? icHost.cells, date, !!planned);
              setIntercropPick(null);
              if (!id) {
                toast(t("planner.intercrop.refused"), "warning");
                return;
              }
              setIntercropHost(null);
              setIntercropFocus(id);
            }}
          />
        )}

        <AutoFillDialog
          open={!!autoFillBed}
          bedName={autoFillBed?.name ?? ""}
          hasPlants={(autoFillBed?.cells.length ?? 0) > 0}
          onClose={() => setAutoFillBedId(null)}
          onApply={handleAutoFill}
        />

        {/* Share fallback when the clipboard is not available */}
        <Modal
          open={!!shareUrl}
          onClose={() => setShareUrl(null)}
          title={t("planner.share")}
          description={t("planner.shareManual")}
          footer={<Button onClick={() => setShareUrl(null)}>{t("common.close")}</Button>}
        >
          <div className="flex items-end gap-2">
            <Input label={t("planner.shareLink")} value={shareUrl ?? ""} readOnly onFocus={(e) => e.currentTarget.select()} wrapperClassName="flex-1" />
            <IconButton icon={Clipboard} label={t("common.copy")} onClick={() => { if (shareUrl) void navigator.clipboard?.writeText(shareUrl).then(() => toast(t("planner.shareCopied"), "success")).catch(() => {}); }} />
          </div>
        </Modal>
      </div>
    </DndContext>
  );
}
