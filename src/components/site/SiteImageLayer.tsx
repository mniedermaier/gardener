import { memo, useEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { RotateCw } from "lucide-react";
import type { SiteImage, SitePoint } from "@/types/site";
import { angleFromCentre, imageCentre, imageScale, rotateImageAboutCentre } from "@/lib/site";
import type { SiteImageStatus } from "./useSiteImage";

/** The image's pose: what Align mode changes (one write per gesture). */
export type ImagePose = Pick<SiteImage, "x" | "y" | "rotationDeg">;

interface LayerProps {
  image: SiteImage;
  src: string | null;
  status: SiteImageStatus;
  idPrefix: string;
  /** calibrate / align: drawn whatever `hidden` says; calibrate at full opacity. */
  mode: "show" | "calibrate" | "align";
  /** Accessible text of the missing-image placeholder (drawn as text on it). */
  missingLabel: string;
}

/**
 * The aerial image under the plan (§5.3, §5.6): an SVG <image> in the
 * image's own frame (top-left at x, y, turned by rotationDeg, scaled by
 * cmPerPx or 1 cm/px). When the blob is not on this device, a hatched
 * placeholder of the same size keeps the objects in their frame. Never a
 * pointer target: taps and pans go through to the map.
 */
export const SiteImageLayer = memo(function SiteImageLayer({ image, src, status, idPrefix, mode, missingLabel }: LayerProps) {
  if (image.hidden && mode === "show") return null;
  const k = imageScale(image);
  const w = image.widthPx * k;
  const h = image.heightPx * k;
  const frame = `translate(${image.x} ${image.y}) rotate(${image.rotationDeg})`;
  const opacity = mode === "calibrate" ? 1 : image.opacity;
  return (
    <g data-site-image transform={frame} aria-hidden="true" className="pointer-events-none">
      {status === "ready" && src ? (
        <image href={src} x={0} y={0} width={w} height={h} preserveAspectRatio="none" opacity={opacity} />
      ) : (
        <>
          {/* A light tint under the hatch: a fill class here would override the pattern's fill attribute. */}
          <rect x={0} y={0} width={w} height={h} className="fill-gray-200/40 dark:fill-white/5" />
          <rect
            data-site-image-placeholder={status}
            x={0}
            y={0}
            width={w}
            height={h}
            fill={status === "missing" ? `url(#${idPrefix}hatch)` : "none"}
            strokeWidth={1.5}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
            className="stroke-gray-500 dark:stroke-gray-400"
          />
          {status === "missing" && (
            <text x={w / 2} y={Math.max(w, h) / 20} textAnchor="middle" dominantBaseline="hanging" className="fill-gray-600 dark:fill-gray-300" style={{ fontSize: Math.max(w, h) / 30 }}>
              {missingLabel}
            </text>
          )}
        </>
      )}
    </g>
  );
});

/** Screen px inside a world-space group (--k = 1 / s, written with the view matrix). */
const SCREEN: CSSProperties = { transform: "scale(var(--k, 1))" };
const HIT_R = 22;
const KNOB_OFFSET = 36;
const TOUCH_SLOP = 8;

interface PointerGestureOptions {
  hasOtherPointer: (id: number) => boolean;
  onMove: (ev: PointerEvent) => void;
  /** `commit`: released normally (not cancelled by Esc, a second pointer or a lost capture). */
  onEnd: (commit: boolean, moved: boolean) => void;
}

/**
 * A pointer-capture gesture on a `[data-site-handle]` element (the viewport
 * ignores those): window listeners for moves and the release; a second
 * pointer or Esc cancel. Returns the function that stops it early, or null
 * when the press was not taken (another finger is down: it joins a pinch).
 */
export function startHandleGesture(e: ReactPointerEvent, opts: PointerGestureOptions): (() => void) | null {
  if (e.button !== 0 || opts.hasOtherPointer(e.pointerId)) return null;
  e.stopPropagation();
  try {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
  } catch {
    /* the pointer is gone */
  }
  const id = e.pointerId;
  const start: SitePoint = [e.clientX, e.clientY];
  let moved = false;
  let done = false;
  const stop = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    window.removeEventListener("pointerdown", onOtherDown, true);
    window.removeEventListener("keydown", onKey, true);
  };
  const end = (commit: boolean) => {
    if (done) return;
    done = true;
    stop();
    opts.onEnd(commit, moved);
  };
  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return;
    if (!moved && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) < (ev.pointerType === "mouse" ? 2 : TOUCH_SLOP)) return;
    moved = true;
    opts.onMove(ev);
  };
  const onUp = (ev: PointerEvent) => {
    if (ev.pointerId === id) end(ev.type === "pointerup");
  };
  const onOtherDown = (ev: PointerEvent) => {
    if (ev.pointerId !== id) end(false);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    end(false);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
  window.addEventListener("pointerdown", onOtherDown, true);
  window.addEventListener("keydown", onKey, true);
  return () => end(false);
}

interface AlignProps {
  image: SiteImage;
  /** Client px → world cm with the live view. */
  toWorld: (clientX: number, clientY: number) => SitePoint;
  hasOtherPointer: (id: number) => boolean;
  /** Snap the knob to 15° (the map's snap switch; Alt frees it). */
  snap: boolean;
  onPreview: (pose: ImagePose | null) => void;
  onCommit: (pose: ImagePose) => void;
}

/**
 * Align mode (§5.3): the image is the only thing that moves. A drag anywhere
 * on it offsets it (not snapped: it has to match the ground, not the grid);
 * the knob above its top edge turns it about its centre, by 15° unless snap
 * is off or Alt is held. Preview while dragging, one commit at the release.
 */
export const SiteAlignHandles = memo(function SiteAlignHandles({ image, toWorld, hasOtherPointer, snap, onPreview, onCommit }: AlignProps) {
  const latest = useRef({ image, toWorld, hasOtherPointer, snap, onPreview, onCommit });
  useEffect(() => {
    latest.current = { image, toWorld, hasOtherPointer, snap, onPreview, onCommit };
  });
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    stopRef.current?.();
    latest.current.onPreview(null);
  }, []);

  const begin = (e: ReactPointerEvent, kind: "move" | "rotate") => {
    if (stopRef.current) return;
    const before = latest.current.image;
    const startWorld = latest.current.toWorld(e.clientX, e.clientY);
    let last: ImagePose = { x: before.x, y: before.y, rotationDeg: before.rotationDeg };
    stopRef.current = startHandleGesture(e, {
      hasOtherPointer: latest.current.hasOtherPointer,
      onMove: (ev) => {
        const pt = latest.current.toWorld(ev.clientX, ev.clientY);
        if (kind === "move") {
          last = { x: Math.round((before.x + pt[0] - startWorld[0]) * 10) / 10, y: Math.round((before.y + pt[1] - startWorld[1]) * 10) / 10, rotationDeg: before.rotationDeg };
        } else {
          const deg = angleFromCentre(imageCentre(before), pt, latest.current.snap && !ev.altKey ? 15 : 0);
          last = rotateImageAboutCentre(before, deg);
        }
        latest.current.onPreview(last);
      },
      onEnd: (commit, moved) => {
        stopRef.current = null;
        latest.current.onPreview(null);
        if (commit && moved) latest.current.onCommit(last);
      },
    });
  };

  const k = imageScale(image);
  const w = image.widthPx * k;
  const h = image.heightPx * k;
  return (
    <g data-site-align aria-hidden="true" className="touch-none" transform={`translate(${image.x} ${image.y}) rotate(${image.rotationDeg})`}>
      <rect
        data-site-handle="image"
        x={0}
        y={0}
        width={w}
        height={h}
        fill="transparent"
        strokeWidth={2}
        vectorEffect="non-scaling-stroke"
        className="cursor-move stroke-garden-600 dark:stroke-garden-300"
        onPointerDown={(e) => begin(e, "move")}
      />
      <g transform={`translate(${w / 2} 0)`}>
        <g style={SCREEN} data-site-handle="image-rotate" onPointerDown={(e) => begin(e, "rotate")}>
          <line y2={-KNOB_OFFSET + 13} strokeWidth={1.5} className="stroke-garden-600 dark:stroke-garden-300" />
          <g transform={`translate(0 ${-KNOB_OFFSET})`}>
            <circle r={13} strokeWidth={2} className="fill-white stroke-garden-600 dark:fill-gray-900 dark:stroke-garden-300" />
            <RotateCw x={-7} y={-7} size={14} strokeWidth={2.25} className="text-garden-700 dark:text-garden-200" />
            <circle r={HIT_R} fill="transparent" style={{ cursor: "grab" }} />
          </g>
        </g>
      </g>
    </g>
  );
});
