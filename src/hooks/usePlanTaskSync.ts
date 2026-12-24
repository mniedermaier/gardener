import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { startPlanTaskSync } from "@/store/planTaskSync";
import { useToday } from "@/hooks/useToday";

/**
 * Mounted once in the app shell: keeps the plan tasks in step with the
 * plantings (store/planTaskSync.ts). Restarts when the language (titles) or
 * the day (which missing tasks may still be created) changes.
 */
export function usePlanTaskSync() {
  const { t, i18n } = useTranslation();
  const today = useToday();
  const language = i18n.resolvedLanguage ?? i18n.language;
  useEffect(() => startPlanTaskSync({ t: (key, opts) => t(key, opts), language, now: () => today }), [t, language, today]);
}
