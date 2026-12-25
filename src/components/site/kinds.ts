import type { LucideIcon } from "lucide-react";
import { Droplet, Droplets, Fence, Flower2, Footprints, House, LayoutGrid, Shrub, TreeDeciduous, Type, Warehouse } from "lucide-react";
import type { SiteObjectKind } from "@/types/site";

/** One icon per kind (§6.5): the add menu, the list view and the plan share it. Colour is never the only cue. */
export const KIND_ICON: Record<SiteObjectKind, LucideIcon> = {
  bed: LayoutGrid,
  pot: Flower2,
  tree: TreeDeciduous,
  shrub: Shrub,
  greenhouse: Warehouse,
  building: House,
  path: Footprints,
  water: Droplet,
  irrigation: Droplets,
  fence: Fence,
  label: Type,
};

/** What "Add" offers: the kinds placed at a point, then the lines, which are drawn (Draw mode, §7.1). */
export const ADDABLE_KINDS: SiteObjectKind[] = ["bed", "greenhouse", "building", "tree", "shrub", "pot", "water", "label", "path", "irrigation", "fence"];

export type LineKind = "path" | "irrigation" | "fence";
export const LINE_KINDS: readonly LineKind[] = ["path", "irrigation", "fence"];
export const isLineKind = (k: unknown): k is LineKind => typeof k === "string" && (LINE_KINDS as readonly string[]).includes(k);

/** Order of the groups in the list view. */
export const LIST_ORDER: SiteObjectKind[] = ["bed", "greenhouse", "building", "tree", "shrub", "pot", "water", "path", "irrigation", "fence", "label"];
