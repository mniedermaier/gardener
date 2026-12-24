import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LANGUAGE_NAMES, SUPPORTED_LOCALES, type AppLocale } from "@/lib/deviceLocale";
import { useStore } from "@/store";

const LANGUAGES = SUPPORTED_LOCALES.map((value) => ({ value, label: LANGUAGE_NAMES[value] }));

/**
 * Language choice for onboarding and settings. On narrow containers the
 * options wrap onto two rows so every language name stays visible; on wider
 * ones the control hugs its content like the other settings, unless
 * `fullWidth` asks it to span the row (onboarding).
 */
export function LanguagePicker({ fullWidth = false }: { fullWidth?: boolean }) {
  const { t, i18n } = useTranslation();
  const { locale, setLocale } = useStore(useShallow((s) => ({ locale: s.locale, setLocale: s.setLocale })));

  const changeLanguage = (lang: AppLocale) => {
    setLocale(lang);
    void i18n.changeLanguage(lang);
  };

  return (
    <div className="@container">
      <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">{t("settings.language")}</p>
      <SegmentedControl
        label={t("settings.language")}
        value={locale}
        onChange={changeLanguage}
        options={LANGUAGES}
        fullWidth
        className={`@max-md:flex-wrap @max-md:*:basis-[30%]${fullWidth ? "" : " @md:inline-flex @md:w-auto @md:*:flex-none"}`}
      />
    </div>
  );
}
