import { memo, useMemo } from "react";
import type { Plant } from "@/types/plant";
import type { SiteLayer, SiteObject } from "@/types/site";
import type { SiteCtx } from "@/lib/site";
import { plantSymbolMarkup } from "@/components/ui/PlantIcon";
import { plantSymbolId } from "./SiteBedContents";
import { SiteObjectShape } from "./SiteObjectShape";

/** Render order (§3.1): by z, then id, so the stacking is the same on every device after a merge. */
export function sortedObjects(objects: readonly SiteObject[]): SiteObject[] {
  return [...objects].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface DefsProps {
  site: SiteLayer;
  ctx: SiteCtx;
  plantMap: Map<string, Plant>;
  idPrefix: string;
}

/**
 * Shared paint: the soil texture and the building hatch as one <pattern> each
 * (no filters, §6.4), and one <symbol> per plant that grows in a placed bed.
 */
export const SiteDefs = memo(function SiteDefs({ site, ctx, plantMap, idPrefix }: DefsProps) {
  const symbols = useMemo(() => {
    const ids = new Set<string>();
    for (const o of site.objects) {
      if (o.kind !== "bed") continue;
      for (const c of ctx.beds.get(o.bedId)?.cells ?? []) {
        const id = plantSymbolId(c.plantId, plantMap.get(c.plantId));
        if (id) ids.add(id);
      }
    }
    return [...ids].sort().map((id) => plantSymbolMarkup(id, `${idPrefix}pi-${id}`)).filter(Boolean).join("");
  }, [site.objects, ctx.beds, plantMap, idPrefix]);

  return (
    <>
      <defs>
        <pattern id={`${idPrefix}soil`} patternUnits="userSpaceOnUse" width={12} height={12}>
          <rect width={12} height={12} className="fill-earth-200/70 dark:fill-earth-700/40" />
          <circle cx={2} cy={2} r={1.2} className="fill-earth-600/20 dark:fill-white/10" />
          <circle cx={8} cy={8} r={1.2} className="fill-earth-600/10 dark:fill-white/5" />
        </pattern>
        <pattern id={`${idPrefix}hatch`} patternUnits="userSpaceOnUse" width={40} height={40} patternTransform="rotate(45)">
          <line x1={0} y1={0} x2={0} y2={40} strokeWidth={6} className="stroke-gray-400/50 dark:stroke-white/15" />
        </pattern>
      </defs>
      {symbols && <defs dangerouslySetInnerHTML={{ __html: symbols }} />}
    </>
  );
});

interface RendererProps {
  site: SiteLayer;
  ctx: SiteCtx;
  plantMap: Map<string, Plant>;
  zoom: number;
  idPrefix: string;
}

/**
 * The plan, read-only: defs and every object in stacking order. The editor
 * (SiteCanvas) draws the same shapes inside its draggable wrappers; the
 * dashboard overview uses this one (§11).
 */
export const SiteRenderer = memo(function SiteRenderer({ site, ctx, plantMap, zoom, idPrefix }: RendererProps) {
  const objects = useMemo(() => sortedObjects(site.objects), [site.objects]);
  return (
    <>
      <SiteDefs site={site} ctx={ctx} plantMap={plantMap} idPrefix={idPrefix} />
      {objects.map((o) => (
        <SiteObjectShape
          key={o.id}
          object={o}
          bed={o.kind === "bed" ? ctx.beds.get(o.bedId) : undefined}
          cellCm={ctx.gridCellSizeCm}
          zoom={zoom}
          plantMap={plantMap}
          idPrefix={idPrefix}
          interactive={false}
        />
      ))}
    </>
  );
});
