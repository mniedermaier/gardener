import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { CURRENCIES, isCurrency } from "@/lib/units";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Select } from "@/components/ui/Select";
import { LABEL_CLASS } from "@/components/ui/Field";

/**
 * Units (metric/imperial) and currency. Both only change how values are shown
 * and typed: storage stays metric, amounts are never converted.
 */
export function RegionalSettings() {
  const { t } = useTranslation();
  const { locale } = useFormat();
  const { unitSystem, currency, setUnitSystem, setCurrency } = useStore(
    useShallow((s) => ({ unitSystem: s.unitSystem, currency: s.currency, setUnitSystem: s.setUnitSystem, setCurrency: s.setCurrency })),
  );
  // "Euro (EUR)", "US-Dollar (USD)" in the app language.
  const options = useMemo(() => {
    const names = new Intl.DisplayNames([locale], { type: "currency" });
    return CURRENCIES.map((code) => ({ value: code, label: `${names.of(code) ?? code} (${code})` }));
  }, [locale]);

  return (
    <div>
      <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
        <div>
          <p className={LABEL_CLASS}>{t("settings.units")}</p>
          <SegmentedControl
            label={t("settings.units")}
            value={unitSystem}
            onChange={setUnitSystem}
            options={[
              { value: "metric", label: t("settings.unitSystems.metric") },
              { value: "imperial", label: t("settings.unitSystems.imperial") },
            ]}
          />
        </div>
        <Select label={t("settings.currency")} value={currency} onChange={(e) => isCurrency(e.target.value) && setCurrency(e.target.value)} options={options} />
      </div>
      <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t("settings.unitsHint")}</p>
    </div>
  );
}
