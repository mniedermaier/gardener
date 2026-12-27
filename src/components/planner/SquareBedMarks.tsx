import { useTranslation } from "react-i18next";
import type { TrellisEdge } from "@/types/garden";
import type { SquareFootprintMark } from "@/lib/plantCounts";
import { cn } from "@/lib/cn";

const trellisEdges: Record<TrellisEdge, string> = {
  top: "inset-x-0 top-0 border-t-4",
  right: "inset-y-0 right-0 border-r-4",
  bottom: "inset-x-0 bottom-0 border-b-4",
  left: "inset-y-0 left-0 border-l-4",
};

export function TrellisMark({ edge }: { edge: TrellisEdge }) {
  const { t } = useTranslation();
  const label = t("planner.trellis.marker", { edge: t(`planner.trellis.${edge}`) });
  return <span data-trellis-edge={edge} role="img" aria-label={label} title={label}
    className={cn("pointer-events-none absolute border-dashed border-earth-600 dark:border-earth-300 print:border-black", trellisEdges[edge])} />;
}

export function SquareFootprintOutline({ mark }: { mark: SquareFootprintMark }) {
  return <span aria-hidden="true" data-square-footprint
    className={cn("pointer-events-none absolute -inset-0.5 border-garden-600 dark:border-garden-300 print:inset-0 print:border-black",
      mark.top && "border-t-2", mark.right && "border-r-2", mark.bottom && "border-b-2", mark.left && "border-l-2")} />;
}
