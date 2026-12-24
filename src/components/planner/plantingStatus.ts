import { startOfDay } from "date-fns";
import { Archive, CalendarDays, CircleSlash, Clock, Sprout, type LucideIcon } from "lucide-react";
import type { Planting } from "@/types/garden";
import { isSkippedPlan } from "@/lib/occupancy";
import { toDate } from "@/lib/format";
import type { Tone } from "@/components/ui/tone";

/** What a planting is, as the cell and bed timelines show it (chip `planner.plan.status.<status>`). */
export type PlantingRowStatus = "planned" | "overdue" | "growing" | "cleared" | "skipped";

/** Chip tone and icon per status: the icon and text carry it, never the colour alone. */
export const PLANTING_STATUS: Record<PlantingRowStatus, { tone: Tone; icon: LucideIcon }> = {
  planned: { tone: "info", icon: CalendarDays },
  overdue: { tone: "warning", icon: Clock },
  growing: { tone: "positive", icon: Sprout },
  cleared: { tone: "neutral", icon: Archive },
  skipped: { tone: "neutral", icon: CircleSlash },
};

/** Status of a planting on `today`: a plan whose day has passed is overdue, a cleared plan never planted is skipped. */
export function plantingRowStatus(p: Planting, today: Date): PlantingRowStatus {
  if (isSkippedPlan(p)) return "skipped";
  if (p.status !== "planned") return p.status;
  const planned = toDate(p.plannedDate ?? "");
  return planned && planned < startOfDay(today) ? "overdue" : "planned";
}
