import { createContext, useContext } from "react";

/**
 * Test-only render counter (§6.4): SiteObjectShape, SiteBedContents and the
 * canvas's object nodes call it on every render, so tests can assert that pan, zoom and drag do not
 * re-render them. In the app the value is null and costs one context read.
 */
export type SiteRenderProbe = (component: SiteProbeComponent, id: string) => void;
/** "node": the canvas's per-object wrapper (selection, focus ring), above the shape; "handles": the selection's handles. */
export type SiteProbeComponent = "shape" | "bedContents" | "node" | "handles";

export const SiteRenderProbeContext = createContext<SiteRenderProbe | null>(null);

export function useRenderProbe(component: SiteProbeComponent, id: string): void {
  const probe = useContext(SiteRenderProbeContext);
  probe?.(component, id);
}

/**
 * Zoom level of detail in half octaves of px per cm. Memoised shapes take only
 * this bucket, never the exact scale, so a pan or a small zoom does not
 * re-render them.
 */
export function zoomBucket(s: number): number {
  return Math.round(Math.log2(Math.max(s, 1e-6)) * 2);
}

/** The scale a bucket stands for (its centre). */
export function bucketScale(bucket: number): number {
  return 2 ** (bucket / 2);
}

/** How crops are drawn at a cell size in screen px (§6.4): icons from 18 px, dots from 5 px, else soil only. */
export function cellDetail(cellPx: number): "icon" | "dot" | "soil" {
  return cellPx >= 18 ? "icon" : cellPx >= 5 ? "dot" : "soil";
}
