import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Image as ImageIcon, ImagePlus, Ruler, Trash2, TriangleAlert } from "lucide-react";
import { useStore } from "@/store";
import type { SiteImage, SiteLayer, SitePoint } from "@/types/site";
import { imageOriginFor, normalizeDeg, rotateImageAboutCentre, siteBounds, siteCtx, worldToImage, type SiteCtx } from "@/lib/site";
import { processSiteImage, type ProcessedSiteImage } from "@/lib/image";
import { storeSiteImage } from "@/lib/siteMedia";
import { useFormat } from "@/hooks/useFormat";
import type { useUndo } from "@/hooks/useUndo";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { UnitInput } from "@/components/ui/UnitInput";
import { useToast } from "@/components/ui/Toast";
import type { CanvasCalibration, CanvasImage } from "./SiteCanvas";
import { CalibrateBar, insideImage, type CalibrationPoints } from "./CalibrateImage";
import { SiteImagePanel } from "./SiteImagePanel";
import { useSiteImage, type ResolvedSiteImage } from "./useSiteImage";
import { hasObjects, imageErrorKey, looksLikeSameImage, newSiteImage, replacementImage } from "./siteImageImport";
import type { ImagePose } from "./SiteImageLayer";
import { useSiteUrlState } from "./useSiteUrlState";

/**
 * The aerial image's flows on the map page (docs/design/property-map.md §5):
 * choosing, re-picking and replacing a file, removing it, Calibrate and Align
 * mode, and the UI they bring (the bars that replace the toolbar, the banner,
 * the panel, the replacement dialog). SiteMapPage places what this returns.
 */

type Undo = ReturnType<typeof useUndo>;

interface Options {
  gardenId: string;
  site: SiteLayer;
  ctx: SiteCtx;
  /** The world point at the middle of the view. */
  centre: () => SitePoint;
  wide: boolean;
  /** Draw or North mode is active (it hides the image's banner too, and keeps the image buttons out of the way). */
  drawActive: boolean;
  pushUndo: Undo["pushUndo"];
  guardUndo: Undo["guardUndo"];
  toolbarRef: (el: HTMLDivElement | null) => void;
}

export interface SiteImageFlows {
  image: SiteImage | null;
  resolved: ResolvedSiteImage;
  imageMode: "calibrate" | "align" | null;
  /** Draw, Calibrate or Align mode: the page shows only that mode's bar. */
  modeActive: boolean;
  canvasImage: CanvasImage | null;
  calibration: CanvasCalibration | null;
  onAlignCommit: (pose: ImagePose) => void;
  calibrateBar: ReactNode;
  alignBar: ReactNode;
  imageButton: ReactNode;
  banner: ReactNode;
  /** The file input, the panel, the replacement dialog and the live region. */
  dialogs: ReactNode;
}

export function useSiteImageFlows({ gardenId, site, ctx, centre, wide, drawActive, pushUndo, guardUndo, toolbarRef }: Options): SiteImageFlows {
  const { t } = useTranslation();
  const fmt = useFormat();
  const { toast, confirm } = useToast();
  const url = useSiteUrlState();
  const { setSiteImage, updateSiteImage } = useStore(useShallow((s) => ({ setSiteImage: s.setSiteImage, updateSiteImage: s.updateSiteImage })));

  const image = site.image ?? null;
  const resolved = useSiteImage(image?.ref);
  const imageMode = image && (url.mode === "calibrate" || url.mode === "align") ? url.mode : null;
  const modeActive = drawActive || imageMode !== null;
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
    const saved = t("site.calibrate.saved", { length: fmt.formatLength(cmPerPx) });
    // Align mode follows: a toast would cover its bar's Done on a phone; the live region says it.
    if (alignNext) setCalibLive(saved);
    else toast(saved, "success");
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
      toolbarRef={toolbarRef}
    />
  );

  const alignBar = imageMode === "align" && image && (
    <AlignBar wide={wide} image={image} onPatch={patchImage} onDone={finishAlign} toolbarRef={toolbarRef} />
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

  const dialogs = (
    <>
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
    </>
  );

  return {
    image, resolved, imageMode, modeActive, canvasImage, calibration, onAlignCommit,
    calibrateBar, alignBar, imageButton, banner: imageBanner, dialogs,
  };
}

const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp";

/**
 * The empty state's *Start from aerial image* (§17): the file is checked and
 * stored first, then the map is created with the image under it, and
 * Calibrate mode starts. A rejected file leaves no map behind.
 */
export function StartFromImage({ gardenId, gridCellSizeCm }: { gardenId: string; gridCellSizeCm: number }) {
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
    const turned = !degInvalid && normalizeDeg(degValue) !== image.rotationDeg;
    // Only the angle typed: the image turns about its centre, as with the knob (§5.3); with a
    // new position too, the numbers are taken as they are.
    if (turned && patch.x === undefined && patch.y === undefined) Object.assign(patch, rotateImageAboutCentre(image, degValue));
    else if (turned) patch.rotationDeg = normalizeDeg(degValue);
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
