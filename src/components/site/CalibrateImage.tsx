import { memo, useEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, RotateCcw } from "lucide-react";
import type { SiteImage, SitePoint } from "@/types/site";
import { calibrate, imageToWorld, worldToImage } from "@/lib/site";
import { useFormat } from "@/hooks/useFormat";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { UnitInput } from "@/components/ui/UnitInput";
import { startHandleGesture } from "./SiteImageLayer";

/**
 * Calibration (docs/design/property-map.md §5.2): two points on the image
 * and the real distance between them give its scale. Calibrate mode shows
 * the image only; the points are tapped on it (or put at the view centre,
 * the keyboard path), dragged to adjust, with a 4× loupe under a finger.
 */

export type CalibrationPoints = [SitePoint | null, SitePoint | null];

/** Points nearer than this (image px) give no usable scale (§5.2). */
export const MIN_CALIBRATION_PX = 20;

export type CalibrationCheck =
  | { ok: true; cmPerPx: number }
  | { ok: false; reason: "incomplete" | "tooClose" | "distance" | "scale"; cmPerPx?: number };

/** Why the points and the distance do (not) give a scale; the scale when they do. */
export function checkCalibration(points: CalibrationPoints, distanceCm: number | null): CalibrationCheck {
  const [a, b] = points;
  if (!a || !b) return { ok: false, reason: "incomplete" };
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < MIN_CALIBRATION_PX) return { ok: false, reason: "tooClose" };
  if (distanceCm === null || !Number.isFinite(distanceCm) || distanceCm <= 0) return { ok: false, reason: "distance" };
  const cmPerPx = calibrate(a, b, distanceCm);
  if (cmPerPx === null) return { ok: false, reason: "scale", cmPerPx: distanceCm / Math.hypot(b[0] - a[0], b[1] - a[1]) };
  return { ok: true, cmPerPx };
}

/** Clamps an image px point into the picture. */
export function clampToImage(image: Pick<SiteImage, "widthPx" | "heightPx">, p: SitePoint): SitePoint {
  return [Math.round(Math.min(image.widthPx, Math.max(0, p[0])) * 10) / 10, Math.round(Math.min(image.heightPx, Math.max(0, p[1])) * 10) / 10];
}

export function insideImage(image: Pick<SiteImage, "widthPx" | "heightPx">, p: SitePoint): boolean {
  return p[0] >= 0 && p[1] >= 0 && p[0] <= image.widthPx && p[1] <= image.heightPx;
}

const SCREEN: CSSProperties = { transform: "scale(var(--k, 1))" };

export interface LoupeState {
  index: 0 | 1;
  /** Client px of the finger. */
  client: SitePoint;
  /** The point in image px. */
  at: SitePoint;
}

interface LayerProps {
  image: SiteImage;
  points: CalibrationPoints;
  toWorld: (clientX: number, clientY: number) => SitePoint;
  hasOtherPointer: (id: number) => boolean;
  onChange: (index: 0 | 1, p: SitePoint) => void;
  /** A touch drag of a point: where the loupe looks (null when it ends). */
  onLoupe: (loupe: LoupeState | null) => void;
}

/** Points A and B with their line, in world space; each a 44 px drag target sized in screen px. */
export const CalibrateLayer = memo(function CalibrateLayer({ image, points, toWorld, hasOtherPointer, onChange, onLoupe }: LayerProps) {
  const latest = useRef({ image, toWorld, hasOtherPointer, onChange, onLoupe });
  useEffect(() => {
    latest.current = { image, toWorld, hasOtherPointer, onChange, onLoupe };
  });
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    stopRef.current?.();
    latest.current.onLoupe(null);
  }, []);

  const begin = (e: ReactPointerEvent, index: 0 | 1) => {
    if (stopRef.current) return;
    const touch = e.pointerType !== "mouse";
    const at = (cx: number, cy: number) => clampToImage(latest.current.image, worldToImage(latest.current.image, latest.current.toWorld(cx, cy)));
    stopRef.current = startHandleGesture(e, {
      hasOtherPointer: latest.current.hasOtherPointer,
      onMove: (ev) => {
        const p = at(ev.clientX, ev.clientY);
        latest.current.onChange(index, p);
        if (touch) latest.current.onLoupe({ index, client: [ev.clientX, ev.clientY], at: p });
      },
      onEnd: () => {
        stopRef.current = null;
        latest.current.onLoupe(null);
      },
    });
    if (stopRef.current && touch) latest.current.onLoupe({ index, client: [e.clientX, e.clientY], at: points[index] ?? at(e.clientX, e.clientY) });
  };

  const world = points.map((p) => (p ? imageToWorld(image, p) : null));
  return (
    <g data-site-calibration aria-hidden="true" className="touch-none">
      {world[0] && world[1] && (
        <line
          x1={world[0][0]}
          y1={world[0][1]}
          x2={world[1][0]}
          y2={world[1][1]}
          strokeWidth={2}
          strokeDasharray="6 4"
          vectorEffect="non-scaling-stroke"
          className="pointer-events-none stroke-white"
        />
      )}
      {world[0] && world[1] && (
        <line
          x1={world[0][0]}
          y1={world[0][1]}
          x2={world[1][0]}
          y2={world[1][1]}
          strokeWidth={2}
          strokeDasharray="6 4"
          strokeDashoffset={5}
          vectorEffect="non-scaling-stroke"
          className="pointer-events-none stroke-garden-700"
        />
      )}
      {world.map((w, i) =>
        w ? (
          <g key={i} transform={`translate(${w[0]} ${w[1]})`}>
            <g style={SCREEN} data-site-handle={`calibrate-${i === 0 ? "a" : "b"}`} onPointerDown={(e) => begin(e, i as 0 | 1)} className="cursor-move">
              <circle r={11} fill="none" strokeWidth={4} className="stroke-white" />
              <circle r={11} fill="none" strokeWidth={2} className="stroke-garden-700" />
              <line x1={-16} x2={16} strokeWidth={1.5} className="stroke-garden-700" />
              <line y1={-16} y2={16} strokeWidth={1.5} className="stroke-garden-700" />
              <g transform="translate(16 -16)">
                <circle r={10} className="fill-garden-700" />
                <text textAnchor="middle" dominantBaseline="central" className="fill-white text-xs font-semibold">{i === 0 ? "A" : "B"}</text>
              </g>
              <circle r={22} fill="transparent" />
            </g>
          </g>
        ) : null,
      )}
    </g>
  );
});

/** Loupe diameter (screen px) and magnification (§5.2: a fingertip covers the target). */
const LOUPE_PX = 112;
const LOUPE_ZOOM = 4;

/**
 * The 4× loupe above a finger that drags a calibration point: the picture
 * around the point at four times the current zoom, with a crosshair.
 */
export function CalibrationLoupe({ loupe, image, src, screenPerImagePx, box }: {
  loupe: LoupeState; image: SiteImage; src: string; screenPerImagePx: number; box: DOMRect | null;
}) {
  const span = LOUPE_PX / (LOUPE_ZOOM * screenPerImagePx);
  const [px, py] = loupe.at;
  const left = loupe.client[0] - (box?.left ?? 0) - LOUPE_PX / 2;
  // Above the finger; below it when there is no room at the top.
  const above = loupe.client[1] - (box?.top ?? 0) - LOUPE_PX - 48;
  const top = above >= 4 ? above : loupe.client[1] - (box?.top ?? 0) + 48;
  return (
    <div
      data-site-loupe
      aria-hidden="true"
      className="pointer-events-none absolute z-10 overflow-hidden rounded-full border-2 border-white bg-gray-900 shadow-lg ring-2 ring-garden-700"
      style={{ left, top, width: LOUPE_PX, height: LOUPE_PX }}
    >
      <svg width={LOUPE_PX} height={LOUPE_PX} viewBox={`${px - span / 2} ${py - span / 2} ${span} ${span}`}>
        <g transform={`rotate(${image.rotationDeg} ${px} ${py})`}>
          <image href={src} x={0} y={0} width={image.widthPx} height={image.heightPx} preserveAspectRatio="none" />
        </g>
        <line x1={px - span / 2} x2={px + span / 2} y1={py} y2={py} strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="stroke-garden-300" />
        <line x1={px} x2={px} y1={py - span / 2} y2={py + span / 2} strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="stroke-garden-300" />
      </svg>
    </div>
  );
}

interface BarProps {
  wide: boolean;
  points: CalibrationPoints;
  distanceCm: number | null;
  onDistance: (cm: number | null) => void;
  /** Puts point A or B at the image px under the view centre (null when the centre is off the image). */
  onPointAtCentre: (index: 0 | 1) => void;
  onReset: () => void;
  onCancel: () => void;
  onSave: (cmPerPx: number) => void;
  toolbarRef: (el: HTMLDivElement | null) => void;
}

/** Calibrate mode's bar: what to do next, A/B at the centre, the distance, the resulting scale, Cancel and Save. */
export function CalibrateBar({ wide, points, distanceCm, onDistance, onPointAtCentre, onReset, onCancel, onSave, toolbarRef }: BarProps) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const check = checkCalibration(points, distanceCm);
  const step = !points[0] ? "a" : !points[1] ? "b" : "adjust";
  const message = check.ok
    ? t("site.calibrate.result", { length: fmt.formatLength(check.cmPerPx) })
    : check.reason === "tooClose" ? t("site.calibrate.tooClose")
      : check.reason === "scale" ? t("site.calibrate.implausible", { length: fmt.formatLength(check.cmPerPx ?? 0) })
        : check.reason === "distance" ? t("site.calibrate.needDistance")
          : null;
  const error = !check.ok && (check.reason === "tooClose" || check.reason === "scale");
  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t("site.calibrate.toolbar")}
      data-site-toolbar
      data-site-calibrate-bar
      className={wide
        ? "flex min-w-0 flex-1 flex-wrap items-end gap-x-3 gap-y-2"
        : "flex shrink-0 flex-col gap-2 border-t border-gray-200 bg-white px-3 pt-2 pb-2 dark:border-white/10 dark:bg-gray-900"}
    >
      <div className="min-w-0 flex-1 text-sm text-gray-800 dark:text-gray-100">
        <p className="font-medium">{t("site.calibrate.title")}</p>
        <p className="text-xs text-gray-600 dark:text-gray-300">{t(`site.calibrate.step.${step}`)}</p>
      </div>
      <div className="flex items-end gap-2">
        <PointTool wide={wide} point="A" label={t("site.calibrate.pointAtCentre", { point: "A" })} onClick={() => onPointAtCentre(0)} />
        <PointTool wide={wide} point="B" label={t("site.calibrate.pointAtCentre", { point: "B" })} onClick={() => onPointAtCentre(1)} disabled={!points[0]} />
        <IconButton icon={RotateCcw} label={t("site.calibrate.reset")} onClick={onReset} disabled={!points[0] && !points[1]} />
      </div>
      <UnitInput
        unit="m"
        label={t("site.calibrate.distance")}
        value={distanceCm === null ? null : distanceCm / 100}
        onValueChange={(m) => onDistance(m === null ? null : m * 100)}
        example={{ metric: 10, imperial: 30 }}
        wrapperClassName={wide ? "w-44" : ""}
      />
      <p
        role="status"
        data-site-calibrate-result
        className={`min-h-5 text-sm ${wide ? "basis-full" : ""} ${error ? "text-danger" : "text-gray-700 dark:text-gray-200"}`}
      >
        {message}
      </p>
      <div className={`flex items-center gap-2 ${wide ? "ml-auto" : "justify-end"}`}>
        <Button variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
        <Button onClick={() => check.ok && onSave(check.cmPerPx)} disabled={!check.ok}>{t("common.save")}</Button>
      </div>
    </div>
  );
}

/** "A/B at the centre": the full text on wider screens; on a phone the crosshair and the letter (named by aria-label). */
function PointTool({ wide, point, label, onClick, disabled }: { wide: boolean; point: string; label: string; onClick: () => void; disabled?: boolean }) {
  if (!wide) {
    return (
      <Button variant="ghost" onClick={onClick} disabled={disabled} aria-label={label} className="min-w-11 px-2">
        <Crosshair size={16} aria-hidden="true" />
        <span aria-hidden="true">{point}</span>
      </Button>
    );
  }
  return <Button variant="ghost" onClick={onClick} disabled={disabled}><Crosshair size={16} aria-hidden="true" />{label}</Button>;
}
