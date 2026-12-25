import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Maximize, ZoomIn, ZoomOut } from "lucide-react";
import {
  DndContext, KeyboardSensor, MouseSensor, useDraggable, useSensor, useSensors,
  type Announcements, type DragEndEvent, type DragMoveEvent, type DragStartEvent, type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { Plant } from "@/types/plant";
import type { Bed } from "@/types/garden";
import type { SiteLayer, SiteObject, SitePoint } from "@/types/site";
import {
  centreOf, clampCoord, nearestInDirection, objectBounds, objectPolygon, readingOrder, rotateAboutCentre, siteBounds,
  siteObjectLabel, siteObjectName, snapValue, type SiteBedStatus, type SiteCtx,
} from "@/lib/site";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";
import { IconButton } from "@/components/ui/IconButton";
import { PinchAwareTouchSensor } from "./pinchAwareTouchSensor";
import { useSiteViewport, OVERSCAN, type SiteViewport } from "./useSiteViewport";
import { SiteDefs, sortedObjects } from "./SiteRenderer";
import { SiteObjectShape } from "./SiteObjectShape";
import { zoomBucket } from "./renderProbe";
import { ScaleBar } from "./ScaleBar";
import { CompassRose } from "./CompassRose";

/** What the page can ask of the canvas: where the centre is, focus or reveal an object. */
export interface SiteCanvasApi {
  /** The world point at the centre of the visible map. */
  centre: () => SitePoint;
  /** Focuses the object (without scrolling) once it is rendered, panning it into view. */
  focusObject: (id: string, opts?: { instant?: boolean }) => void;
  /** Centres the view on the object. */
  showObject: (id: string, opts?: { instant?: boolean }) => void;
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
  apiRef?: Ref<SiteCanvasApi>;
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/**
 * The editor surface (§6.2): the overscanned <svg> with pan and zoom
 * (useSiteViewport), one dnd-kit draggable per object, the roving tab stop,
 * keyboard moves and rotation, zoom buttons, scale bar and compass.
 */
export function SiteCanvas({
  gardenId, site, ctx, plantMap, selectedId, canvasLabel, status, onSelect, onDeselect, onOpen, onRemove, pushUndo, apiRef,
}: Props) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const plantName = usePlantName();
  const { moveSiteObjects, restoreSiteObjects } = useStore(useShallow((s) => ({ moveSiteObjects: s.moveSiteObjects, restoreSiteObjects: s.restoreSiteObjects })));
  const idPrefix = `site-${gardenId.replace(/[^a-zA-Z0-9_-]/g, "")}-`;

  const boxRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const gRef = useRef<SVGGElement>(null);
  const dragActiveRef = useRef(false);
  const content = useMemo(() => siteBounds(site, ctx), [site, ctx]);
  const vp = useSiteViewport({ boxRef, wrapRef, svgRef, gRef, content, dragActiveRef, onBackgroundTap: onDeselect });
  const zoom = zoomBucket(vp.view.s);

  const objects = useMemo(() => sortedObjects(site.objects).filter((o) => o.kind !== "bed" || ctx.beds.has(o.bedId)), [site.objects, ctx.beds]);
  const byId = useMemo(() => new Map(objects.map((o) => [o.id, o])), [objects]);
  const order = useMemo(() => readingOrder(objects, ctx), [objects, ctx]);
  const labels = useMemo(() => {
    const m = new Map<string, string>();
    for (const o of objects) m.set(o.id, siteObjectLabel(o, ctx, fmt, t, { status: o.kind === "bed" ? status.get(o.bedId) : undefined, plantName }));
    return m;
  }, [objects, ctx, fmt, t, status, plantName]);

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
    viewport: () => vp,
  }), [vp, focusObject, byId, ctx]);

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
  useEffect(() => {
    if (selectedId && boxW > 0 && boxH > 0 && !dragActiveRef.current) revealRef.current(selectedId);
  }, [selectedId, boxW, boxH]);

  const onObjectFocus = useCallback((id: string) => {
    resetScroll();
    setFocusedId(id);
    reveal(id);
  }, [reveal, resetScroll]);

  // --- moves ------------------------------------------------------------------------------
  const [preview, setPreview] = useState<{ id: string; x: number; y: number } | null>(null);
  const dragStart = useRef<SiteObject | null>(null);
  const keyboardDrag = useRef(false);
  const altRef = useRef(false);
  const posText = (x: number, y: number) => t("site.a11y.position", { x: fmt.formatLength(x), y: fmt.formatLength(y) });

  const snapPose = useCallback((x: number, y: number) => {
    const free = altRef.current || !site.snap;
    return free ? { x: clampCoord(x), y: clampCoord(y) } : { x: clampCoord(snapValue(x, site.snapStepCm)), y: clampCoord(snapValue(y, site.snapStepCm)) };
  }, [site.snap, site.snapStepCm]);

  const commitMove = useCallback((before: SiteObject, x: number, y: number, rotationDeg?: number) => {
    if (x === before.x && y === before.y && (rotationDeg === undefined || rotationDeg === before.rotationDeg)) return;
    moveSiteObjects(gardenId, [{ id: before.id, x, y, rotationDeg }]);
    const snapshot = structuredClone(before);
    pushUndo({ label: "move", undo: () => restoreSiteObjects(gardenId, [snapshot]) });
  }, [gardenId, moveSiteObjects, restoreSiteObjects, pushUndo]);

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

  const poseOf = (e: DragMoveEvent | DragEndEvent) => {
    const o = dragStart.current;
    if (!o) return null;
    const s = sRef.current;
    return snapPose(o.x + e.delta.x / s, o.y + e.delta.y / s);
  };

  const onDragStart = (e: DragStartEvent) => {
    const o = byId.get(String(e.active.id));
    if (!o) return;
    dragActiveRef.current = true;
    keyboardDrag.current = e.activatorEvent instanceof KeyboardEvent;
    altRef.current = false;
    vp.cancelGesture();
    dragStart.current = o;
    setPreview({ id: o.id, x: o.x, y: o.y });
  };
  const onDragMove = (e: DragMoveEvent) => {
    if (!keyboardDrag.current) altRef.current = (e.activatorEvent as MouseEvent | null)?.altKey ?? false;
    const pose = poseOf(e);
    const o = dragStart.current;
    if (pose && o) setPreview((p) => (p && p.x === pose.x && p.y === pose.y ? p : { id: o.id, ...pose }));
  };
  const endDrag = () => {
    dragActiveRef.current = false;
    dragStart.current = null;
    setPreview(null);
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
    onDragStart: ({ active }) => {
      const o = byId.get(String(active.id));
      return o ? t("site.a11y.pickedUp", { name: nameOf(active.id), position: posText(o.x, o.y) }) : undefined;
    },
    onDragMove: () => {
      const p = previewRef.current;
      return keyboardDrag.current && p ? t("site.a11y.movedTo", { x: fmt.formatLength(p.x), y: fmt.formatLength(p.y) }) : undefined;
    },
    onDragOver: () => undefined,
    onDragEnd: ({ active }) => (byId.has(String(active.id)) ? t("site.a11y.dropped", { name: nameOf(active.id) }) : undefined),
    onDragCancel: ({ active }) => {
      const o = byId.get(String(active.id));
      return o ? t("site.a11y.cancelled", { x: fmt.formatLength(o.x), y: fmt.formatLength(o.y) }) : undefined;
    },
  };

  // --- keys ---------------------------------------------------------------------------------
  const rotate = useCallback((o: SiteObject, by: number) => {
    const pose = rotateAboutCentre(o, o.rotationDeg + by, ctx);
    commitMove(o, pose.x, pose.y, pose.rotationDeg);
  }, [ctx, commitMove]);

  const onObjectKey = (e: KeyboardEvent, o: SiteObject): boolean => {
    if (dragActiveRef.current || e.target !== e.currentTarget) return false;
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
      const i = order.findIndex((x) => x.id === o.id);
      const next = order[i + 1] ?? order[i - 1];
      onRemove(o);
      if (next) focusObject(next.id);
      else svgRef.current?.focus({ preventScroll: true });
      return true;
    }
    if (e.key === "r" || e.key === "R") {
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
    if (e.target !== e.currentTarget || isTyping(e.target)) return;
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
          onFocus={(e) => { if (e.target === e.currentTarget) resetScroll(); }}
          className="block size-full touch-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          style={{ touchAction: "none" }}
        >
          <SiteDefs site={site} ctx={ctx} plantMap={plantMap} idPrefix={idPrefix} />
          <g ref={gRef}>
            <DndContext
              sensors={sensors}
              autoScroll={false}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragEnd={onDragEnd}
              onDragCancel={onDragCancel}
              accessibility={{ announcements, screenReaderInstructions: { draggable: t("site.a11y.instructions") } }}
            >
              {objects.map((o) => (
                <SiteObjectNode
                  key={o.id}
                  object={o}
                  bed={o.kind === "bed" ? ctx.beds.get(o.bedId) : undefined}
                  cellCm={ctx.gridCellSizeCm}
                  zoom={zoom}
                  plantMap={plantMap}
                  idPrefix={idPrefix}
                  label={labels.get(o.id) ?? ""}
                  roleDescription={t("site.a11y.objectRole")}
                  isStop={o.id === stopId}
                  selected={o.id === selectedId}
                  preview={preview?.id === o.id ? preview : null}
                  handlers={handlers}
                />
              ))}
            </DndContext>
          </g>
        </svg>
      </div>

      <div className="pointer-events-none absolute top-2 left-2"><CompassRose northDeg={site.northDeg} /></div>
      <div className="absolute top-2 right-2 flex flex-col gap-1 rounded-lg border border-gray-200 bg-white/90 p-0.5 shadow-xs dark:border-white/10 dark:bg-gray-800/90">
        <IconButton icon={ZoomIn} label={t("site.zoomIn")} onClick={() => zoomBy(1.5)} disabled={vp.view.s >= 4} />
        <IconButton icon={ZoomOut} label={t("site.zoomOut")} onClick={() => zoomBy(1 / 1.5)} disabled={vp.view.s <= vp.minScale} />
        <IconButton icon={Maximize} label={t("site.fit")} onClick={fit} />
      </div>
      <div className="pointer-events-none absolute bottom-2 left-2"><ScaleBar s={vp.view.s} /></div>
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
  label: string;
  roleDescription: string;
  isStop: boolean;
  selected: boolean;
  preview: { x: number; y: number } | null;
  handlers: { current: { onObjectKey: (e: KeyboardEvent, o: SiteObject) => boolean; onObjectFocus: (id: string) => void; onSelect: (id: string, via: "tap" | "drag") => void; onOpen: (o: SiteObject) => void } };
}

/**
 * One object's interactive wrapper: dnd-kit draggable with its attributes
 * overridden (§7.2: one roving tab stop, "map object" instead of
 * "draggable"), the selection outline and focus ring, and the drag preview
 * as a translate on a thin <g> — the memoised shape inside never sees it.
 */
const SiteObjectNode = memo(function SiteObjectNode({
  object: o, bed, cellCm, zoom, plantMap, idPrefix, label, roleDescription, isStop, selected, preview, handlers,
}: NodeProps) {
  const { attributes, listeners, setNodeRef } = useDraggable({ id: o.id, disabled: o.locked === true });
  const ctx: SiteCtx = useMemo(() => ({ beds: new Map(bed ? [[bed.id, bed]] : []), gridCellSizeCm: cellCm }), [bed, cellCm]);
  const outline = useMemo(() => objectPolygon(o, ctx).map((p) => p.join(",")).join(" "), [o, ctx]);
  const box = useMemo(() => objectBounds(o, ctx), [o, ctx]);
  const { "aria-pressed": _pressed, "aria-disabled": _disabled, ...attrs } = attributes;
  void _pressed;
  void _disabled;
  const dx = preview ? preview.x - o.x : 0;
  const dy = preview ? preview.y - o.y : 0;
  return (
    <g
      ref={(el) => setNodeRef(el as unknown as HTMLElement)}
      data-site-object={o.id}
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
    </g>
  );
});
