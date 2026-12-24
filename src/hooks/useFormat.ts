import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { createFormatter, type Formatter } from "@/lib/format";

/**
 * Formatters bound to the language, the unit system and the currency; the
 * component re-renders when any of them changes.
 *
 *   const { formatDate, formatWeight } = useFormat();
 *   <time dateTime={h.date}>{formatDate(h.date, "relative")}</time> · {formatWeight(h.grams)}
 */
export function useFormat(): Formatter {
  const { i18n } = useTranslation();
  const lang = i18n.resolvedLanguage ?? i18n.language;
  const { unitSystem, currency } = useStore(useShallow((s) => ({ unitSystem: s.unitSystem, currency: s.currency })));
  return useMemo(() => createFormatter(lang, { unitSystem, currency }), [lang, unitSystem, currency]);
}
