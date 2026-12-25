import { useTranslation } from "react-i18next";
import { ImagePlus, Move, Ruler, Trash2, TriangleAlert } from "lucide-react";
import type { SiteImage } from "@/types/site";
import { useFormat } from "@/hooks/useFormat";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Modal } from "@/components/ui/Modal";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LABEL_CLASS } from "@/components/ui/Field";
import { useSiteImage, type SiteImageStatus } from "./useSiteImage";

/** The opacity presets (§5.3); a value set elsewhere (another device, a backup) is listed too. */
const OPACITIES = [0.4, 0.6, 0.85, 1];

interface Props {
  open: boolean;
  onClose: () => void;
  image: SiteImage | null;
  status: SiteImageStatus;
  busy: boolean;
  onChoose: () => void;
  onCalibrate: () => void;
  onAlign: () => void;
  onRemove: () => void;
  onPatch: (patch: Partial<Pick<SiteImage, "opacity" | "hidden" | "locked">>) => void;
}

/**
 * The aerial image's layer panel (§5.3, §7.1 "Layers"): a preview from the
 * thumbnail, its scale, opacity, show/hide and lock, and the ways to change
 * it (calibrate, align, replace, remove). Without an image: why to add one
 * and what happens to the file.
 */
export function SiteImagePanel({ open, onClose, image, status, busy, onChoose, onCalibrate, onAlign, onRemove, onPatch }: Props) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const thumb = useSiteImage(open ? image?.ref : null, { thumb: true });
  const opacities = image && !OPACITIES.some((o) => Math.abs(o - image.opacity) < 0.005) ? [...OPACITIES, image.opacity].toSorted((a, b) => a - b) : OPACITIES;
  const missing = status === "missing";

  return (
    <Modal open={open} onClose={onClose} title={t("site.image.title")} description={image ? undefined : t("site.image.intro")}>
      {!image ? (
        <div className="space-y-3">
          <p className="text-sm text-gray-600 dark:text-gray-300">{t("site.image.privacy")}</p>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t("site.image.types")}</p>
          <Button onClick={onChoose} disabled={busy} aria-busy={busy}>
            <ImagePlus size={16} aria-hidden="true" />
            {t("site.image.choose")}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-gray-200 bg-gray-100 dark:border-white/10 dark:bg-white/5">
              {thumb.status === "ready" && thumb.src
                ? <img src={thumb.src} alt="" className="size-full object-cover" />
                : <ImagePlus size={20} aria-hidden="true" className="text-gray-400" />}
            </div>
            <div className="min-w-0 text-sm">
              {missing ? (
                <p className="flex items-center gap-1.5 font-medium text-warning"><TriangleAlert size={16} aria-hidden="true" />{t("site.image.missing")}</p>
              ) : image.cmPerPx === null ? (
                <p className="flex items-center gap-1.5 font-medium text-warning"><TriangleAlert size={16} aria-hidden="true" />{t("site.image.notToScale")}</p>
              ) : (
                <p className="font-medium text-gray-900 dark:text-gray-100">{t("site.calibrate.result", { length: fmt.formatLength(image.cmPerPx) })}</p>
              )}
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("site.image.size", { width: fmt.formatNumber(image.widthPx), height: fmt.formatNumber(image.heightPx), size: fmt.formatFileSize(image.bytes) })}
              </p>
            </div>
          </div>

          <div>
            <p className={LABEL_CLASS}>{t("site.image.opacity")}</p>
            <SegmentedControl
              label={t("site.image.opacity")}
              value={String(image.opacity)}
              onChange={(v) => onPatch({ opacity: Number(v) })}
              options={opacities.map((o) => ({ value: String(o), label: fmt.formatPercent(o) }))}
              fullWidth
            />
          </div>

          <div>
            <Checkbox label={t("site.image.show")} checked={!image.hidden} onChange={(e) => onPatch({ hidden: !e.target.checked })} />
            <Checkbox label={t("site.image.lock")} description={t("site.image.lockHint")} checked={image.locked === true} onChange={(e) => onPatch({ locked: e.target.checked })} />
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="secondary" onClick={onCalibrate} disabled={missing}>
              <Ruler size={16} aria-hidden="true" />
              {t(image.cmPerPx === null ? "site.image.calibrate" : "site.image.recalibrate")}
            </Button>
            {/* Locked: aria-disabled, not disabled, so the button stays focusable and its hint is read. */}
            <Button
              variant="secondary"
              onClick={() => { if (!image.locked) onAlign(); }}
              disabled={missing}
              aria-disabled={image.locked === true || undefined}
              aria-describedby={image.locked ? "site-image-align-locked" : undefined}
              className={image.locked ? "cursor-not-allowed opacity-50" : ""}
              data-site-image-align
            >
              <Move size={16} aria-hidden="true" />
              {t("site.image.align")}
            </Button>
            <Button variant="secondary" onClick={onChoose} disabled={busy} aria-busy={busy}>
              <ImagePlus size={16} aria-hidden="true" />
              {t(missing ? "site.image.choose" : "site.image.replace")}
            </Button>
            <Button variant="danger-ghost" onClick={onRemove}>
              <Trash2 size={16} aria-hidden="true" />
              {t("site.image.remove")}
            </Button>
          </div>
          {image.locked && <p id="site-image-align-locked" className="text-xs text-gray-600 dark:text-gray-300">{t("site.image.alignLocked")}</p>}
          <p className="text-xs text-gray-500 dark:text-gray-400">{t("site.image.privacy")}</p>
        </div>
      )}
    </Modal>
  );
}
