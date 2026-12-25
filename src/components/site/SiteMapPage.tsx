import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import { type LucideIcon, ChevronDown, Crosshair, Delete, Hexagon, Image as ImageIcon, ImagePlus, List, Map as MapIcon, Magnet, Plus, Ruler, Trash2, TriangleAlert, Undo2 } from "lucide-react";
import { useStore } from "@/store";
import type { SiteImage, SiteObject, SiteObjectKind, SitePoint, NewSiteObject } from "@/types/site";
import {
  AISLE_CM, autoLayoutBeds, bedFootprintCm, bedObjectId, DEFAULT_DIAMETER_CM, DEFAULT_LINE_WIDTH_CM, DEFAULT_RECT_CM, LINE_POINTS_MAX,
  imageOriginFor, isLineKind, lineFromWorld, normalizeDeg, siteBounds, siteCtx, siteLimits, siteObjectName, SITE_LIMITS, snapValue, worldToImage,
  type SiteLimitCause, type SiteLineKind,
} from "@/lib/site";
import { processSiteImage, type ProcessedSiteImage } from "@/lib/image";
import { storeSiteImage } from "@/lib/siteMedia";
import { useFormat } from "@/hooks/useFormat";
import { usePlantMap } from "@/hooks/usePlants";
import { usePlantName } from "@/hooks/usePlantName";
import { useUndo } from "@/hooks/useUndo";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { IconButton } from "@/components/ui/IconButton";
import { Input } from "@/components/ui/Input";
import { Menu } from "@/components/ui/Menu";
import { Modal } from "@/components/ui/Modal";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { useQuickAddRegistration } from "@/components/layout/quickAddContext";
import { BedDialog, draftToBed, type BedDraft } from "@/components/planner/PlannerDialogs";
import { UnitInput } from "@/components/ui/UnitInput";
import { SiteCanvas, type CanvasCalibration, type SiteCanvasApi } from "./SiteCanvas";
import { CalibrateBar, insideImage, type CalibrationPoints } from "./CalibrateImage";
import { SiteImagePanel } from "./SiteImagePanel";
import { useSiteImage } from "./useSiteImage";
import { hasObjects, imageErrorKey, looksLikeSameImage, newSiteImage, replacementImage } from "./siteImageImport";
import type { ImagePose } from "./SiteImageLayer";
import { SiteInspector } from "./SiteInspector";
import { SiteObjectList } from "./SiteObjectList";
import { UnplacedBedsTray } from "./UnplacedBedsTray";
import { ADDABLE_KINDS, KIND_ICON } from "./kinds";
import { useSiteUrlState } from "./useSiteUrlState";
import { useSiteBedStatus } from "./useSiteBedStatus";

/** `(min-width: 640px)`, the `sm` breakpoint: the toolbar sits on top and the inspector is a side panel. */
function useWide(): boolean {
  const query = "(min-width: 640px)";
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setWide(mq.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  return wide;
}

type BedDialogState = { open: false } | { open: true; bedId?: string };

/** The snap step presets per unit system (§4): 10 cm / 50 cm / 1 m, 6 in / 1 ft / 3 ft. */
const NO_POINTS: SitePoint[] = [];
const SNAP_STEPS = { metric: [10, 50, 100], imperial: [15.24, 30.48, 91.44] } as const;

/**
 * The property map (`/map`, §6–§8): one garden's beds and everything around
 * them, to scale. Map or list, a toolbar (Add, snap, undo), the beds not on
 * the map yet, and the inspector of the selected object.
 */
export function SiteMapPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const {
    gardens, storedActiveGardenId, gridCellSizeCm, setActiveGarden, initSite,
  } = useStore(useShallow((s) => ({
    gardens: s.gardens, storedActiveGardenId: s.activeGardenId, gridCellSizeCm: s.gridCellSizeCm,
    setActiveGarden: s.setActiveGarden, initSite: s.initSite,
  })));
  const garden = gardens.find((g) => g.id === storedActiveGardenId) ?? gardens[0];

  if (!garden) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <EmptyState
          icon={MapIcon}
          title={t("site.empty.noGardenTitle")}
          description={t("site.empty.noGardenText")}
          action={<Button onClick={() => navigate("/planner")}>{t("site.empty.toPlanner")}</Button>}
        />
      </div>
    );
  }

  const picker = gardens.length > 1 && (
    <Select
      aria-label={t("site.gardenPicker")}
      value={garden.id}
      onChange={(e) => setActiveGarden(e.target.value)}
      options={gardens.map((g) => ({ value: g.id, label: g.name }))}
      wrapperClassName="w-44 sm:w-56"
    />
  );

  if (!garden.site) {
    const create = () => {
      if (!initSite(garden.id)) toast(t("site.limit.total"), "error");
    };
    return (
      <div className="flex h-full flex-col">
        {picker && <div className="flex justify-end p-3">{picker}</div>}
        <div className="flex flex-1 items-center justify-center p-4">
          <EmptyState
            icon={MapIcon}
            title={t("site.empty.title")}
            description={t("site.empty.text")}
            action={<Button onClick={create}><MapIcon size={16} aria-hidden="true" />{t("site.empty.create")}</Button>}
            secondaryAction={<StartFromImage gardenId={garden.id} gridCellSizeCm={gridCellSizeCm} />}
          />
        </div>
      </div>
    );
  }

  if (garden.site.version !== 1) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <EmptyState icon={MapIcon} title={t("site.title")} description={t("site.newerVersion")} />
      </div>
    );
  }

  return <SiteEditor key={garden.id} gardenId={garden.id} picker={picker || null} gridCellSizeCm={gridCellSizeCm} />;
}

/** The accept list of the image pickers: a hint only; the bytes decide (§5.1). HEIC is left out on purpose. */
const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp";

/**
 * The empty state's *Start from aerial image* (§17): the file is checked and
 * stored first, then the map is created with the image under it, and
 * Calibrate mode starts. A rejected file leaves no map behind.
 */
function StartFromImage({ gardenId, gridCellSizeCm }: { gardenId: string; gridCellSizeCm: number }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const url = useSiteUrlState();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const onFile = async (file: File) => {
    setBusy(true);
    try {
      const p = await processSiteImage(file);
      await storeSiteImage(p.ref, p.main, p.thumb);
      const store = useStore.getState();
      if (!store.initSite(gardenId)) {
        toast(t("site.limit.total"), "error");
        return;
      }
      const g = useStore.getState().gardens.find((x) => x.id === gardenId);
      if (!g?.site) return;
      store.setSiteImage(gardenId, newSiteImage(p, g.site, siteCtx({ beds: g.beds }, gridCellSizeCm)));
      url.enterMode("calibrate");
    } catch (e) {
      toast(t(imageErrorKey(e)), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" onClick={() => input.current?.click()} disabled={busy} aria-busy={busy}>
        <ImagePlus size={16} aria-hidden="true" />
        {t("site.empty.fromImage")}
      </Button>
      <input
        ref={input}
        type="file"
        accept={IMAGE_ACCEPT}
        className="hidden"
        aria-label={t("site.empty.fromImage")}
        data-site-image-input
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void onFile(file);
        }}
      />
    </>
  );
}

/** A replacement that is not the same file (§5.6): keep the placement and scale, or calibrate again. */
interface ImageChoice {
  processed: ProcessedSiteImage;
  current: SiteImage;
  /** Aspect ratio within 1 %: probably the same picture in another format; *Keep placement* is preselected. */
  similar: boolean;
}

function SiteEditor({ gardenId, picker, gridCellSizeCm }: { gardenId: string; picker: ReactNode; gridCellSizeCm: number }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const fmt = useFormat();
  const { toast, confirm } = useToast();
  const plantMap = usePlantMap();
  const plantName = usePlantName();
  const wide = useWide();
  const {
    gardens, placeBed, addSiteObject, removeSiteObjects, restoreSiteObjects, updateSiteSettings, addBed, updateBed, setSiteImage, updateSiteImage,
  } = useStore(useShallow((s) => ({
    gardens: s.gardens, placeBed: s.placeBed, addSiteObject: s.addSiteObject, removeSiteObjects: s.removeSiteObjects,
    restoreSiteObjects: s.restoreSiteObjects, updateSiteSettings: s.updateSiteSettings, addBed: s.addBed, updateBed: s.updateBed,
    setSiteImage: s.setSiteImage, updateSiteImage: s.updateSiteImage,
  })));
  const garden = gardens.find((g) => g.id === gardenId)!;
  const site = garden.site!;
  const { pushUndo, undo, canUndo, guardUndo } = useUndo();
  const url = useSiteUrlState();
  const canvas = useRef<SiteCanvasApi>(null);

  // Shapes and labels compare their bed by identity: the ctx follows the beds, not the garden,
  // so an edit on the map (the garden's site) keeps it.
  const beds = garden.beds;
  const ctx = useMemo(() => siteCtx({ beds }, gridCellSizeCm), [beds, gridCellSizeCm]);
  const status = useSiteBedStatus(garden);
  const limits = useMemo(() => siteLimits(site, gardens), [site, gardens]);
  const atLimit: SiteLimitCause = limits.objects >= SITE_LIMITS.objects ? "objects" : limits.cause === "bytes" || limits.cause === "total" ? limits.cause : null;
  // What stops a new vertex (a drawn line, *Insert point*): the points, then the bytes (§3.4); the object cap does not.
  const pointCause: SiteLimitCause = limits.points >= SITE_LIMITS.points ? "points"
    : limits.bytes >= SITE_LIMITS.bytes ? "bytes" : limits.totalBytes >= SITE_LIMITS.totalBytes ? "total" : null;
  const placedIds = useMemo(() => new Set(site.objects.flatMap((o) => (o.kind === "bed" ? [o.bedId] : []))), [site.objects]);
  const unplaced = useMemo(() => garden.beds.filter((b) => !placedIds.has(b.id)), [garden.beds, placedIds]);
  const selected = url.sel ? site.objects.find((o) => o.id === url.sel && (o.kind !== "bed" || ctx.beds.has(o.bedId))) ?? null : null;

  // A ?sel= that no longer exists (deleted, synced away) is dropped: the one place that deselects a removed object.
  const selectionGone = url.sel !== null && selected === null;
  const { deselect } = url;
  useEffect(() => {
    if (selectionGone) deselect();
  }, [selectionGone, deselect]);

  // --- placing ---------------------------------------------------------------------------------
  // The world point at the middle of what is visible (the list view: the middle of the plan).
  const centre = useCallback((): SitePoint => {
    const live = canvas.current?.centre();
    if (live) return live;
    const b = siteBounds(site, ctx);
    return [b.x + b.width / 2, b.y + b.height / 2];
  }, [site, ctx]);

  const placeAtCentre = useCallback((bedId: string, at?: SitePoint): boolean => {
    const bed = useStore.getState().gardens.find((g) => g.id === gardenId)?.beds.find((b) => b.id === bedId);
    if (!bed) return false;
    const fp = bedFootprintCm(bed, gridCellSizeCm);
    const [cx, cy] = at ?? centre();
    if (!placeBed(gardenId, bedId, [Math.round(cx - fp.widthCm / 2), Math.round(cy - fp.heightCm / 2)])) {
      toast(t("site.limit.objects"), "error");
      return false;
    }
    const id = bedObjectId(bedId);
    pushUndo({ label: "place", undo: () => restoreSiteObjects(gardenId, [], [id]) });
    return true;
  }, [gardenId, gridCellSizeCm, placeBed, toast, t, pushUndo, restoreSiteObjects, centre]);

  const placeAndSelect = (bedId: string) => {
    if (!placeAtCentre(bedId)) return;
    const id = bedObjectId(bedId);
    url.select(id);
    canvas.current?.focusObject(id, { instant: true });
  };

  const placeAll = () => {
    // To the right of what is on the map already (§10), in rows.
    const b = siteBounds(site, ctx);
    const placed = autoLayoutBeds(unplaced, gridCellSizeCm, [Math.round(b.x + b.width + AISLE_CM), Math.round(b.y)], new Date().toISOString());
    const ids: string[] = [];
    for (const p of placed) {
      if (!placeBed(gardenId, p.bedId, [p.x, p.y])) {
        toast(t("site.limit.objects"), "error");
        break;
      }
      ids.push(p.id);
    }
    if (ids.length) pushUndo({ label: "placeAll", undo: () => restoreSiteObjects(gardenId, [], ids) });
  };

  // ?focus=<bedId> from the planner: place it if needed, then select and show it.
  const focusHandled = useRef<string | null>(null);
  useLayoutEffect(() => {
    const bedId = url.focus;
    if (!bedId || focusHandled.current === bedId) return;
    focusHandled.current = bedId;
    if (!garden.beds.some((b) => b.id === bedId)) {
      url.consumeFocus(null);
      return;
    }
    if (!placedIds.has(bedId) && !placeAtCentre(bedId)) {
      url.consumeFocus(null);
      return;
    }
    const id = bedObjectId(bedId);
    url.consumeFocus(id);
    canvas.current?.showObject(id, { instant: true });
    canvas.current?.focusObject(id, { instant: true });
  }, [url, garden.beds, placedIds, placeAtCentre]);

  // The list's *Show on map*: once the canvas is back, centre and focus the object.
  const revealRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = revealRef.current;
    if (!id || !canvas.current) return;
    revealRef.current = null;
    canvas.current.showObject(id, { instant: true });
    canvas.current.focusObject(id, { instant: true });
  });

  // --- adding --------------------------------------------------------------------------------
  const [addSheet, setAddSheet] = useState(false);
  const [labelDialog, setLabelDialog] = useState<{ open: boolean; text: string }>({ open: false, text: "" });
  const [bedDialog, setBedDialog] = useState<BedDialogState>({ open: false });

  const addObject = (obj: NewSiteObject) => {
    const id = addSiteObject(gardenId, obj);
    if (!id) {
      toast(t(`site.limit.${siteLimits(site, gardens).cause ?? "objects"}`), "error");
      return;
    }
    pushUndo({ label: "add", undo: () => restoreSiteObjects(gardenId, [], [id]) });
    url.select(id);
    canvas.current?.focusObject(id, { instant: true });
  };

  const add = (kind: SiteObjectKind) => {
    setAddSheet(false);
    if (isLineKind(kind)) {
      startDraw(kind);
      return;
    }
    const [cx, cy] = centre().map(Math.round) as SitePoint;
    switch (kind) {
      case "bed":
        setBedDialog({ open: true });
        return;
      case "greenhouse":
      case "building":
        addObject({ kind, x: cx - DEFAULT_RECT_CM / 2, y: cy - DEFAULT_RECT_CM / 2, widthCm: DEFAULT_RECT_CM, heightCm: kind === "greenhouse" ? DEFAULT_RECT_CM * 2 : DEFAULT_RECT_CM });
        return;
      case "pot":
      case "tree":
      case "shrub":
        addObject({ kind, x: cx, y: cy, diameterCm: DEFAULT_DIAMETER_CM[kind] });
        return;
      case "water":
        addObject({ kind, x: cx, y: cy });
        return;
      case "label":
        setLabelDialog({ open: true, text: "" });
        return;
      default:
    }
  };

  const createBed = (draft: BedDraft) => {
    const fields = draftToBed(draft, gridCellSizeCm);
    const gid = gardenId;
    const at = centre();
    setBedDialog({ open: false });
    if (bedDialog.open && bedDialog.bedId) {
      const bedId = bedDialog.bedId;
      const editing = garden.beds.find((b) => b.id === bedId);
      if (!editing) return;
      updateBed(gid, bedId, {
        ...fields,
        paths: (editing.paths ?? []).filter((k) => { const [x, y] = k.split("-").map(Number); return x < fields.width && y < fields.height; }),
      });
      toast(t("planner.bedSaved"), "success");
      return;
    }
    const bedId = addBed(gid, { ...fields, x: 0, y: garden.beds.length });
    if (!bedId) return;
    toast(t("planner.bedCreated", { name: fields.name }), "success");
    if (placeAtCentre(bedId, at)) {
      const id = bedObjectId(bedId);
      url.select(id);
      canvas.current?.focusObject(id, { instant: true });
    }
  };

  // A line needs two points: at the point cap it cannot be drawn.
  const lineBlocked = atLimit ?? (limits.points + 2 > SITE_LIMITS.points ? "points" : pointCause);
  const addItems = ADDABLE_KINDS.map((kind) => ({
    label: t(`site.kind.${kind}`), icon: KIND_ICON[kind], onSelect: () => add(kind), disabled: (isLineKind(kind) ? lineBlocked : atLimit) !== null,
  }));

  // --- Draw mode (§7.1) ---------------------------------------------------------------------
  const drawKind: SiteLineKind | null = url.mode === "draw" && isLineKind(url.kind) ? url.kind : null;
  // The points belong to one visit of Draw mode: leaving it (Back, Cancel, Done) drops them without a
  // write, and Forward into it again starts empty (state adjusted during render, not in an effect).
  const [drawState, setDrawState] = useState<{ kind: SiteLineKind | null; points: SitePoint[] }>({ kind: drawKind, points: [] });
  if (drawState.kind !== drawKind) setDrawState({ kind: drawKind, points: [] });
  const points = drawKind && drawState.kind === drawKind ? drawState.points : NO_POINTS;
  const setDrawPoints = (next: SitePoint[]) => setDrawState({ kind: drawKind, points: next });
  const draw = useMemo(() => (drawKind ? { kind: drawKind, points } : null), [drawKind, points]);
  const [drawLive, setDrawLive] = useState("");
  const drawCap: string | null = points.length >= LINE_POINTS_MAX ? t("site.limit.linePoints")
    : limits.points + points.length >= SITE_LIMITS.points ? t("site.limit.points") : null;

  const startDraw = (kind: SiteLineKind) => {
    setDrawPoints([]);
    setDrawLive(`${t(`site.draw.title.${kind}`)}. ${t("site.draw.hint")}`);
    url.enterMode("draw", { kind });
  };

  /** Puts the focus back where Draw mode was started: the Add button (desktop) or the floating one (phone). */
  const focusAddTrigger = () => {
    let tries = 0;
    const attempt = () => {
      const el = document.querySelector<HTMLElement>(wide ? "[data-site-add] button" : "[data-quick-add]");
      if (el) el.focus({ preventScroll: true });
      else if (tries++ < 10) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
  };

  const finishDraw = (closed = false) => {
    if (!drawKind || points.length < 2 || (closed && points.length < 3)) return;
    const id = addSiteObject(gardenId, {
      kind: drawKind, ...lineFromWorld(points), widthCm: DEFAULT_LINE_WIDTH_CM[drawKind], ...(closed ? { closed: true } : {}),
    });
    if (!id) {
      toast(t(`site.limit.${siteLimits(site, gardens).cause ?? pointCause ?? "points"}`), "error");
      return;
    }
    pushUndo({ label: "draw", undo: () => restoreSiteObjects(gardenId, [], [id]) });
    setDrawPoints([]);
    setDrawLive(t(`site.draw.created.${drawKind}`));
    url.leaveMode();
    // Waits for the back that leaves the mode, then selects (one entry pushed: back deselects).
    url.select(id);
    canvas.current?.focusObject(id, { instant: true });
  };

  const cancelDraw = () => {
    setDrawPoints([]);
    setDrawLive(t("site.draw.cancelled"));
    url.leaveMode();
    focusAddTrigger();
  };

  const addDrawPoint = (world: SitePoint, opts: { nearFirst?: boolean } = {}) => {
    if (!drawKind) return;
    // A tap on the first point of a fence with three points closes it (§7.1).
    if (drawKind === "fence" && opts.nearFirst && points.length >= 3) {
      finishDraw(true);
      return;
    }
    if (drawCap) {
      setDrawLive(drawCap);
      return;
    }
    const last = points.at(-1);
    if (last && last[0] === world[0] && last[1] === world[1]) return;
    setDrawPoints([...points, world]);
    setDrawLive(t("site.draw.pointAdded", { n: fmt.formatNumber(points.length + 1) }));
  };

  const addPointAtCentre = () => {
    const [cx, cy] = centre();
    addDrawPoint(site.snap ? [snapValue(cx, site.snapStepCm), snapValue(cy, site.snapStepCm)] : [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10]);
  };
  const removeLastPoint = () => {
    if (points.length === 0) return;
    setDrawPoints(points.slice(0, -1));
    setDrawLive(t("site.draw.pointRemoved"));
  };

  // Enter finishes (not from a field, button or link), Esc cancels (not from a field), Ctrl/Cmd+Z removes
  // the last point (not from a field); none of them while a dialog is open.
  const drawKeys = useRef({ finishDraw, cancelDraw, removeLastPoint });
  useEffect(() => {
    drawKeys.current = { finishDraw, cancelDraw, removeLastPoint };
  });
  useEffect(() => {
    if (!drawKind) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
      // A focused button or link handles its own Enter.
      const field = typing || (!!el && /^(BUTTON|A)$/.test(el.tagName));
      // By the character, as the page's undo: Ctrl+Z is the Z key of the layout (KeyY on a German keyboard).
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        drawKeys.current.removeLastPoint();
      } else if (e.key === "Escape" && !typing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        drawKeys.current.cancelDraw();
      } else if (e.key === "Enter" && !field && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        drawKeys.current.finishDraw();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawKind]);

  // --- the aerial image (§5) -----------------------------------------------------------------
  const image = site.image ?? null;
  const resolved = useSiteImage(image?.ref);
  const imageMode = image && (url.mode === "calibrate" || url.mode === "align") ? url.mode : null;
  const modeActive = drawKind !== null || imageMode !== null;
  const imageInput = useRef<HTMLInputElement>(null);
  const [imagePanel, setImagePanel] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [choice, setChoice] = useState<ImageChoice | null>(null);

  /** Undo of an image change: the image record as it was (setSiteImage stamps it now, §7.6). */
  const pushImageUndo = (label: string, before: SiteImage | null) => {
    const snapshot = before ? structuredClone(before) : null;
    pushUndo({ label, undo: () => setSiteImage(gardenId, snapshot) });
  };

  /** Focus back on what opened the image tools: the toolbar's image button (§8). */
  const focusImageButton = () => {
    let tries = 0;
    const attempt = () => {
      const el = document.querySelector<HTMLElement>("[data-site-image-button]");
      if (el) el.focus({ preventScroll: true });
      else if (tries++ < 10) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
  };

  const chooseImage = () => imageInput.current?.click();

  /** Sets a new or replacing image record (blobs already stored), with an undo entry; uncalibrated ones go to Calibrate mode. */
  const applyImage = (record: SiteImage, before: SiteImage | null) => {
    if (!setSiteImage(gardenId, record)) {
      toast(t("site.image.storeFailed"), "error");
      return;
    }
    pushImageUndo(before ? "replaceImage" : "addImage", before);
    setImagePanel(false);
    if (record.cmPerPx === null) url.enterMode("calibrate");
    else toast(t("site.image.replaced"), "success");
  };

  const onImageFile = async (file: File) => {
    setImageBusy(true);
    try {
      const p = await processSiteImage(file);
      const current = useStore.getState().gardens.find((g) => g.id === gardenId)?.site?.image ?? null;
      if (current && p.sourceHash === current.sourceHash) {
        // The same file (§5.6): its blobs go under the ref the map already has. The store is not
        // touched: no new ref, no stamp, nothing to sync; calibration and placement stay.
        await storeSiteImage(current.ref, p.main, p.thumb);
        setImagePanel(false);
        toast(t(resolved.status === "missing" ? "site.image.restored" : "site.image.same"), "success");
        return;
      }
      await storeSiteImage(p.ref, p.main, p.thumb);
      if (!current) {
        applyImage(newSiteImage(p, site, ctx), null);
        return;
      }
      setImagePanel(false);
      setChoice({ processed: p, current, similar: looksLikeSameImage(current, p) });
    } catch (e) {
      toast(t(imageErrorKey(e)), "error");
    } finally {
      setImageBusy(false);
    }
  };

  const resolveChoice = (keep: boolean) => {
    const c = choice;
    setChoice(null);
    if (c) applyImage(replacementImage(c.current, c.processed, keep), c.current);
  };

  const removeImage = async () => {
    if (!image) return;
    const ok = await confirm({ message: t("site.image.removeConfirm"), confirmLabel: t("site.image.remove") });
    if (!ok) return;
    const before = structuredClone(image);
    setSiteImage(gardenId, null);
    setImagePanel(false);
    const restore = () => setSiteImage(gardenId, before);
    pushUndo({ label: "removeImage", undo: restore });
    toast(t("site.image.removed"), "success", { action: { label: t("common.undo"), onClick: guardUndo(restore) } });
  };

  const patchImage = (patch: Partial<Pick<SiteImage, "opacity" | "hidden" | "locked" | "x" | "y" | "rotationDeg">>) => {
    if (!image) return;
    const before = image;
    if (!updateSiteImage(gardenId, patch)) return;
    if (useStore.getState().gardens.find((g) => g.id === gardenId)?.site?.image !== before) pushImageUndo("image", before);
  };

  // Calibrate mode (§5.2): the points and the distance belong to one visit; they start from the
  // stored calibration, so recalibrating begins at the old points.
  const calibrateKey = imageMode === "calibrate" ? image?.ref ?? null : null;
  const [calib, setCalib] = useState<{ key: string | null; points: CalibrationPoints; distanceCm: number | null }>({ key: null, points: [null, null], distanceCm: null });
  if (calib.key !== calibrateKey) {
    const c = calibrateKey ? image?.calibration : undefined;
    setCalib({ key: calibrateKey, points: c ? [c.a, c.b] : [null, null], distanceCm: c?.distanceCm ?? null });
  }
  const setPoint = useCallback((index: 0 | 1, p: SitePoint) => {
    setCalib((c) => {
      const points: CalibrationPoints = [...c.points];
      points[index] = p;
      return { ...c, points };
    });
  }, []);
  const [calibLive, setCalibLive] = useState("");
  // A tap on the picture sets A, then B; after that the points are dragged.
  const onCalibrationTap = useCallback((p: SitePoint) => {
    if (!image || !insideImage(image, p)) return;
    const index = !calib.points[0] ? 0 : !calib.points[1] ? 1 : null;
    if (index === null) return;
    setPoint(index, [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
    setCalibLive(t("site.calibrate.pointSet", { point: index === 0 ? "A" : "B" }));
  }, [image, calib.points, setPoint, t]);
  const calibration: CanvasCalibration | null = useMemo(
    () => (imageMode === "calibrate" ? { points: calib.points, onChange: setPoint, onTap: onCalibrationTap } : null),
    [imageMode, calib.points, setPoint, onCalibrationTap],
  );
  const pointAtCentre = (index: 0 | 1) => {
    if (!image) return;
    const p = worldToImage(image, centre());
    if (!insideImage(image, p)) {
      setCalibLive(t("site.calibrate.centreOff"));
      toast(t("site.calibrate.centreOff"), "info");
      return;
    }
    setPoint(index, [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
    setCalibLive(t("site.calibrate.pointSet", { point: index === 0 ? "A" : "B" }));
  };
  const startCalibrate = () => {
    setImagePanel(false);
    url.enterMode("calibrate");
  };
  const cancelCalibrate = () => {
    url.leaveMode();
    focusImageButton();
  };
  const saveCalibration = (cmPerPx: number) => {
    if (!image) return;
    const [a, b] = calib.points;
    if (!a || !b || calib.distanceCm === null) return;
    const before = image;
    const first = image.cmPerPx === null;
    const patch: Partial<SiteImage> = { cmPerPx, calibration: { a, b, distanceCm: calib.distanceCm } };
    // A first calibration on a map with objects re-centres the image on them (it was centred at
    // 1 cm/px) and goes on to Align mode; otherwise it rescales about its top-left (§5.2) and locks.
    const alignNext = first && hasObjects(site, ctx);
    if (alignNext) {
      const bnd = siteBounds({ ...site, image: null }, ctx);
      [patch.x, patch.y] = imageOriginFor({ ...image, cmPerPx }, [bnd.x + bnd.width / 2, bnd.y + bnd.height / 2]);
    } else {
      patch.locked = true;
    }
    if (!updateSiteImage(gardenId, patch)) return;
    pushImageUndo("calibrate", before);
    toast(t("site.calibrate.saved", { length: fmt.formatLength(cmPerPx) }), "success");
    url.leaveMode();
    if (alignNext) url.enterMode("align");
    else focusImageButton();
  };

  // Align mode (§5.3): one write per gesture or per field; Done locks the image.
  const onAlignCommit = useCallback((pose: ImagePose) => {
    const before = useStore.getState().gardens.find((g) => g.id === gardenId)?.site?.image;
    if (!before || !updateSiteImage(gardenId, pose)) return;
    pushUndo({ label: "align", undo: () => setSiteImage(gardenId, structuredClone(before)) });
  }, [gardenId, updateSiteImage, setSiteImage, pushUndo]);
  const startAlign = () => {
    setImagePanel(false);
    url.enterMode("align");
  };
  const finishAlign = () => {
    if (image && !image.locked) updateSiteImage(gardenId, { locked: true });
    url.leaveMode();
    focusImageButton();
  };

  // Esc leaves Calibrate mode without saving and Align mode as Done (not from a field, not under a dialog).
  const imageKeys = useRef({ cancelCalibrate, finishAlign });
  useEffect(() => {
    imageKeys.current = { cancelCalibrate, finishAlign };
  });
  useEffect(() => {
    if (!imageMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      if (imageMode === "calibrate") imageKeys.current.cancelCalibrate();
      else imageKeys.current.finishAlign();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [imageMode]);

  // --- removing ------------------------------------------------------------------------------
  const remove = useCallback((o: SiteObject) => {
    const name = siteObjectName(o, ctx, t, plantName);
    const removed = removeSiteObjects(gardenId, [o.id]);
    if (removed.length === 0) return;
    const restore = () => restoreSiteObjects(gardenId, removed);
    pushUndo({ label: "remove", undo: restore });
    toast(t(o.kind === "bed" ? "site.unplaced" : "site.removed", { name }), "success", {
      action: { label: t("common.undo"), onClick: guardUndo(restore) },
    });
  }, [ctx, t, plantName, removeSiteObjects, gardenId, restoreSiteObjects, pushUndo, toast, guardUndo]);

  // The inspector panel and sheet hand the focus back (§8): to the object, after a delete to the
  // next one in reading order, else to the canvas. (The list's modal restores its own focus.)
  const closeInspector = () => {
    const id = url.sel;
    url.deselect();
    if (id) canvas.current?.focusObject(id, { instant: true });
  };
  const removeFromInspector = (o: SiteObject) => {
    const next = canvas.current?.neighbourOf(o.id) ?? null;
    remove(o);
    if (!canvas.current) return;
    if (next) canvas.current.focusObject(next, { instant: true });
    else canvas.current.focusCanvas();
  };

  const openPlanner = useCallback((bedId: string) => navigate(`/planner?bed=${encodeURIComponent(bedId)}`), [navigate]);
  const onOpen = useCallback((o: SiteObject) => {
    if (o.kind === "bed") openPlanner(o.bedId);
    else url.select(o.id);
  }, [openPlanner, url]);

  // Ctrl/Cmd+Z, unless a field has the focus (its own undo).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo]);

  // --- snap settings ---------------------------------------------------------------------------
  const changeSnap = (patch: { snap?: boolean; snapStepCm?: number }) => {
    const before = { snap: site.snap, snapStepCm: site.snapStepCm };
    if ((patch.snap ?? before.snap) === before.snap && (patch.snapStepCm ?? before.snapStepCm) === before.snapStepCm) return;
    updateSiteSettings(gardenId, patch);
    pushUndo({ label: "snap", undo: () => updateSiteSettings(gardenId, before) });
  };
  // The presets of the unit system; a step that is none of them (set in the other unit system, or an
  // older map) is listed too, checked, so the menu always shows the current step. Nothing is rewritten.
  const presets: readonly number[] = SNAP_STEPS[fmt.unitSystem === "imperial" ? "imperial" : "metric"];
  const isStep = (a: number) => Math.abs(a - site.snapStepCm) < 0.005;
  const steps = presets.some(isStep) ? presets : [...presets, site.snapStepCm].toSorted((a, b) => a - b);
  const stepItems = steps.map((step) => ({
    label: fmt.formatLength(step, { wholeFeet: true }),
    checked: isStep(step),
    onSelect: () => changeSnap({ snapStepCm: step, snap: true }),
  }));

  // --- toolbar, FAB ----------------------------------------------------------------------------
  // The phone toolbar's height lifts the FAB above it; the element changes with Map/List and the sheet.
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  useLayoutEffect(() => {
    const el = toolbarEl;
    const measure = () => setToolbarHeight(el && !wide ? Math.round(el.getBoundingClientRect().height) : 0);
    measure();
    if (!el || wide || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [toolbarEl, wide]);

  useQuickAddRegistration({
    handler: () => setAddSheet(true),
    label: t("site.add.button"),
    bottomOffset: url.view === "list" ? 0 : toolbarHeight,
    hidden: url.mode !== null || url.sel !== null,
    disabled: atLimit !== null,
  });

  const limitHint = atLimit && (
    <p role="status" className="px-3 py-1 text-xs text-gray-600 dark:text-gray-300">
      {t(`site.limit.${atLimit}`)} {t(atLimit === "total" ? "site.limit.freeTotal" : "site.limit.free")}
    </p>
  );

  const drawBar = drawKind && (
    <div
      ref={setToolbarEl}
      role="toolbar"
      aria-label={t("site.draw.toolbar")}
      data-site-toolbar
      data-site-draw-bar
      className={wide
        ? "flex min-w-0 flex-1 flex-wrap items-center gap-2"
        : "flex shrink-0 flex-col gap-1 border-t border-gray-200 bg-white px-3 pt-2 pb-1 dark:border-white/10 dark:bg-gray-900"}
    >
      <p className="min-w-0 text-sm text-gray-800 dark:text-gray-100">
        <span className="font-medium">{t(`site.draw.title.${drawKind}`)}</span>
        <span className="text-gray-500 dark:text-gray-400"> · {t("site.draw.points", { count: points.length })}</span>
        <span className="block text-xs text-gray-600 dark:text-gray-300">{drawCap ?? t("site.draw.hint")}</span>
      </p>
      <div className={`flex items-center gap-1 ${wide ? "ml-auto" : ""}`}>
        <DrawTool wide={wide} icon={Crosshair} label={t("site.draw.addPoint")} onClick={addPointAtCentre} disabled={drawCap !== null} />
        <DrawTool wide={wide} icon={Delete} label={t("site.draw.removePoint")} onClick={removeLastPoint} disabled={points.length === 0} />
        {drawKind === "fence" && <DrawTool wide={wide} icon={Hexagon} label={t("site.draw.close")} onClick={() => finishDraw(true)} disabled={points.length < 3} />}
        <span className="flex-1" />
        <Button variant="ghost" onClick={cancelDraw}>{t("common.cancel")}</Button>
        <Button onClick={() => finishDraw()} disabled={points.length < 2}>{t("site.draw.done")}</Button>
      </div>
    </div>
  );

  const calibrateBar = imageMode === "calibrate" && (
    <CalibrateBar
      wide={wide}
      points={calib.points}
      distanceCm={calib.distanceCm}
      onDistance={(cm) => setCalib((c) => ({ ...c, distanceCm: cm }))}
      onPointAtCentre={pointAtCentre}
      onReset={() => setCalib((c) => ({ ...c, points: [null, null] }))}
      onCancel={cancelCalibrate}
      onSave={saveCalibration}
      toolbarRef={setToolbarEl}
    />
  );

  const alignBar = imageMode === "align" && image && (
    <AlignBar wide={wide} image={image} onPatch={patchImage} onDone={finishAlign} toolbarRef={setToolbarEl} />
  );

  const imageButton = (
    <span className="contents" data-site-image-tool>
      {wide ? (
        <Button variant="ghost" onClick={() => setImagePanel(true)} data-site-image-button>
          <ImageIcon size={16} aria-hidden="true" />
          {t("site.image.button")}
        </Button>
      ) : (
        <IconButton icon={ImageIcon} label={t("site.image.button")} onClick={() => setImagePanel(true)} data-site-image-button />
      )}
    </span>
  );

  const toolbar = drawBar || calibrateBar || alignBar || (
    <div
      ref={setToolbarEl}
      role="toolbar"
      aria-label={t("site.toolbar")}
      data-site-toolbar
      className={wide ? "flex items-center gap-1" : "flex shrink-0 items-center gap-1 border-t border-gray-200 bg-white px-2 py-1 dark:border-white/10 dark:bg-gray-900"}
    >
      {wide && (atLimit ? (
        // At a cap the menu would offer nothing: a disabled button, the hint under the header says why.
        <Button variant="secondary" disabled><Plus size={16} aria-hidden="true" />{t("site.add.button")}</Button>
      ) : (
        <span data-site-add className="contents">
          <Menu
            label={t("site.add.button")}
            trigger={<><Plus size={16} aria-hidden="true" />{t("site.add.button")}</>}
            items={addItems}
          />
        </span>
      ))}
      <span className="inline-flex items-center">
        <button
          type="button"
          aria-pressed={site.snap}
          onClick={() => changeSnap({ snap: !site.snap })}
          className={`inline-flex min-h-11 items-center gap-1.5 rounded-l-lg px-3 text-sm sm:min-h-9 ${site.snap ? "bg-garden-50 text-garden-800 dark:bg-garden-500/15 dark:text-garden-200" : "text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-white/10"}`}
        >
          <Magnet size={16} aria-hidden="true" />
          {t("site.snap", { step: fmt.formatLength(site.snapStepCm, { wholeFeet: true }) })}
        </button>
        <Menu
          label={t("site.snapStep", { step: fmt.formatLength(site.snapStepCm, { wholeFeet: true }) })}
          icon={ChevronDown}
          items={stepItems}
          align="start"
        />
      </span>
      {imageButton}
      <IconButton icon={Undo2} label={t("planner.undo")} onClick={undo} disabled={!canUndo} />
      {!wide && <span className="flex-1" />}
    </div>
  );

  const header = !wide && modeActive ? <h1 className="sr-only">{t("site.title")}</h1> : (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-white px-3 py-2 dark:border-white/10 dark:bg-gray-900">
      <h1 className="sr-only">{t("site.title")}</h1>
      {/* While drawing (or calibrating, aligning), that is the only thing on the page: no view switch, no other garden. */}
      {!modeActive && (
        <SegmentedControl
          label={t("site.view.label")}
          value={url.view}
          onChange={url.setView}
          options={[{ value: "map", label: t("site.view.map"), icon: MapIcon }, { value: "list", label: t("site.view.list"), icon: List }]}
          inline
        />
      )}
      {wide && (url.view === "map" || modeActive) && toolbar}
      {!modeActive && <span className="flex-1" />}
      {!modeActive && picker}
    </div>
  );

  const inspector = selected && (
    <SiteInspector
      key={selected.id}
      gardenId={gardenId}
      site={site}
      object={selected}
      ctx={ctx}
      layout={url.view === "list" ? "modal" : wide ? "panel" : "sheet"}
      onClose={closeInspector}
      onRemove={removeFromInspector}
      onOpenPlanner={openPlanner}
      onChangeBedSize={(bedId) => setBedDialog({ open: true, bedId })}
      pushUndo={pushUndo}
      pointCause={pointCause}
    />
  );

  const canvasLabel = t("site.a11y.canvasLabel", { garden: garden.name, count: site.objects.length });

  // The image is not on this device (§5.6), or not to scale yet (§17): a row under the header.
  const imageBanner = image && !modeActive && (resolved.status === "missing" ? (
    <div role="status" data-site-image-missing className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/30 bg-warning/10 px-3 py-2 text-sm text-gray-800 dark:bg-warning/15 dark:text-gray-100">
      <TriangleAlert size={16} aria-hidden="true" className="shrink-0 text-warning" />
      <span className="min-w-[min(100%,14rem)] flex-1">{t("site.image.missingBanner")}</span>
      <span className="flex items-center gap-1">
        <Button size="sm" variant="secondary" onClick={chooseImage} disabled={imageBusy} aria-busy={imageBusy}>
          <ImagePlus size={14} aria-hidden="true" />
          {t("site.image.choose")}
        </Button>
        <Button size="sm" variant="danger-ghost" onClick={() => void removeImage()}>
          <Trash2 size={14} aria-hidden="true" />
          {t("site.image.remove")}
        </Button>
      </span>
    </div>
  ) : image.cmPerPx === null && resolved.status === "ready" ? (
    <div role="status" data-site-image-uncalibrated className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/30 bg-warning/10 px-3 py-2 text-sm text-gray-800 dark:bg-warning/15 dark:text-gray-100">
      <TriangleAlert size={16} aria-hidden="true" className="shrink-0 text-warning" />
      <span className="min-w-[min(100%,10rem)] flex-1">{t("site.image.notToScale")}</span>
      <Button size="sm" variant="secondary" onClick={startCalibrate}>
        <Ruler size={14} aria-hidden="true" />
        {t("site.image.calibrate")}
      </Button>
    </div>
  ) : null);

  const canvasImage = useMemo(() => (image ? { record: image, src: resolved.src, status: resolved.status } : null), [image, resolved.src, resolved.status]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {imageBanner}
      {url.view === "list" && !modeActive ? (
        <>
          <SiteObjectList
            objects={site.objects}
            ctx={ctx}
            unplaced={unplaced}
            onShow={(o) => {
              revealRef.current = o.id;
              url.showOnMap(o.id);
            }}
            onEdit={(o) => url.select(o.id)}
            onRemove={remove}
            onOpenPlanner={openPlanner}
            onPlace={(bedId) => placeAtCentre(bedId)}
            placeDisabled={atLimit !== null}
          />
          {inspector}
        </>
      ) : (
        <>
          {wide && limitHint}
          {!modeActive && <UnplacedBedsTray beds={unplaced} onPlace={placeAndSelect} onPlaceAll={placeAll} disabled={atLimit !== null} />}
          <div className="flex min-h-0 flex-1">
            <SiteCanvas
              apiRef={canvas}
              gardenId={gardenId}
              site={site}
              ctx={ctx}
              plantMap={plantMap}
              selectedId={selected?.id ?? null}
              canvasLabel={canvasLabel}
              status={status}
              onSelect={url.select}
              onDeselect={url.deselect}
              onOpen={onOpen}
              onRemove={remove}
              pushUndo={pushUndo}
              pointCause={pointCause}
              draw={draw}
              onDrawTap={addDrawPoint}
              image={canvasImage}
              imageMode={imageMode}
              calibration={calibration}
              onAlignCommit={onAlignCommit}
            />
            {wide && inspector}
          </div>
          {!wide && (selected && !modeActive ? inspector : <>{!modeActive && limitHint}{toolbar}</>)}
        </>
      )}

      <p aria-live="polite" className="sr-only">{drawLive}</p>
      <p aria-live="polite" className="sr-only">{calibLive}</p>

      <input
        ref={imageInput}
        type="file"
        accept={IMAGE_ACCEPT}
        className="hidden"
        aria-label={t("site.image.choose")}
        data-site-image-input
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void onImageFile(file);
        }}
      />

      <SiteImagePanel
        open={imagePanel}
        onClose={() => setImagePanel(false)}
        image={image}
        status={resolved.status}
        busy={imageBusy}
        onChoose={chooseImage}
        onCalibrate={startCalibrate}
        onAlign={startAlign}
        onRemove={() => void removeImage()}
        onPatch={patchImage}
      />

      <Modal
        open={choice !== null}
        onClose={() => setChoice(null)}
        title={t("site.image.replaceTitle")}
        description={choice?.similar ? t("site.image.replaceSimilar") : t("site.image.replaceDifferent")}
        footer={choice && (
          <>
            <Button variant="ghost" onClick={() => setChoice(null)}>{t("common.cancel")}</Button>
            <Button variant="secondary" onClick={() => resolveChoice(false)} data-site-choice="recalibrate">
              {t("site.image.recalibrate")}
            </Button>
            <Button variant={choice.similar ? "primary" : "secondary"} onClick={() => resolveChoice(true)} autoFocus={choice.similar} data-site-choice="keep">
              {t("site.image.keepPlacement")}
            </Button>
          </>
        )}
      >
        {choice && <p className="text-sm text-gray-600 dark:text-gray-300">{t("site.image.replaceKeepHint")}</p>}
      </Modal>

      <Modal open={addSheet} onClose={() => setAddSheet(false)} title={t("site.add.title")}>
        <ul className="grid grid-cols-2 gap-2">
          {addItems.map((item) => {
            const Icon = item.icon;
            return (
              <li key={item.label}>
                <button
                  type="button"
                  disabled={item.disabled}
                  onClick={item.onSelect}
                  className="flex min-h-14 w-full items-center gap-3 rounded-lg border border-gray-200 px-3 text-left text-sm font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50 dark:border-white/10 dark:text-gray-100 dark:hover:bg-white/5"
                >
                  <Icon size={20} aria-hidden="true" className="text-garden-700 dark:text-garden-300" />
                  {item.label}
                </button>
              </li>
            );
          })}
        </ul>
        {(atLimit ?? lineBlocked) && <p className="mt-3 text-sm text-gray-600 dark:text-gray-300">{t(`site.limit.${atLimit ?? lineBlocked}`)}</p>}
      </Modal>

      <Modal
        open={labelDialog.open}
        onClose={() => setLabelDialog({ open: false, text: "" })}
        title={t("site.kind.label")}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setLabelDialog({ open: false, text: "" })}>{t("common.cancel")}</Button>
            <Button
              disabled={!labelDialog.text.trim()}
              onClick={() => {
                const [cx, cy] = centre().map(Math.round) as SitePoint;
                const text = labelDialog.text.trim();
                setLabelDialog({ open: false, text: "" });
                addObject({ kind: "label", x: cx, y: cy, text });
              }}
            >
              {t("site.add.labelAdd")}
            </Button>
          </>
        )}
      >
        <Input label={t("site.add.labelText")} value={labelDialog.text} maxLength={200} autoFocus onChange={(e) => setLabelDialog({ open: true, text: e.target.value })} />
      </Modal>

      {bedDialog.open && (
        <BedDialog
          key={bedDialog.bedId ?? "new"}
          open
          bed={bedDialog.bedId ? garden.beds.find((b) => b.id === bedDialog.bedId) : undefined}
          gridCellSizeCm={gridCellSizeCm}
          onClose={() => setBedDialog({ open: false })}
          onSave={createBed}
        />
      )}
    </div>
  );
}

/** A Draw-bar tool: labelled on wider screens; on a phone the row has room for icons only (named by aria-label). */
function DrawTool({ wide, icon: Icon, label, onClick, disabled }: { wide: boolean; icon: LucideIcon; label: string; onClick: () => void; disabled: boolean }) {
  if (!wide) return <IconButton icon={Icon} label={label} onClick={onClick} disabled={disabled} />;
  return <Button variant="ghost" onClick={onClick} disabled={disabled}><Icon size={16} aria-hidden="true" />{label}</Button>;
}

/**
 * Align mode's bar (§5.3): what to do, the image's top-left and angle as
 * numbers (the keyboard path; applied on Enter or when the field is left,
 * one write and one undo entry each) and *Done*, which locks the image.
 */
function AlignBar({ wide, image, onPatch, onDone, toolbarRef }: {
  wide: boolean; image: SiteImage; onPatch: (patch: Partial<Pick<SiteImage, "x" | "y" | "rotationDeg">>) => void; onDone: () => void;
  toolbarRef: (el: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const [x, setX] = useState<number | null>(image.x);
  const [y, setY] = useState<number | null>(image.y);
  const [deg, setDeg] = useState(fmt.formatNumber(image.rotationDeg, { maximumFractionDigits: 1 }));
  // A drag (or an undo) moves the image: the fields follow (state adjusted during render).
  const [synced, setSynced] = useState({ x: image.x, y: image.y, r: image.rotationDeg });
  if (synced.x !== image.x || synced.y !== image.y || synced.r !== image.rotationDeg) {
    setSynced({ x: image.x, y: image.y, r: image.rotationDeg });
    setX(image.x);
    setY(image.y);
    setDeg(fmt.formatNumber(image.rotationDeg, { maximumFractionDigits: 1 }));
  }
  const degValue = Number(deg.trim().replace(",", ".").replace("\u2212", "-"));
  const degInvalid = deg.trim() === "" || !Number.isFinite(degValue);
  const apply = () => {
    const patch: Partial<Pick<SiteImage, "x" | "y" | "rotationDeg">> = {};
    const cm = (v: number) => Math.round(v * 10) / 10;
    if (x !== null && Number.isFinite(x) && cm(x) !== image.x) patch.x = cm(x);
    if (y !== null && Number.isFinite(y) && cm(y) !== image.y) patch.y = cm(y);
    if (!degInvalid && normalizeDeg(degValue) !== image.rotationDeg) patch.rotationDeg = normalizeDeg(degValue);
    if (Object.keys(patch).length) onPatch(patch);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      apply();
    }
  };
  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t("site.align.toolbar")}
      data-site-toolbar
      data-site-align-bar
      className={wide
        ? "flex min-w-0 flex-1 flex-wrap items-end gap-x-3 gap-y-2"
        : "flex shrink-0 flex-col gap-2 border-t border-gray-200 bg-white px-3 pt-2 pb-2 dark:border-white/10 dark:bg-gray-900"}
    >
      <div className="min-w-0 flex-1 text-sm text-gray-800 dark:text-gray-100">
        <p className="font-medium">{t("site.align.title")}</p>
        <p className="text-xs text-gray-600 dark:text-gray-300">{t("site.align.hint")}</p>
      </div>
      <div className={`grid grid-cols-3 items-end gap-2 ${wide ? "w-96" : ""}`}>
        <UnitInput unit="m" label={t("site.inspector.x")} value={x === null ? null : x / 100} onValueChange={(m) => setX(m === null ? null : m * 100)} onBlur={apply} onKeyDown={onKey} signed example={{ metric: 4.5, imperial: 15 }} />
        <UnitInput unit="m" label={t("site.inspector.y")} value={y === null ? null : y / 100} onValueChange={(m) => setY(m === null ? null : m * 100)} onBlur={apply} onKeyDown={onKey} signed example={{ metric: 3, imperial: 10 }} />
        <Input
          label={t("site.inspector.rotation")}
          value={deg}
          inputMode="decimal"
          onChange={(e) => setDeg(e.target.value)}
          onBlur={apply}
          onKeyDown={onKey}
          error={degInvalid ? t("site.inspector.rotationInvalid") : undefined}
        />
      </div>
      <div className={`flex items-center gap-2 ${wide ? "" : "justify-end"}`}>
        <Button onClick={() => { apply(); onDone(); }}>{t("site.draw.done")}</Button>
      </div>
    </div>
  );
}
