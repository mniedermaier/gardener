import type { SiteImage, SiteLayer } from "@/types/site";
import { imageOriginFor, objectShape, rescaleCalibration, sameAspect, siteBounds, type SiteCtx } from "@/lib/site";
import { imageRejection, PROCESSING_VERSION, type ProcessedSiteImage } from "@/lib/image";

/**
 * The aerial image's records (docs/design/property-map.md §5.3, §5.6): where
 * a new image goes and what a replacement keeps. Pure, so the flows in
 * SiteMapPage and their tests share them.
 */

/** The i18n key for a failed import: the file's rejection, else "could not be stored". */
export function imageErrorKey(e: unknown): string {
  const reason = imageRejection(e);
  return reason ? `imageFile.error.${reason}` : "site.image.storeFailed";
}

function baseRecord(p: ProcessedSiteImage): Pick<SiteImage, "ref" | "sourceHash" | "processing" | "mime" | "bytes" | "widthPx" | "heightPx"> {
  return {
    ref: p.ref, sourceHash: p.sourceHash, processing: PROCESSING_VERSION, mime: p.main.mime,
    bytes: p.main.blob.size, widthPx: p.main.width, heightPx: p.main.height,
  };
}

/**
 * A first image (§5.3): on an empty map at (0, 0), unrotated, so it defines
 * the frame; on a map with objects centred on them (at 1 cm/px until it is
 * calibrated). Uncalibrated, unlocked, opacity 0.85.
 */
export function newSiteImage(p: ProcessedSiteImage, site: SiteLayer, ctx: SiteCtx): SiteImage {
  const record: SiteImage = { ...baseRecord(p), cmPerPx: null, x: 0, y: 0, rotationDeg: 0, opacity: 0.85 };
  if (hasObjects(site, ctx)) {
    const b = siteBounds({ ...site, image: null }, ctx);
    [record.x, record.y] = imageOriginFor(record, [b.x + b.width / 2, b.y + b.height / 2]);
  }
  return record;
}

export function hasObjects(site: SiteLayer, ctx: SiteCtx): boolean {
  return site.objects.some((o) => objectShape(o, ctx) !== null);
}

/**
 * A replacement for `current` (§5.6): the placement, opacity and visibility
 * stay. `keep` carries the calibration over, rescaled by the width ratio (the
 * same picture re-encoded or transcoded); otherwise the image is uncalibrated
 * and gets calibrated again.
 */
export function replacementImage(current: SiteImage, p: ProcessedSiteImage, keep: boolean): SiteImage {
  const record: SiteImage = {
    ...baseRecord(p), cmPerPx: null, x: current.x, y: current.y, rotationDeg: current.rotationDeg, opacity: current.opacity,
  };
  if (current.hidden) record.hidden = true;
  if (keep) {
    Object.assign(record, rescaleCalibration(current, p.main.width));
    if (record.cmPerPx !== null && current.locked) record.locked = true;
  }
  return record;
}

/** Is the new picture probably the same one in another format (aspect ratio within 1 %)? */
export function looksLikeSameImage(current: SiteImage, p: ProcessedSiteImage): boolean {
  return sameAspect(current.widthPx, current.heightPx, p.main.width, p.main.height);
}
