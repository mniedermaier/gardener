import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { PlantingIssue } from "@/lib/occupancy";
import { useFormat } from "@/hooks/useFormat";
import { usePlantName } from "@/hooks/usePlantName";

/** Resolves PlantingIssue params for t(): plant ids to names, ISO days to short dates. */
export function useIssueText() {
  const { t } = useTranslation();
  const getPlantName = usePlantName();
  const { formatDate } = useFormat();
  return useCallback((issue: PlantingIssue) => {
    const params: Record<string, string | number> = { ...issue.messageParams };
    for (const k of ["plant", "other", "occupant"] as const) if (typeof params[k] === "string") params[k] = getPlantName(params[k] as string);
    if (typeof params.date === "string") params.date = formatDate(params.date, "short");
    return t(issue.messageKey, params);
  }, [t, getPlantName, formatDate]);
}
