import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, Maximize, Plus, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import {
  DndContext, KeyboardSensor, MouseSensor, useDraggable, useSensor, useSensors,
  type Announcements, type DragEndEvent, type DragMoveEvent, type DragStartEvent, type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Plant } from "@/types/plant";
import type { Bed } from "@/types/garden";
import type { SiteImage, SiteLayer, SiteObject, SiteObjectPatch, SitePoint } from "@/types/site";
import {
  centreOf, clampCoord, insertLinePoint, isLineObject, LINE_POINTS_MAX, objectAt, objectContains, lineSegments, nearestInDirection, objectBounds, objectPolygon, readingOrder,
  removeLinePoint, rotateAboutCentre, siteBounds, siteImageBounds, siteObjectLabel, siteObjectName, snapToEdges, snapValue, worldToImage, imageScale,
  type Guide, type Rect, type SiteBedStatus, type SiteCtx, type SiteLimitCause,
} from "@/lib/site";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { IconButton } from "@/components/ui/IconButton";
import { useToast } from "@/components/ui/Toast";
import { PinchAwareTouchSensor } from "./pinchAwareTouchSensor";
import { useSiteViewport, OVERSCAN, type SiteViewport } from "./useSiteViewport";
import { SiteDefs, sortedObjects } from "./SiteRenderer";
import { SiteObjectShape } from "./SiteObjectShape";
import { useRenderProbe, zoomBucket } from "./renderProbe";
import { ScaleBar } from "./ScaleBar";
import { SensorBadgeLayer, SensorBadgeLegend } from "./SensorBadges";
import type { SensorBadge } from "@/lib/sensorBadges";
import { CompassRose } from "./CompassRose";
import { SiteHandles, type HandleEdit } from "./SiteHandles";
import { CLOSE_PX, SiteDrawLayer, type DrawState } from "./SiteDrawLayer";
import { SiteAlignHandles, SiteImageLayer, type ImagePose } from "./SiteImageLayer";
import { CalibrateLayer, CalibrationLoupe, type CalibrationPoints, type LoupeState } from "./CalibrateImage";
import type { SiteImageStatus } from "./useSiteImage";
import { SiteShadows, SunDial } from "./SunOverlay";
import type { CanvasSun } from "./useSiteSun";

/** The aerial image as the page resolved it (§5.6). */
export interface CanvasImage {
  record: SiteImage;
  src: string | null;
  status: SiteImageStatus;
}

/** Calibrate mode (§5.2): the points in image px, and what a tap or a drag does to them. */
export interface CanvasCalibration {
  points: CalibrationPoints;
  onChange: (index: 0 | 1, p: SitePoint) => void;
  /** A tap on the map, in image px (may lie outside the picture). */
  onTap: (p: SitePoint) => void;
}

/** What the page can ask of the canvas: where the centre is, focus or reveal an object. */
export interface SiteCanvasApi {
  /** The world point at the centre of the visible map. */
  centre: () => SitePoint;
  /** Focuses the object (without scrolling) once it is rendered, panning it into view. */
  focusObject: (id: string, opts?: { instant?: boolean }) => void;
  /** Centres the view on the object. */
  showObject: (id: string, opts?: { instant?: boolean }) => void;
  /** The object after this one in reading order (else the one before): where the focus goes after a delete. */
  neighbourOf: (id: string) => string | null;
  /** Focuses the canvas itself (nothing left to focus on it). */
  focusCanvas: () => void;
  viewport: () => SiteViewport;
}

interface Props {
  gardenId: string;
  site: SiteLayer;
  ctx: SiteCtx;
  plantMap: Map<string, Plant>;
  selectedId: string | null;
  canvasLabel: string;
  status: Map<string, SiteBedStatus>;
  onSelect: (id: string, via: "tap" | "drag") => void;
  onDeselect: () => void;
  /** Enter or double-click: a bed opens in the planner, anything else in the inspector. */
  onOpen: (o: SiteObject) => void;
  /** Delete / Backspace on an object. */
  onRemove: (o: SiteObject) => void;
  pushUndo: (action: { label: string; undo: () => void }) => void;
  /** Why no vertex may be inserted (the site's points, bytes or all maps' bytes at their cap); null = room left. */
  pointCause: SiteLimitCause;
  /** Draw mode (§7.1): the line being drawn; the objects ignore pointers while it is set. */
  draw?: DrawState | null;
  /** A tap or click in Draw mode, snapped; `nearFirst` when it is within 20 px of the first point. */
  onDrawTap?: (world: SitePoint, opts: { nearFirst: boolean }) => void;
  /** The aerial image under the plan, if the map has one. */
  image?: CanvasImage | null;
  /** Calibrate: the image only, points A/B; Align: the image is the only thing that moves (§5.2–5.3). */
  imageMode?: "calibrate" | "align" | null;
  calibration?: CanvasCalibration | null;
  /** The end of an Align gesture: the image's new pose (one write). */
  onAlignCommit?: (pose: ImagePose) => void;
  /** The sun layer and North mode (§9.1): the dial over the map, the shadows on it, the north needle. */
  sun?: CanvasSun | null;
  /** Sensor badges (docs/design/iot.md §9.3); null while the layer is off or a mode runs. */
  badges?: CanvasBadges | null;
  apiRef?: Ref<SiteCanvasApi>;
}

export interface CanvasBadges {
  places: readonly SensorBadge[];
  garden: readonly SensorBadge[];
  /** When the list was fetched (ages in the badges' names). */
  nowMs: number;
  /** Opens a badge's history (SensorDetail). */
  onOpen: (b: SensorBadge) => void;
}

/** Edge snap tolerance in screen px (§7.2). */
const EDGE_SNAP_PX = 8;

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/**
 * The editor surface (§6.2): the overscanned <svg> with pan and zoom
 * (useSiteViewport), one dnd-kit draggable per object, the roving tab stop,
 * keyboard moves and rotation, zoom buttons, scale bar and compass.
 */
export function SiteCanvas({
  gardenId, site, ctx, plantMap, selectedId, canvasLabel, status, onSelect, onDeselect, onOpen, onRemove, pushUndo, pointCause,
  draw = null, onDrawTap, image = null, imageMode = null, calibration = null, onAlignCommit, sun = null, badges = null, apiRef,
}: Props) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const plantName = usePlantName();
  const { toast } = useToast();
  const { moveSiteObjects, restoreSiteObjects, updateSiteObject } = useStore(useShallow((s) => ({
    moveSiteObjects: s.moveSiteObjects, restoreSiteObjects: s.restoreSiteObjects, updateSiteObject: s.updateSiteObject,
  })));
  const idPrefix = `site-${gardenId.replace(/[^a-zA-Z0-9_-]/g, "")}-`;

  const boxRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const gRef = useRef<SVGGElement>(null);
  const dragActiveRef = useRef(false);
  // Calibrate mode shows the picture only, so the view fits the picture.
  const calibrating = imageMode === "calibrate" && image !== null;
  const aligning = imageMode === "align" && image !== null;
  const imageRecord = image?.record ?? null;
  const content = useMemo(() => (calibrating && imageRecord ? siteImageBounds(imageRecord) : siteBounds(site, ctx)), [calibrating, imageRecord, site, ctx]);
  // Draw mode: two quick taps are two vertices, not a zoom; a tap adds a vertex instead of deselecting.
  const noDoubleTapRef = useRef(false);
  /** The background tap, set below once the view and the snapping exist (the viewport calls the latest). */
  const tapRef = useRef<(at: SitePoint, e: PointerEvent) => void>(() => {});
  const vp = useSiteViewport({ boxRef, wrapRef, svgRef, gRef, content, dragActiveRef, onBackgroundTap: (at, e) => tapRef.current(at, e), noDoubleTapRef });
  const zoom = zoomBucket(vp.view.s);
  const getViewRef = useRef(vp.getView);
  useEffect(() => {
    getViewRef.current = vp.getView;
  });

  const objects = useMemo(
    () => (calibrating ? [] : sortedObjects(site.objects).filter((o) => o.kind !== "bed" || ctx.beds.has(o.bedId))),
    [calibrating, site.objects, ctx.beds],
  );
  const byId = useMemo(() => new Map(objects.map((o) => [o.id, o])), [objects]);
  const order = useMemo(() => readingOrder(objects, ctx), [objects, ctx]);
  // Each node builds its own label from this (memoised on the object): an edit on the map rebuilds
  // the changed object's label only. It changes with the beds, the bed status or the language.
  const labelOf = useCallback(
    (o: SiteObject) => siteObjectLabel(o, ctx, fmt, t, { status: o.kind === "bed" ? status.get(o.bedId) : undefined, plantName, plantMap }),
    [ctx, fmt, t, status, plantName, plantMap],
  );

  // --- roving tab stop and focus -----------------------------------------------------------
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const stopId = (selectedId && byId.has(selectedId) ? selectedId : null) ?? (focusedId && byId.has(focusedId) ? focusedId : null) ?? order[0]?.id ?? null;
  const pendingFocus = useRef<{ id: string; instant?: boolean } | null>(null);
  const [live, setLive] = useState("");

  const elementOf = useCallback((id: string) => svgRef.current?.querySelector<SVGGElement>(`[data-site-object="${CSS.escape(id)}"]`) ?? null, []);

  const reveal = useCallback((id: string, instant?: boolean) => {
    const o = byId.get(id);
    if (o) vp.ensureVisible(objectBounds(o, ctx), { instant });
  }, [byId, ctx, vp]);

  const focusNow = useCallback((id: string, instant?: boolean) => {
    const el = elementOf(id);
    if (!el) return false;
    // Never let the browser scroll the canvas box (or main) to the element: the view pans instead (§8).
    el.focus({ preventScroll: true });
    reveal(id, instant);
    return true;
  }, [elementOf, reveal]);

  const focusObject = useCallback((id: string, opts: { instant?: boolean } = {}) => {
    setFocusedId(id);
    if (!focusNow(id, opts.instant)) pendingFocus.current = { id, instant: opts.instant };
  }, [focusNow]);

  useLayoutEffect(() => {
    const p = pendingFocus.current;
    if (p && focusNow(p.id, p.instant)) pendingFocus.current = null;
  });

  const neighbourOf = useCallback((id: string) => {
    const i = order.findIndex((x) => x.id === id);
    if (i < 0) return null;
    return (order[i + 1] ?? order[i - 1])?.id ?? null;
  }, [order]);

  useImperativeHandle(apiRef, () => ({
    centre: () => {
      const v = vp.getView();
      return [clampCoord((vp.size.w / 2 - v.tx) / v.s), clampCoord((vp.size.h / 2 - v.ty) / v.s)];
    },
    focusObject,
    showObject: (id, opts = {}) => {
      const o = byId.get(id);
      if (o) vp.panTo(centreOf(o, ctx), opts);
    },
    neighbourOf,
    focusCanvas: () => svgRef.current?.focus({ preventScroll: true }),
    viewport: () => vp,
  }), [vp, focusObject, byId, ctx, neighbourOf]);

  const resetScroll = useCallback(() => {
    // A focus that slipped past preventScroll (native Tab) must not leave the canvas box scrolled.
    const box = boxRef.current;
    if (box && (box.scrollTop || box.scrollLeft)) { box.scrollTop = 0; box.scrollLeft = 0; }
    const main = box?.closest("main");
    if (main && (main.scrollTop || main.scrollLeft)) { main.scrollTop = 0; main.scrollLeft = 0; }
  }, []);

  // The selection stays in view when the canvas shrinks (the phone's inspector sheet opens).
  // Only on a new selection or a new box size, not on every edit of the object (reveal through a ref).
  const { w: boxW, h: boxH } = vp.size;
  const revealRef = useRef(reveal);
  useEffect(() => {
    revealRef.current = reveal;
  });
  const { touch } = vp;
  useEffect(() => {
    // A selection is an interaction: the inspector it opens must not re-fit (rescale) the plan.
    if (selectedId) touch();
  }, [selectedId, touch]);
  useEffect(() => {
    if (selectedId && boxW > 0 && boxH > 0 && !dragActiveRef.current) revealRef.current(selectedId);
  }, [selectedId, boxW, boxH]);

  // How the last focus came about: a mouse or finger pressing an object focuses it too, and
  // revealing that object would slide the map under the starting drag. Only a keyboard focus pans.
  const pointerFocus = useRef(false);
  const onObjectFocus = useCallback((id: string) => {
    resetScroll();
    setFocusedId(id);
    if (!pointerFocus.current) reveal(id);
  }, [reveal, resetScroll]);
  useEffect(() => {
    const onKey = () => {
      pointerFocus.current = false;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Entering or leaving Calibrate mode frames what it shows: the picture, then the plan again.
  const { fit: fitView } = vp;
  const fittedFor = useRef(calibrating);
  useEffect(() => {
    if (fittedFor.current === calibrating) return;
    fittedFor.current = calibrating;
    fitView();
  }, [calibrating, fitView]);

  // --- the aerial image (§5.2–5.3) -----------------------------------------------------------
  const [imagePose, setImagePose] = useState<ImagePose | null>(null);
  const [loupe, setLoupe] = useState<{ state: LoupeState; box: DOMRect | null; scale: number } | null>(null);
  // The loupe's frame is read when the finger moves (not during render).
  const onLoupe = useCallback((state: LoupeState | null) => {
    setLoupe(state && imageRecord ? { state, box: boxRef.current?.getBoundingClientRect() ?? null, scale: getViewRef.current().s * imageScale(imageRecord) } : null);
  }, [imageRecord]);
  const shownImage = useMemo(() => (imageRecord && imagePose ? { ...imageRecord, ...imagePose } : imageRecord), [imageRecord, imagePose]);
  const alignCommitRef = useRef(onAlignCommit);
  useEffect(() => {
    alignCommitRef.current = onAlignCommit;
  });
  const onAlignPreview = useCallback((pose: ImagePose | null) => setImagePose(pose), []);
  const onAlignEnd = useCallback((pose: ImagePose) => {
    touch();
    alignCommitRef.current?.(pose);
  }, [touch]);
  const calibrationRef = useRef(calibration);
  useEffect(() => {
    calibrationRef.current = calibration;
  });
  const onCalibrationChange = useCallback((index: 0 | 1, p: SitePoint) => calibrationRef.current?.onChange(index, p), []);

  // --- moves ------------------------------------------------------------------------------
  /** The selected object as a running handle gesture would leave it (only its node re-renders). */
  const [handlePreview, setHandlePreview] = useState<SiteObject | null>(null);
  const [vertexMenu, setVertexMenu] = useState<{ id: string; index: number; at: SitePoint } | null>(null);
  const [preview, setPreview] = useState<{ id: string; x: number; y: number } | null>(null);
  const dragStart = useRef<SiteObject | null>(null);
  const keyboardDrag = useRef(false);
  const altRef = useRef(false);
  const posText = (x: number, y: number) => t("site.a11y.position", { x: fmt.formatLength(x), y: fmt.formatLength(y) });

  const snapPose = useCallback((x: number, y: number) => {
    const free = altRef.current || !site.snap;
    return free ? { x: clampCoord(x), y: clampCoord(y) } : { x: clampCoord(snapValue(x, site.snapStepCm)), y: clampCoord(snapValue(y, site.snapStepCm)) };
  }, [site.snap, site.snapStepCm]);

  /** A world point on the grid (unless snapping is off or Alt is held). */
  const snapPoint = useCallback((p: SitePoint, alt: boolean): SitePoint => {
    const free = alt || !site.snap;
    return free ? [clampCoord(p[0]), clampCoord(p[1])] : [clampCoord(snapValue(p[0], site.snapStepCm)), clampCoord(snapValue(p[1], site.snapStepCm))];
  }, [site.snap, site.snapStepCm]);

  /** Client px → world cm with the live view (also mid-gesture). */
  // vp is a new object every render; its getView is stable between view commits (the handles' memo needs that).
  const getView = vp.getView;
  const toWorld = useCallback((clientX: number, clientY: number): SitePoint => {
    const r = boxRef.current?.getBoundingClientRect();
    const v = getView();
    return [(clientX - (r?.left ?? 0) - v.tx) / v.s, (clientY - (r?.top ?? 0) - v.ty) / v.s];
  }, [getView]);
  const toWorldSnapped = useCallback((clientX: number, clientY: number, alt: boolean) => snapPoint(toWorld(clientX, clientY), alt), [snapPoint, toWorld]);

  const tapThroughRef = useRef<(client: SitePoint) => void>(() => {});
  const onTapThrough = useCallback((client: SitePoint) => tapThroughRef.current(client), []);
  // A tap on the background deselects; in Draw mode it adds a vertex (snapped), and two quick taps stay two taps.
  useEffect(() => {
    noDoubleTapRef.current = draw !== null || calibrating;
    tapRef.current = (at, e) => {
      if (calibrating && calibration && imageRecord) {
        const v = vp.getView();
        calibration.onTap(worldToImage(imageRecord, [(at[0] - v.tx) / v.s, (at[1] - v.ty) / v.s]));
        return;
      }
      if (aligning) return;
      if (!draw) {
        onDeselect();
        return;
      }
      const v = vp.getView();
      const first = draw.points[0];
      const nearFirst = !!first && Math.hypot(first[0] * v.s + v.tx - at[0], first[1] * v.s + v.ty - at[1]) <= CLOSE_PX;
      onDrawTap?.(snapPoint([(at[0] - v.tx) / v.s, (at[1] - v.ty) / v.s], e.altKey), { nearFirst });
    };
    tapThroughRef.current = (client) => {
      // The topmost other object under the handle (lines within 6 px), as a tap there would have picked;
      // a tap that lands on the selected object itself (the inner edge of a corner target) keeps it.
      const at = toWorld(client[0], client[1]);
      const selected = selectedId ? byId.get(selectedId) : undefined;
      if (selected && objectContains(selected, at, ctx)) return;
      const hit = objectAt(objects, at, ctx, { except: selectedId ?? undefined, slopCm: 6 / vp.getView().s });
      if (hit) onSelect(hit.id, "tap");
    };
  });

  const commitMove = useCallback((before: SiteObject, x: number, y: number, rotationDeg?: number) => {
    if (x === before.x && y === before.y && (rotationDeg === undefined || rotationDeg === before.rotationDeg)) return;
    touch();
    moveSiteObjects(gardenId, [{ id: before.id, x, y, rotationDeg }]);
    const snapshot = structuredClone(before);
    pushUndo({ label: "move", undo: () => restoreSiteObjects(gardenId, [snapshot]) });
  }, [gardenId, moveSiteObjects, restoreSiteObjects, pushUndo, touch]);

  const sRef = useRef(vp.view.s);
  useEffect(() => {
    sRef.current = vp.view.s;
  });
  const stepRef = useRef(site.snapStepCm);
  useEffect(() => {
    stepRef.current = site.snapStepCm;
  });

  // Picked up: arrows move by the snap step (Shift × 10, Alt 1 cm), in screen px so delta / s is the step (§8).
  const coordinateGetter: KeyboardCoordinateGetter = useCallback((event, { currentCoordinates }) => {
    altRef.current = event.altKey;
    const cm = event.altKey ? 1 : event.shiftKey ? stepRef.current * 10 : stepRef.current;
    const px = cm * sRef.current;
    switch (event.code) {
      case "ArrowRight": return { ...currentCoordinates, x: currentCoordinates.x + px };
      case "ArrowLeft": return { ...currentCoordinates, x: currentCoordinates.x - px };
      case "ArrowDown": return { ...currentCoordinates, y: currentCoordinates.y + px };
      case "ArrowUp": return { ...currentCoordinates, y: currentCoordinates.y - px };
      default: return undefined;
    }
  }, []);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(PinchAwareTouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor, { keyboardCodes: { start: ["Space"], end: ["Space", "Enter"], cancel: ["Escape"] }, coordinateGetter }),
  );

  /** Bounds of the other objects in view at the pick-up: what a mouse or touch drag snaps its edges to. */
  const othersRef = useRef<Rect[]>([]);
  const [guides, setGuides] = useState<Guide[]>([]);
  const poseOf = (e: DragMoveEvent | DragEndEvent) => {
    const o = dragStart.current;
    if (!o) return null;
    const s = sRef.current;
    const pose = snapPose(o.x + e.delta.x / s, o.y + e.delta.y / s);
    // Edge snap after the grid (§7.2), not for keyboard moves: they move by exact steps.
    if (keyboardDrag.current || altRef.current || !site.snap || othersRef.current.length === 0) return { ...pose, guides: [] as Guide[] };
    const moving = objectBounds({ ...o, x: pose.x, y: pose.y } as SiteObject, ctx);
    const r = snapToEdges(moving, othersRef.current, EDGE_SNAP_PX / s);
    return { x: clampCoord(pose.x + r.dx), y: clampCoord(pose.y + r.dy), guides: r.guides };
  };

  const onDragStart = (e: DragStartEvent) => {
    const o = byId.get(String(e.active.id));
    if (!o) return;
    dragActiveRef.current = true;
    keyboardDrag.current = e.activatorEvent instanceof KeyboardEvent;
    altRef.current = false;
    vp.cancelGesture();
    setVertexMenu(null);
    dragStart.current = o;
    // The objects in view (with a quarter view around it), once per drag.
    const v = vp.getView();
    const { w, h } = vp.size;
    const view: Rect = { x: (-v.tx - w / 4) / v.s, y: (-v.ty - h / 4) / v.s, width: (1.5 * w) / v.s, height: (1.5 * h) / v.s };
    othersRef.current = keyboardDrag.current ? [] : objects.filter((x) => x.id !== o.id).map((x) => objectBounds(x, ctx)).filter((b) =>
      b.x <= view.x + view.width && b.x + b.width >= view.x && b.y <= view.y + view.height && b.y + b.height >= view.y);
    setPreview({ id: o.id, x: o.x, y: o.y });
  };
  const onDragMove = (e: DragMoveEvent) => {
    if (!keyboardDrag.current) altRef.current = (e.activatorEvent as MouseEvent | null)?.altKey ?? false;
    const pose = poseOf(e);
    const o = dragStart.current;
    if (pose && o) {
      setPreview((p) => (p && p.x === pose.x && p.y === pose.y ? p : { id: o.id, x: pose.x, y: pose.y }));
      setGuides((g) => (JSON.stringify(g) === JSON.stringify(pose.guides) ? g : pose.guides));
    }
  };
  const endDrag = () => {
    dragActiveRef.current = false;
    dragStart.current = null;
    othersRef.current = [];
    setPreview(null);
    setGuides([]);
  };
  const onDragEnd = (e: DragEndEvent) => {
    const o = dragStart.current;
    const pose = poseOf(e);
    endDrag();
    if (o && pose) commitMove(o, pose.x, pose.y);
    // Selected at the drop, not the pick-up: opening the inspector mid-drag would resize the canvas under the pointer.
    if (o) onSelect(o.id, "drag");
    if (o && keyboardDrag.current) requestAnimationFrame(() => focusNow(o.id, true));
  };
  const onDragCancel = () => {
    const o = dragStart.current;
    endDrag();
    if (o && keyboardDrag.current) requestAnimationFrame(() => focusNow(o.id, true));
  };

  // Track Alt while a mouse drag runs (dnd-kit passes only the first event).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (dragActiveRef.current && !keyboardDrag.current) altRef.current = e.altKey;
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
    };
  }, []);

  const nameOf = (id: string | number) => {
    const o = byId.get(String(id));
    return o ? siteObjectName(o, ctx, t, plantName) : "";
  };
  const previewRef = useRef(preview);
  useEffect(() => {
    previewRef.current = preview;
  });
  const announcements: Announcements = {
    // Spoken for keyboard drags only: a mouse or touch drag is seen, and its "picked up" would interrupt.
    onDragStart: ({ active }) => {
      const o = keyboardDrag.current ? byId.get(String(active.id)) : undefined;
      return o ? t("site.a11y.pickedUp", { name: nameOf(active.id), position: posText(o.x, o.y) }) : undefined;
    },
    onDragMove: () => {
      const p = previewRef.current;
      return keyboardDrag.current && p ? t("site.a11y.movedTo", { x: fmt.formatLength(p.x), y: fmt.formatLength(p.y) }) : undefined;
    },
    onDragOver: () => undefined,
    onDragEnd: ({ active }) => (keyboardDrag.current && byId.has(String(active.id)) ? t("site.a11y.dropped", { name: nameOf(active.id) }) : undefined),
    onDragCancel: ({ active }) => {
      const o = keyboardDrag.current ? byId.get(String(active.id)) : undefined;
      return o ? t("site.a11y.cancelled", { x: fmt.formatLength(o.x), y: fmt.formatLength(o.y) }) : undefined;
    },
  };

  // --- keys ---------------------------------------------------------------------------------
  const rotate = useCallback((o: SiteObject, by: number) => {
    const pose = rotateAboutCentre(o, o.rotationDeg + by, ctx);
    commitMove(o, pose.x, pose.y, pose.rotationDeg);
  }, [ctx, commitMove]);

  // --- handles (§7.3) --------------------------------------------------------------------------
  const lineFull = (o: SiteObject) => isLineObject(o) && o.points.length >= LINE_POINTS_MAX;

  /** One store write and one undo entry per handle gesture or vertex-menu action. */
  const commitEdit = useCallback((before: SiteObject, after: SiteObject, edit: HandleEdit) => {
    if (edit === "rotate") {
      commitMove(before, after.x, after.y, after.rotationDeg);
      return;
    }
    const patch: Record<string, unknown> = {};
    for (const k of ["x", "y", "rotationDeg", "widthCm", "heightCm", "diameterCm", "points", "closed"] as const) {
      const a = (after as unknown as Record<string, unknown>)[k];
      const b = (before as unknown as Record<string, unknown>)[k];
      if (JSON.stringify(a) !== JSON.stringify(b)) patch[k] = a;
    }
    if (Object.keys(patch).length === 0) return;
    touch();
    if (!updateSiteObject(gardenId, before.id, patch as SiteObjectPatch)) {
      toast(t(`site.limit.${pointCause ?? "points"}`), "error");
      return;
    }
    const snapshot = structuredClone(before);
    pushUndo({ label: edit, undo: () => restoreSiteObjects(gardenId, [snapshot]) });
  }, [commitMove, touch, updateSiteObject, gardenId, toast, t, pointCause, pushUndo, restoreSiteObjects]);

  // A stable callback for the memoised handles; the latest commitEdit (toast, limits, undo) runs.
  const commitEditRef = useRef(commitEdit);
  useEffect(() => {
    commitEditRef.current = commitEdit;
  });
  const onHandleCommit = useCallback((before: SiteObject, after: SiteObject, edit: HandleEdit) => commitEditRef.current(before, after, edit), []);
  const onHandlePreview = useCallback((o: SiteObject | null) => setHandlePreview(o), []);
  const onHandleGestureStart = useCallback(() => setVertexMenu(null), []);
  const onHandlesDismiss = useCallback(() => {
    setVertexMenu(null);
    setHandlePreview(null);
  }, []);
  /** The vertex menu closes (Esc, a press outside): the focus goes back to the line, not to the page. */
  const closeVertexMenu = useCallback((how: "escape" | "outside") => {
    const id = vertexMenu?.id;
    setVertexMenu(null);
    if (!id) return;
    const back = () => elementOf(id)?.focus({ preventScroll: true });
    if (how === "escape") back();
    // A press outside may focus what it landed on; only a focus left on nothing comes back.
    else requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body || !a.isConnected) back();
    });
  }, [vertexMenu?.id, elementOf]);
  const onVertexMenu = useCallback((id: string, index: number, client: SitePoint) => {
    const r = boxRef.current?.getBoundingClientRect();
    setVertexMenu({ id, index, at: [client[0] - (r?.left ?? 0), client[1] - (r?.top ?? 0)] });
  }, []);
  const handleSnap = useMemo(() => ({ stepCm: site.snap ? site.snapStepCm : null }), [site.snap, site.snapStepCm]);

  const editVertex = (how: "insert" | "delete") => {
    const m = vertexMenu;
    setVertexMenu(null);
    const o = m ? byId.get(m.id) : undefined;
    if (!m || !o || !isLineObject(o)) return;
    const line = o;
    // Insert after the vertex; the last vertex of an open line has no segment after it, so before it.
    const segment = m.index < lineSegments(line) ? m.index : m.index - 1;
    const after = how === "delete" ? removeLinePoint(line, m.index) : insertLinePoint(line, segment);
    if (after) commitEdit(line, after, how === "delete" ? "vertex" : "insert");
    requestAnimationFrame(() => focusNow(line.id, true));
  };

  const onObjectKey = (e: KeyboardEvent, o: SiteObject): boolean => {
    if (dragActiveRef.current || e.target !== e.currentTarget) return false;
    // Ctrl/Cmd chords belong to the browser and the page (reload, zoom, undo), never to the object.
    if (e.ctrlKey || e.metaKey) return true;
    const dirs: Record<string, "up" | "down" | "left" | "right"> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    if (dirs[e.key]) {
      e.preventDefault();
      const next = nearestInDirection(o.id, dirs[e.key], { ...site, objects }, ctx);
      if (next) {
        if (selectedId) onSelect(next, "tap");
        focusObject(next);
      }
      return true;
    }
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? order[0] : order.at(-1);
      if (next) {
        if (selectedId) onSelect(next.id, "tap");
        focusObject(next.id);
      }
      return true;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      onOpen(o);
      return true;
    }
    if (e.key === "Escape") {
      if (selectedId) {
        e.preventDefault();
        onDeselect();
      }
      return true;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const next = neighbourOf(o.id);
      onRemove(o);
      if (next) focusObject(next);
      else svgRef.current?.focus({ preventScroll: true });
      return true;
    }
    // By the physical key: Alt+R on a Mac types "®".
    if (e.code === "KeyR") {
      e.preventDefault();
      if (o.locked) {
        setLive(t("site.a11y.lockedNoMove"));
        return true;
      }
      rotate(o, (e.shiftKey ? -1 : 1) * (e.altKey ? 1 : 15));
      return true;
    }
    if (e.code === "Space" && o.locked) {
      e.preventDefault();
      setLive(t("site.a11y.lockedNoMove"));
      return true;
    }
    return false;
  };

  const announceZoom = (s: number) => {
    const fitted = vp.minScale * 4;
    setLive(t("site.a11y.zoom", { percent: fmt.formatPercent(s / fitted) }));
  };
  const zoomBy = (factor: number) => {
    vp.zoomBy(factor);
    announceZoom(vp.getView().s);
  };
  const fit = () => {
    vp.fit();
    announceZoom(vp.getView().s);
  };

  const onCanvasKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.target !== e.currentTarget || isTyping(e.target) || e.ctrlKey || e.metaKey) return;
    const { w, h } = vp.size;
    const pans: Record<string, [number, number]> = { ArrowLeft: [0.1 * w, 0], ArrowRight: [-0.1 * w, 0], ArrowUp: [0, 0.1 * h], ArrowDown: [0, -0.1 * h] };
    if (pans[e.key]) {
      e.preventDefault();
      vp.panBy(...pans[e.key]);
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomBy(1.25);
    } else if (e.key === "-" || e.key === "\u2212") {
      e.preventDefault();
      zoomBy(0.8);
    } else if (e.key === "0") {
      e.preventDefault();
      fit();
    } else if (e.key === "Escape" && selectedId) {
      e.preventDefault();
      onDeselect();
    }
  };

  // Stable handlers for the memoised nodes.
  const handlers = useRef({ onObjectKey, onObjectFocus, onSelect, onOpen });
  useEffect(() => {
    handlers.current = { onObjectKey, onObjectFocus, onSelect, onOpen };
  });

  // Handles for the selected, unlocked object while nothing else is going on (no drag, no drawing).
  const selectedObject = selectedId ? byId.get(selectedId) ?? null : null;
  const handleObject = selectedObject && !selectedObject.locked && !preview && !draw && !aligning ? selectedObject : null;
  // Both end with the handles (SiteHandles' onDismiss); until then they belong to the object with the handles.
  const menuObject = vertexMenu && handleObject?.id === vertexMenu.id ? handleObject : null;

  // Sensor badges: not over a drawing, an alignment or a calibration. The open callback stays stable for the memoised layer.
  const shownBadges = badges && !draw && !aligning && !calibrating ? badges : null;
  const [badgesHidden, setBadgesHidden] = useState(0);
  const badgeOpenRef = useRef(badges?.onOpen);
  useEffect(() => {
    badgeOpenRef.current = badges?.onOpen;
  });
  const onBadge = useCallback((b: SensorBadge) => badgeOpenRef.current?.(b), []);

  const overscan = `${-OVERSCAN * 100}%`;
  const svgSize = `${(1 + 2 * OVERSCAN) * 100}%`;

  return (
    <div ref={boxRef} data-site-canvas className="relative min-h-0 flex-1 overflow-hidden bg-gray-100 dark:bg-gray-950">
      <div ref={wrapRef} className="absolute origin-top-left" style={{ left: overscan, top: overscan, width: svgSize, height: svgSize }}>
        {/* The canvas is one focusable application region (§8): its keys pan and zoom. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <svg
          ref={svgRef}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          role="application"
          aria-roledescription={t("site.a11y.editorRole")}
          aria-label={canvasLabel}
          onKeyDown={onCanvasKey}
          onPointerDownCapture={() => { pointerFocus.current = true; }}
          onFocus={(e) => { if (e.target === e.currentTarget) resetScroll(); }}
          className="block size-full touch-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          style={{ touchAction: "none" }}
        >
          <SiteDefs site={site} ctx={ctx} plantMap={plantMap} idPrefix={idPrefix} />
          <g ref={gRef}>
            {shownImage && image && (
              <SiteImageLayer
                image={shownImage}
                src={image.src}
                status={image.status}
                idPrefix={idPrefix}
                mode={calibrating ? "calibrate" : aligning ? "align" : "show"}
                missingLabel={t("site.image.missingShort")}
              />
            )}
            <DndContext
              sensors={sensors}
              autoScroll={false}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragEnd={onDragEnd}
              onDragCancel={onDragCancel}
              accessibility={{ announcements, screenReaderInstructions: { draggable: t("site.a11y.instructions") } }}
            >
              <g className={draw || aligning ? "pointer-events-none" : undefined} opacity={aligning ? 0.5 : undefined}>
              {objects.map((o) => (
                <SiteObjectNode
                  key={o.id}
                  object={handlePreview?.id === o.id ? handlePreview : o}
                  bed={o.kind === "bed" ? ctx.beds.get(o.bedId) : undefined}
                  cellCm={ctx.gridCellSizeCm}
                  zoom={zoom}
                  plantMap={plantMap}
                  idPrefix={idPrefix}
                  labelOf={labelOf}
                  roleDescription={t("site.a11y.objectRole")}
                  isStop={!draw && !aligning && o.id === stopId}
                  selected={o.id === selectedId}
                  preview={preview?.id === o.id ? preview : null}
                  handlers={handlers}
                />
              ))}
              </g>
            </DndContext>
            {guides.length > 0 && (
              <g data-site-guides aria-hidden="true" className="pointer-events-none">
                {guides.map((g, i) => (
                  <line
                    key={i}
                    x1={g.axis === "x" ? g.at : g.from}
                    y1={g.axis === "x" ? g.from : g.at}
                    x2={g.axis === "x" ? g.at : g.to}
                    y2={g.axis === "x" ? g.to : g.at}
                    strokeWidth={1.5}
                    strokeDasharray="5 4"
                    vectorEffect="non-scaling-stroke"
                    className="stroke-info"
                  />
                ))}
              </g>
            )}
            {sun && <SiteShadows shadows={sun.shadows} />}
            {shownBadges && (
              <SensorBadgeLayer badges={shownBadges.places} objects={objects} ctx={ctx} zoom={zoom} nowMs={shownBadges.nowMs} onOpen={onBadge} onHidden={setBadgesHidden} />
            )}
            {handleObject && (
              <SiteHandles
                key={handleObject.id}
                object={handlePreview?.id === handleObject.id ? handlePreview : handleObject}
                ctx={ctx}
                s={vp.view.s}
                canInsert={pointCause === null && !lineFull(handleObject)}
                snap={handleSnap}
                toWorld={toWorld}
                hasOtherPointer={vp.hasOtherPointer}
                onPreview={onHandlePreview}
                onCommit={onHandleCommit}
                onVertexMenu={onVertexMenu}
                onTapThrough={onTapThrough}
                onGestureStart={onHandleGestureStart}
                onDismiss={onHandlesDismiss}
              />
            )}
            {draw && <SiteDrawLayer draw={draw} svgRef={svgRef} toWorld={toWorldSnapped} />}
            {aligning && shownImage && (
              <SiteAlignHandles
                image={shownImage}
                toWorld={toWorld}
                hasOtherPointer={vp.hasOtherPointer}
                snap={site.snap}
                onPreview={onAlignPreview}
                onCommit={onAlignEnd}
              />
            )}
            {calibrating && imageRecord && calibration && (
              <CalibrateLayer
                image={imageRecord}
                points={calibration.points}
                toWorld={toWorld}
                hasOtherPointer={vp.hasOtherPointer}
                onChange={onCalibrationChange}
                onLoupe={onLoupe}
              />
            )}
          </g>
        </svg>
      </div>

      {sun && (
        <SunDial size={vp.size} northDeg={sun.northDeg} path={sun.path} sun={sun.sample} northLabel={t("site.northShort")} onNorth={sun.onNorth} snap={sun.snap} />
      )}
      <div className="pointer-events-none absolute top-2 left-2"><CompassRose northDeg={sun?.northDeg ?? site.northDeg} /></div>
      <div className="absolute top-2 right-2 flex flex-col gap-1 rounded-lg border border-gray-200 bg-white/90 p-0.5 shadow-xs dark:border-white/10 dark:bg-gray-800/90">
        <IconButton icon={ZoomIn} label={t("site.zoomIn")} onClick={() => zoomBy(1.5)} disabled={vp.view.s >= 4} />
        <IconButton icon={ZoomOut} label={t("site.zoomOut")} onClick={() => zoomBy(1 / 1.5)} disabled={vp.view.s <= vp.minScale} />
        <IconButton icon={Maximize} label={t("site.fit")} onClick={fit} />
      </div>
      <div className="pointer-events-none absolute right-16 bottom-2 left-2 flex flex-col items-start gap-1.5">
        {shownBadges && (
          <div className="pointer-events-auto max-w-full">
            <SensorBadgeLegend badges={shownBadges.garden} hidden={badgesHidden} nowMs={shownBadges.nowMs} onOpen={onBadge} />
          </div>
        )}
        <ScaleBar s={vp.view.s} />
      </div>
      {(draw || calibrating) && (
        // Where *Add point* (or *A/B at the centre*) puts the next point: the centre of the view.
        <Crosshair size={28} strokeWidth={1.5} aria-hidden="true" data-site-crosshair className="pointer-events-none absolute top-1/2 left-1/2 -translate-1/2 text-garden-700 dark:text-garden-300" />
      )}
      {calibrating && loupe && imageRecord && image?.src && (
        <CalibrationLoupe loupe={loupe.state} image={imageRecord} src={image.src} screenPerImagePx={loupe.scale} box={loupe.box} />
      )}
      {vertexMenu && menuObject && (
        <VertexMenu
          at={vertexMenu.at}
          box={vp.size}
          title={t("site.handles.point", { n: fmt.formatNumber(vertexMenu.index + 1) })}
          insertLabel={t("site.handles.insertPoint")}
          deleteLabel={t("site.handles.deletePoint")}
          insertHint={pointCause ? t(`site.limit.${pointCause}`) : lineFull(menuObject) ? t("site.limit.linePoints") : null}
          canDelete={menuObject.kind !== "bed" && "points" in menuObject && menuObject.points.length > 2}
          onInsert={() => editVertex("insert")}
          onDelete={() => editVertex("delete")}
          onClose={closeVertexMenu}
        />
      )}
      <p aria-live="polite" className="sr-only">{live}</p>
    </div>
  );
}

interface NodeProps {
  object: SiteObject;
  bed?: Bed;
  cellCm: number;
  zoom: number;
  plantMap: Map<string, Plant>;
  idPrefix: string;
  labelOf: (o: SiteObject) => string;
  roleDescription: string;
  isStop: boolean;
  selected: boolean;
  preview: { x: number; y: number } | null;
  handlers: { current: { onObjectKey: (e: KeyboardEvent, o: SiteObject) => boolean; onObjectFocus: (id: string) => void; onSelect: (id: string, via: "tap" | "drag") => void; onOpen: (o: SiteObject) => void } };
}

/**
 * One object (§7.2): the memoised part — the shape, the selection outline and
 * the focus ring — and, inside it, the dnd-kit draggable <g>. useDraggable
 * reads dnd-kit's context, which changes on every pick-up and drop; only the
 * thin DraggableObject re-renders then, and its children are the same
 * elements, so React does not descend into them (§6.4).
 */
const SiteObjectNode = memo(function SiteObjectNode({
  object: o, bed, cellCm, zoom, plantMap, idPrefix, labelOf, roleDescription, isStop, selected, preview, handlers,
}: NodeProps) {
  useRenderProbe("node", o.id);
  const ctx: SiteCtx = useMemo(() => ({ beds: new Map(bed ? [[bed.id, bed]] : []), gridCellSizeCm: cellCm }), [bed, cellCm]);
  const outline = useMemo(() => objectPolygon(o, ctx).map((p) => p.join(",")).join(" "), [o, ctx]);
  const box = useMemo(() => objectBounds(o, ctx), [o, ctx]);
  const label = useMemo(() => labelOf(o), [labelOf, o]);
  const dx = preview ? preview.x - o.x : 0;
  const dy = preview ? preview.y - o.y : 0;
  return (
    <DraggableObject object={o} label={label} roleDescription={roleDescription} isStop={isStop} dx={dx} dy={dy} handlers={handlers}>
      <SiteObjectShape object={o} bed={bed} cellCm={cellCm} zoom={zoom} plantMap={plantMap} idPrefix={idPrefix} interactive />
      {selected && (
        <polygon points={outline} fill="none" strokeWidth={2.5} vectorEffect="non-scaling-stroke" className="pointer-events-none stroke-garden-600 dark:stroke-garden-300" />
      )}
      <rect
        x={box.x}
        y={box.y}
        width={box.width}
        height={box.height}
        fill="none"
        strokeWidth={2}
        vectorEffect="non-scaling-stroke"
        className="pointer-events-none stroke-garden-500 opacity-0 group-focus-visible:opacity-100"
      />
    </DraggableObject>
  );
});

/**
 * The draggable <g>: dnd-kit's attributes overridden (one roving tab stop,
 * "map object" instead of "draggable"), the drag preview as a translate.
 */
function DraggableObject({ object: o, label, roleDescription, isStop, dx, dy, handlers, children }: {
  object: SiteObject; label: string; roleDescription: string; isStop: boolean; dx: number; dy: number; handlers: NodeProps["handlers"]; children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef } = useDraggable({ id: o.id, disabled: o.locked === true });
  const { "aria-pressed": _pressed, "aria-disabled": _disabled, ...attrs } = attributes;
  void _pressed;
  void _disabled;
  return (
    <g
      ref={setNodeRef as unknown as Ref<SVGGElement>}
      data-site-object={o.id}
      data-site-locked={o.locked ? "" : undefined}
      {...attrs}
      {...listeners}
      tabIndex={isStop ? 0 : -1}
      role="button"
      aria-roledescription={roleDescription}
      aria-label={label}
      transform={dx || dy ? `translate(${dx} ${dy})` : undefined}
      onClick={() => handlers.current.onSelect(o.id, "tap")}
      onDoubleClick={() => handlers.current.onOpen(o)}
      onFocus={(e) => { if (e.target === e.currentTarget) handlers.current.onObjectFocus(o.id); }}
      onKeyDown={(e) => {
        if (handlers.current.onObjectKey(e, o)) return;
        listeners?.onKeyDown?.(e);
      }}
      className={`group cursor-pointer outline-none focus-visible:outline-none ${o.locked ? "cursor-default" : "active:cursor-grabbing"}`}
    >
      {children}
    </g>
  );
}

/**
 * A vertex's menu (§7.3): opened by a long press or a right-click on a line
 * vertex, at that point of the canvas box. *Insert point* is disabled with
 * the cap that applies; *Delete point* while the line has only two points.
 * Esc or a press outside closes it.
 */
function VertexMenu({ at, box, title, insertLabel, deleteLabel, insertHint, canDelete, onInsert, onDelete, onClose }: {
  at: SitePoint; box: { w: number; h: number }; title: string; insertLabel: string; deleteLabel: string; insertHint: string | null;
  canDelete: boolean; onInsert: () => void; onDelete: () => void; onClose: (how: "escape" | "outside") => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) closeRef.current("outside");
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current("escape");
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);
  // Next to the vertex, inside the box.
  const width = 208;
  const left = Math.max(8, Math.min(at[0] + 12, box.w - width - 8));
  const top = Math.max(8, Math.min(at[1] + 12, box.h - 150));
  const item = "flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm disabled:opacity-50";
  return (
    <div
      ref={ref}
      role="group"
      aria-label={title}
      data-site-vertex-menu
      className="absolute z-10 rounded-lg border border-gray-200 bg-white p-1 shadow-lg dark:border-white/10 dark:bg-gray-800"
      style={{ left, top, width }}
    >
      <p className="px-3 pt-1 pb-0.5 text-xs text-gray-500 dark:text-gray-400">{title}</p>
      <button type="button" disabled={insertHint !== null} onClick={onInsert} className={`${item} text-gray-800 hover:bg-gray-100 dark:text-gray-100 dark:hover:bg-white/10`}>
        <Plus size={16} aria-hidden="true" />{insertLabel}
      </button>
      {insertHint && <p className="px-3 pb-1 text-xs text-gray-600 dark:text-gray-300">{insertHint}</p>}
      <button type="button" disabled={!canDelete} onClick={onDelete} className={`${item} text-danger hover:bg-danger/10`}>
        <Trash2 size={16} aria-hidden="true" />{deleteLabel}
      </button>
    </div>
  );
}
