import { useEffect, useState } from "react";
import { photoKeyOf, putPhotoWithId } from "@/lib/photoStore";
import { makeThumbnail } from "@/lib/image";
import { thumbRefOf } from "@/lib/site";
import { loadSiteImageBlob, markSiteImageWritten, onSiteImageStored } from "@/lib/siteMedia";
import { mirrorSiteImage } from "@/lib/nativeMedia";

export type SiteImageStatus = "none" | "loading" | "ready" | "missing";

export interface ResolvedSiteImage {
  status: SiteImageStatus;
  /** An object URL while `ready`. */
  src: string | null;
}

/** Refs whose thumbnail is being made (once per session and ref). */
const thumbing = new Set<string>();

/** Makes the missing thumbnail of a stored image in the background (§5.1 item 3). */
function backfillThumbnail(ref: string, blob: Blob) {
  if (thumbing.has(ref)) return;
  thumbing.add(ref);
  void makeThumbnail(blob)
    .then(async (thumb) => {
      if (!thumb) return;
      const tref = thumbRefOf(ref);
      markSiteImageWritten(tref);
      await putPhotoWithId(tref, thumb.blob);
      await mirrorSiteImage(photoKeyOf(tref), thumb.blob);
    })
    .catch(() => {
      // No thumbnail: the image itself keeps serving.
    });
}

/** Tests only. */
export function resetThumbnailBackfill(): void {
  thumbing.clear();
}

/**
 * Resolves a site image ref to an object URL (§5.6): `loading`, then `ready`
 * or `missing` (not on this device: the banner offers to choose the file).
 * `thumb` asks for the 768 px thumbnail (`ref + "-t"`) and falls back to the
 * image, making the thumbnail once in the background. Re-resolves when a
 * blob for the ref is stored (a re-pick of the same file, an import).
 */
export function useSiteImage(ref: string | null | undefined, opts: { thumb?: boolean } = {}): ResolvedSiteImage {
  const thumb = opts.thumb === true;
  const [version, setVersion] = useState(0);
  const key = ref ? `${ref}|${thumb ? "t" : ""}|${version}` : "";
  const [state, setState] = useState<{ key: string; status: SiteImageStatus; src: string | null }>({ key: "", status: "none", src: null });

  useEffect(() => {
    if (!ref) return;
    return onSiteImageStored((stored) => {
      if (stored === ref) setVersion((v) => v + 1);
    });
  }, [ref]);

  useEffect(() => {
    if (!ref) return;
    let cancelled = false;
    let url: string | null = null;
    void (async () => {
      let blob: Blob | null = null;
      if (thumb) blob = await loadSiteImageBlob(thumbRefOf(ref));
      if (!blob) {
        blob = await loadSiteImageBlob(ref);
        if (blob && thumb) backfillThumbnail(ref, blob);
      }
      if (cancelled) return;
      if (!blob) {
        setState({ key, status: "missing", src: null });
        return;
      }
      url = URL.createObjectURL(blob);
      setState({ key, status: "ready", src: url });
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [ref, thumb, key]);

  if (!ref) return { status: "none", src: null };
  // Until this key resolved: loading (a stale URL of another ref is never shown).
  if (state.key !== key) return { status: "loading", src: null };
  return { status: state.status, src: state.src };
}
