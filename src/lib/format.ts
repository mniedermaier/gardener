/**
 * Locale-aware formatting for everything the UI shows as number or date.
 * Components use `useFormat()` (re-renders on language change); plain
 * modules may call the functions directly — they default to the current
 * i18n language. Never use toFixed()/raw ISO strings in the UI.
 */
import i18n from "i18next";
import { differenceInCalendarDays, format as formatISO, isValid, parseISO, startOfDay } from "date-fns";
import { areaSymbol, currencySymbol, fromDisplay, intlUnit, temperatureDeltaToDisplay, toDisplay, unitSymbol, type MetricUnit, type UnitSystem } from "./units";

/** App language → BCP 47 locale for Intl. en-GB: day-month order, metric. */
const LOCALES: Record<string, string> = { de: "de-DE", en: "en-GB", es: "es-ES", fr: "fr-FR", sv: "sv-SE" };

export function intlLocale(lang?: string): string {
  const base = (lang ?? i18n.resolvedLanguage ?? i18n.language ?? "de").split("-")[0];
  return LOCALES[base] ?? LOCALES.de;
}

export type DateInput = Date | string | number;

/**
 * Typographic minus: Intl prints a hyphen-minus ("-6 °C"), which Inter sets
 * short and with a visible gap in tabular figures. Every number formatter
 * returns U+2212 instead ("−6 °C", "−181,51 €"). Rounding to zero never shows
 * a sign ("−0 °C" → "0 °C").
 */
const MINUS = "\u2212";
function withMinus(text: string): string {
  return text.replace(/-/g, MINUS);
}
/** Number and unit stay on one line ("1 °C", "1,9 kg", "473,10 €"): non-breaking space. */
function keepTogether(text: string): string {
  return text.replace(/ /g, "\u00a0");
}
/** Values that round to 0 must not keep their sign. */
function noNegativeZero(value: number, maximumFractionDigits: number): number {
  const f = 10 ** maximumFractionDigits;
  return Math.round(value * f) === 0 ? 0 : value;
}
/**
 * - short:     "3. Okt." (current year) / "3. Okt. 2025" — lists, compact (non-breaking spaces)
 * - numeric:   "03.10.2026"                              — tables, exports
 * - long:      "Samstag, 3. Oktober 2026"                — headers, details
 * - relative:  "Heute", "Gestern", "Vor 3 Tagen", "In 2 Tagen"; beyond ±6 days falls back to short
 * - relativeInline: the same in the middle of a sentence ("zuletzt vor 3 Tagen")
 * - monthYear: "Oktober 2026"                            — group headers
 * - month:     "Okt."                                    — chart axes
 * - weekday:   "Sa."                                     — weather strips
 * - weekdayDate: "Mo., 12. Okt."                          — the coming week (one format per group)
 */
export type DateStyle = "short" | "numeric" | "long" | "relative" | "relativeInline" | "monthYear" | "month" | "weekday" | "weekdayDate" | "dayMonth" | "date" | "monthYearShort";

export interface FormatOptions {
  locale?: string;
}

/** Parses Date, timestamp or ISO string. "2026-10-03" is a *local* date (not UTC). */
export function toDate(value: DateInput): Date | null {
  const d = value instanceof Date ? value : typeof value === "number" ? new Date(value) : parseISO(value);
  return isValid(d) ? d : null;
}

/** Date → "yyyy-MM-dd" for storage (local date). */
export function toISODate(value: DateInput = new Date()): string {
  const d = toDate(value);
  return d ? formatISO(d, "yyyy-MM-dd") : "";
}

/** Today as "yyyy-MM-dd" — the storage format of all date fields. */
export function todayISO(): string {
  return toISODate(new Date());
}

export function formatDate(value: DateInput, style: DateStyle = "short", opts: FormatOptions & { now?: Date } = {}): string {
  const d = toDate(value);
  if (!d) return "";
  const locale = intlLocale(opts.locale);
  const now = opts.now ?? new Date();

  switch (style) {
    case "relative":
    case "relativeInline": {
      const diff = differenceInCalendarDays(startOfDay(d), startOfDay(now));
      if (Math.abs(diff) <= 6) {
        const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
        const text = rtf.format(diff, "day");
        return style === "relative" ? capitalizeFirst(text, locale) : text;
      }
      return formatDate(d, "short", { ...opts, now });
    }
    case "numeric":
      return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
    case "long":
      return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d);
    case "date":
      // Form fields: "9. Oktober 2026" — no weekday, so it fits a half-width field on a phone.
      return nonBreaking(new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" }).format(d));
    case "dayMonth":
      // A date that recurs every year (last frost): "15. Mai", no weekday or year.
      return nonBreaking(new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" }).format(d));
    case "monthYearShort":
      // Compact "since" dates in card subtitles: "Dez. 2025".
      return nonBreaking(new Intl.DateTimeFormat(locale, { month: "short", year: "numeric" }).format(d));
    case "monthYear":
      return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(d);
    case "month":
      return new Intl.DateTimeFormat(locale, { month: "short" }).format(d);
    case "weekday":
      return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(d);
    case "weekdayDate":
      return nonBreaking(new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(d));
    case "short":
    default: {
      const sameYear = d.getFullYear() === now.getFullYear();
      return nonBreaking(new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) }).format(d));
    }
  }
}

/**
 * A date span in one style everywhere (calendar, plant year plan, week rows):
 * a repeated month is written once ("15.–31. Okt.", "Oct 15–31"), otherwise
 * "10. Okt.–15. Nov."; the en dash without spaces (DESIGN_SYSTEM §13). The
 * year appears only when the span is not in `now`'s year.
 */
export function formatDateRange(from: DateInput, to: DateInput, opts: FormatOptions & { now?: Date; month?: "short" | "long" } = {}): string {
  const a = toDate(from);
  const b = toDate(to);
  if (!a || !b) return a ? formatDate(a, "short", opts) : b ? formatDate(b, "short", opts) : "";
  const [start, end] = a <= b ? [a, b] : [b, a];
  const now = opts.now ?? new Date();
  const sameYear = start.getFullYear() === now.getFullYear() && end.getFullYear() === now.getFullYear();
  const fmt = new Intl.DateTimeFormat(intlLocale(opts.locale), { day: "numeric", month: opts.month ?? "short", ...(sameYear ? {} : { year: "numeric" }) });
  // formatRange spaces the dash (" – ", often with thin spaces); the design system wants it tight.
  return nonBreaking(fmt.formatRange(start, end).replace(/[\s  ]*[–-][\s  ]*/u, "–"));
}

/** Compact dates wrap as a whole ("15. Sept."), never between day and month. */
function nonBreaking(text: string): string {
  return text.replace(/ /g, "\u00a0");
}

/** "heute" at the start of a sentence/cell reads better as "Heute". */
function capitalizeFirst(text: string, locale: string): string {
  return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

export interface NumberOptions extends FormatOptions {
  /** Default 1 */
  maximumFractionDigits?: number;
  minimumFractionDigits?: number;
}

/** 1234.5 → "1.234,5" (de) / "1,234.5" (en). */
export function formatNumber(value: number, opts: NumberOptions = {}): string {
  if (!Number.isFinite(value)) return "–";
  const { maximumFractionDigits = 1, minimumFractionDigits = 0 } = opts;
  const max = Math.max(maximumFractionDigits, minimumFractionDigits);
  return withMinus(new Intl.NumberFormat(intlLocale(opts.locale), {
    maximumFractionDigits: max,
    minimumFractionDigits,
  }).format(noNegativeZero(value, max)));
}

/** Unit system of the measured values (stored metric, shown in this system). Default metric. */
export interface UnitOptions extends FormatOptions {
  unitSystem?: UnitSystem;
}

/** Grams in one pound: where imperial weights switch from oz to lb. */
const GRAMS_PER_POUND = 453.59237;

/** One number with an Intl unit ("1,9 kg", "12 in", "36 °F"), minus sign and non-breaking space. */
function unitText(value: number, unit: string, locale: string, maximumFractionDigits: number): string {
  return keepTogether(withMinus(new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits }).format(noNegativeZero(value, maximumFractionDigits))));
}

/**
 * Weight given in **grams**: < 1 kg → "750 g", otherwise kg with one decimal
 * ("1,9 kg"), from 100 kg without decimals ("252 kg"). Pass `unit: "kg"` to
 * force kilograms (e.g. for a column that must be comparable).
 * Imperial: below 1 lb in ounces ("8.8 oz", from 10 oz whole), otherwise
 * pounds with one decimal ("2.6 lb"), from 100 lb whole; `unit: "kg"` forces
 * pounds, `unit: "g"` ounces.
 */
export function formatWeight(grams: number, opts: UnitOptions & { unit?: "g" | "kg" } = {}): string {
  if (!Number.isFinite(grams)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") {
    const useLb = opts.unit === "kg" || (opts.unit !== "g" && Math.abs(grams) >= GRAMS_PER_POUND);
    if (!useLb) {
      const oz = toDisplay("g", grams, "imperial");
      return unitText(oz, "ounce", locale, Math.abs(oz) >= 10 ? 0 : 1);
    }
    const lb = toDisplay("kg", grams / 1000, "imperial");
    return unitText(lb, "pound", locale, Math.abs(lb) >= 100 ? 0 : 1);
  }
  const useKg = opts.unit === "kg" || (opts.unit !== "g" && Math.abs(grams) >= 1000);
  if (!useKg) return unitText(grams, "gram", locale, 0);
  const kg = grams / 1000;
  return unitText(kg, "kilogram", locale, Math.abs(kg) >= 100 ? 0 : 1);
}
/** Amount in the chosen currency (not cents): 473.1 → "473,10 €" (de) / "€473.10" (en). Amounts are never converted. */
export function formatCurrency(amount: number, opts: FormatOptions & { currency?: string; maximumFractionDigits?: number } = {}): string {
  if (!Number.isFinite(amount)) return "–";
  const max = opts.maximumFractionDigits ?? 2;
  return keepTogether(withMinus(new Intl.NumberFormat(intlLocale(opts.locale), {
    style: "currency",
    currency: opts.currency ?? "EUR",
    // One currency app-wide: "$", not "US$" (en is en-GB for Intl).
    currencyDisplay: "narrowSymbol",
    maximumFractionDigits: max,
    minimumFractionDigits: Math.min(2, max),
  }).format(noNegativeZero(amount, max))));
}

/** Volume in **litres**: 10 → "10 l"; up to one decimal. Imperial: US gallons ("2.6 gal", below 1 gal two decimals). */
export function formatVolume(liters: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(liters)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") {
    const gal = toDisplay("l", liters, "imperial");
    return unitText(gal, "gallon", locale, Math.abs(gal) < 1 ? 2 : 1);
  }
  return unitText(liters, "liter", locale, 1);
}

/** Rain depth in mm: "1,2 mm"; imperial inches with two decimals ("0.05 in"). */
export function formatRain(mm: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(mm)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") return unitText(toDisplay("mm", mm, "imperial"), "inch", locale, 2);
  return unitText(mm, "millimeter", locale, 1);
}

/** Rain intensity in mm/h: "2,5 mm/h"; imperial "0.1 in/h" (two decimals). */
export function formatRainRate(mmPerHour: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(mmPerHour)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") return unitText(toDisplay("mm", mmPerHour, "imperial"), "inch-per-hour", locale, 2);
  return unitText(mmPerHour, "millimeter-per-hour", locale, 1);
}

/** Water flow in l/min: "4,5 l/min"; imperial US gallons per minute ("1.2 gal/min"). */
export function formatFlow(litersPerMinute: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(litersPerMinute)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") return unitText(toDisplay("lmin", litersPerMinute, "imperial"), "gallon-per-minute", locale, 1);
  return unitText(litersPerMinute, "liter-per-minute", locale, 1);
}

/** Area in m²: 13.5 → "13,5 m²". Imperial: whole square feet ("145 sq ft"). */
export function formatArea(squareMeters: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(squareMeters)) return "–";
  const system = opts.unitSystem ?? "metric";
  const shown = toDisplay("m2", squareMeters, system);
  const symbol = areaSymbol(system, intlLocale(opts.locale));
  return keepTogether(`${formatNumber(shown, { ...opts, maximumFractionDigits: system === "imperial" ? 0 : 1 })} ${symbol}`);
}

/**
 * Length given in **centimetres**: below 1 m "30 cm", from 1 m "1,2 m".
 * Imperial: inches below 3 ft ("12 in"; below 10 in one decimal), feet with
 * one decimal from 3 ft ("3.9 ft").
 */
export function formatLength(cm: number, opts: UnitOptions & { wholeFeet?: boolean } = {}): string {
  if (!Number.isFinite(cm)) return "–";
  const locale = intlLocale(opts.locale);
  if (opts.unitSystem === "imperial") {
    const inches = toDisplay("cm", cm, "imperial");
    // A whole number of feet reads as feet ("1 ft", not "12 in"): grid steps and other round presets.
    if (opts.wholeFeet && Math.abs(inches) >= 12 && Math.abs(inches / 12 - Math.round(inches / 12)) < 0.005) {
      return unitText(Math.round(inches / 12), "foot", locale, 0);
    }
    if (Math.abs(inches) < 36) return unitText(inches, "inch", locale, Math.abs(inches) < 10 ? 1 : 0);
    return unitText(inches / 12, "foot", locale, 1);
  }
  if (Math.abs(cm) < 100) return unitText(cm, "centimeter", locale, Math.abs(cm) < 10 ? 1 : 0);
  return unitText(cm / 100, "meter", locale, 2);
}

/** Bed size from two lengths in **centimetres**: "1,2 × 2,4 m" / "3.9 × 7.9 ft" (one unit for both sides). */
export function formatDimensions(widthCm: number, heightCm: number, opts: UnitOptions = {}): string {
  const unit: MetricUnit = "m";
  const system = opts.unitSystem ?? "metric";
  const show = (cm: number) => formatNumber(toDisplay(unit, cm / 100, system), { locale: opts.locale, maximumFractionDigits: 1 });
  return `${show(widthCm)} × ${show(heightCm)}\u00a0${unitSymbol(unit, system, intlLocale(opts.locale))}`;
}

/**
 * A small rectangle on a free bed in cm (or inches): "120 × 20 cm", "47 × 8 in".
 * formatDimensions rounds to 0.1 m, too coarse for a 10 cm grid (design plant-counts §7.5).
 */
export function formatPlantingSize(widthCm: number, heightCm: number, opts: UnitOptions = {}): string {
  const unit: MetricUnit = "cm";
  const system = opts.unitSystem ?? "metric";
  const show = (cm: number) => formatNumber(toDisplay(unit, cm, system), { locale: opts.locale, maximumFractionDigits: 1 });
  return `${show(widthCm)} × ${show(heightCm)}\u00a0${unitSymbol(unit, system, intlLocale(opts.locale))}`;
}

/** Temperature in °C: -1.4 → "−1 °C" (true minus sign), -0.3 → "0 °C". Imperial: "30 °F". */
export function formatTemperature(celsius: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(celsius)) return "–";
  const imperial = opts.unitSystem === "imperial";
  return unitText(toDisplay("c", celsius, opts.unitSystem ?? "metric"), imperial ? "fahrenheit" : "celsius", intlLocale(opts.locale), 0);
}

/** A temperature **difference** in °C ("2 °C" warmer) — in °F without the +32 offset ("4 °F"). */
export function formatTemperatureDelta(celsius: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(celsius)) return "–";
  const imperial = opts.unitSystem === "imperial";
  return unitText(temperatureDeltaToDisplay(celsius, opts.unitSystem ?? "metric"), imperial ? "fahrenheit" : "celsius", intlLocale(opts.locale), 0);
}

/**
 * A range of two stored values with the unit written once ("1–4 °C",
 * "34–39 °F"); `perArea` turns it into a rate per m² / sq ft ("50–100 g/m²").
 * Decimals follow the size of the shown numbers unless given.
 */
export function formatRange(unit: MetricUnit, min: number, max: number, opts: UnitOptions & { perArea?: boolean; maximumFractionDigits?: number } = {}): string {
  const system = opts.unitSystem ?? "metric";
  const locale = intlLocale(opts.locale);
  const show = (v: number) => toDisplay(unit, v, system) / (opts.perArea ? toDisplay("m2", 1, system) : 1);
  const [a, b] = [show(min), show(max)];
  const top = Math.max(Math.abs(a), Math.abs(b));
  const digits = opts.maximumFractionDigits ?? (top < 1 ? 2 : top < 10 && system === "imperial" ? 1 : 0);
  const symbol = unitSymbol(unit, system, locale) + (opts.perArea ? `/${areaSymbol(system, locale)}` : "");
  return `${formatNumber(a, { locale, maximumFractionDigits: digits })}–${formatNumber(b, { locale, maximumFractionDigits: digits })}\u00a0${symbol}`;
}

/** Wind speed in **km/h**: "12 km/h" / "7 mph". */
export function formatSpeed(kmh: number, opts: UnitOptions = {}): string {
  if (!Number.isFinite(kmh)) return "–";
  const system = opts.unitSystem ?? "metric";
  return unitText(toDisplay("kmh", kmh, system), intlUnit("kmh", system)!, intlLocale(opts.locale), 0);
}

/**
 * Rounds ratios that make up one whole (garden + animals = total) to `digits`
 * percent decimals so the rounded parts add up to the rounded sum (largest
 * remainder): "0,8 % + 3,5 %" never stands next to a total of "4,2 %".
 */
export function roundShares(ratios: number[], digits = 0): number[] {
  const unit = 100 * 10 ** digits;
  const scaled = ratios.map((r) => r * unit);
  const target = Math.round(scaled.reduce((a, b) => a + b, 0));
  const parts = scaled.map((v) => Math.floor(v + 1e-9));
  let rest = target - parts.reduce((a, b) => a + b, 0);
  const order = scaled.map((v, i) => ({ i, frac: v - parts[i] })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (rest <= 0) break;
    parts[i]++;
    rest--;
  }
  return parts.map((v) => v / unit);
}

/**
 * Takes a **ratio** (0.25 → "25 %" in de, "25%" in en). For values that are
 * already percentages, divide by 100 first.
 */
export function formatPercent(ratio: number, opts: FormatOptions & { maximumFractionDigits?: number } = {}): string {
  if (!Number.isFinite(ratio)) return "–";
  const max = opts.maximumFractionDigits ?? 0;
  return keepTogether(withMinus(new Intl.NumberFormat(intlLocale(opts.locale), { style: "percent", maximumFractionDigits: max }).format(noNegativeZero(ratio, max + 2))));
}

/** A file size: "840 kB", "1,4 MB" (decimal units, one decimal from 1 MB). */
export function formatFileSize(bytes: number, opts: FormatOptions = {}): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "–";
  const mb = bytes >= 1_000_000;
  return keepTogether(new Intl.NumberFormat(intlLocale(opts.locale), {
    style: "unit", unit: mb ? "megabyte" : "kilobyte", unitDisplay: "short", maximumFractionDigits: mb ? 1 : 0,
  }).format(mb ? bytes / 1_000_000 : Math.max(1, Math.round(bytes / 1000))));
}

/** A clock time in the language's short form ("08:16" in de/en/fr/sv, "8:16" in es), as the sunlight widget shows it. */
export function formatTime(value: DateInput, opts: FormatOptions = {}): string {
  const d = toDate(value);
  if (!d) return "";
  return nonBreaking(new Intl.DateTimeFormat(intlLocale(opts.locale), { timeStyle: "short" }).format(d));
}

/**
 * How long ago a moment was, for the age of a measured value: "jetzt",
 * "vor 4 Min.", "vor 3 Std.", "vor 2 Tagen" (short units; minutes below an
 * hour, hours below two days). A time in the future reads as "now".
 */
export function formatAgo(value: DateInput, opts: FormatOptions & { now?: Date } = {}): string {
  const d = toDate(value);
  if (!d) return "";
  const rtf = new Intl.RelativeTimeFormat(intlLocale(opts.locale), { numeric: "auto", style: "short" });
  const seconds = Math.max(0, ((opts.now ?? new Date()).getTime() - d.getTime()) / 1000);
  if (seconds < 60) return rtf.format(0, "second");
  if (seconds < 3600) return nonBreaking(rtf.format(-Math.floor(seconds / 60), "minute"));
  if (seconds < 48 * 3600) return nonBreaking(rtf.format(-Math.floor(seconds / 3600), "hour"));
  return nonBreaking(rtf.format(-Math.floor(seconds / 86_400), "day"));
}

/**
 * A length of time from seconds, for an irrigation run: "25 Min.", "1 Std. 5 Min."
 * ("25 min", "1 hr 5 min" in en). Whole minutes; anything above 0 is at least a minute.
 */
export function formatDuration(seconds: number, opts: FormatOptions = {}): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "–";
  const minutes = Math.max(seconds > 0 ? 1 : 0, Math.round(seconds / 60));
  const part = (unit: "hour" | "minute", value: number) =>
    keepTogether(new Intl.NumberFormat(intlLocale(opts.locale), { style: "unit", unit, unitDisplay: "short" }).format(value));
  if (minutes < 60) return part("minute", minutes);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${part("hour", hours)} ${part("minute", rest)}` : part("hour", hours);
}

/** Regional settings the measured values and amounts follow (Settings › Units, Currency). */
export interface RegionalOptions {
  unitSystem?: UnitSystem;
  currency?: string;
}

/** All formatters bound to one language, unit system and currency — what useFormat() returns. */
export function createFormatter(lang?: string, regional: RegionalOptions = {}) {
  const locale = intlLocale(lang);
  const unitSystem: UnitSystem = regional.unitSystem ?? "metric";
  const currency = regional.currency ?? "EUR";
  const u = { locale, unitSystem };
  return {
    locale,
    unitSystem,
    currency,
    formatDate: (value: DateInput, style: DateStyle = "short", now?: Date) => formatDate(value, style, { locale, now }),
    formatDateRange: (from: DateInput, to: DateInput, o: { now?: Date; month?: "short" | "long" } = {}) => formatDateRange(from, to, { ...o, locale }),
    formatTime: (value: DateInput) => formatTime(value, { locale }),
    /** The age of a measured value: "vor 4 Min.", "vor 3 Std.". */
    formatAgo: (value: DateInput, now?: Date) => formatAgo(value, { locale, now }),
    /** A length of time from seconds: "25 Min.", "1 Std. 5 Min.". */
    formatDuration: (seconds: number) => formatDuration(seconds, { locale }),
    formatNumber: (value: number, o: Omit<NumberOptions, "locale"> = {}) => formatNumber(value, { ...o, locale }),
    formatWeight: (grams: number, unit?: "g" | "kg") => formatWeight(grams, { ...u, unit }),
    formatCurrency: (amount: number, o: { currency?: string; maximumFractionDigits?: number } = {}) => formatCurrency(amount, { currency, ...o, locale }),
    formatVolume: (liters: number) => formatVolume(liters, u),
    formatRain: (mm: number) => formatRain(mm, u),
    formatRainRate: (mmPerHour: number) => formatRainRate(mmPerHour, u),
    formatFlow: (litersPerMinute: number) => formatFlow(litersPerMinute, u),
    formatArea: (squareMeters: number) => formatArea(squareMeters, u),
    /** wholeFeet: imperial lengths of whole feet in feet ("1 ft", not "12 in"). */
    formatLength: (cm: number, o: { wholeFeet?: boolean } = {}) => formatLength(cm, { ...u, ...o }),
    formatDimensions: (widthCm: number, heightCm: number) => formatDimensions(widthCm, heightCm, u),
    formatPlantingSize: (widthCm: number, heightCm: number) => formatPlantingSize(widthCm, heightCm, u),
    formatTemperature: (celsius: number) => formatTemperature(celsius, u),
    formatTemperatureDelta: (celsius: number) => formatTemperatureDelta(celsius, u),
    formatSpeed: (kmh: number) => formatSpeed(kmh, u),
    formatPercent: (ratio: number, maximumFractionDigits?: number) => formatPercent(ratio, { locale, maximumFractionDigits }),
    formatFileSize: (bytes: number) => formatFileSize(bytes, { locale }),
    /** A list of names joined as the language does it: "Beans and Pumpkin", "Bohne und Kürbis". */
    formatList: (items: string[]) => formatList(items, { locale }),
    /** A price per stored unit (€/kg) as shown: "12,00 €/kg", "$5.44/lb". */
    formatPricePer: (unit: MetricUnit, pricePerMetric: number) =>
      `${formatCurrency(pricePerMetric / toDisplay(unit, 1, unitSystem), { currency, locale })}/${unitSymbol(unit, unitSystem, locale)}`,
    /** A range of stored values with the unit once: "1–4\u00a0°C" / "34–39\u00a0°F"; `perArea` for rates ("50–100\u00a0g/m²"). */
    formatRange: (unit: MetricUnit, min: number, max: number, o: { perArea?: boolean; maximumFractionDigits?: number } = {}) =>
      formatRange(unit, min, max, { ...o, ...u }),
    /** A rate per area from a stored value per m² ("2,4 kg/m²", imperial "0.49 lb/sq ft"); two decimals below 1. */
    formatPerArea: (unit: MetricUnit, perM2: number) => {
      if (!Number.isFinite(perM2)) return "–";
      const shown = toDisplay(unit, perM2, unitSystem) / toDisplay("m2", 1, unitSystem);
      return keepTogether(`${formatNumber(shown, { locale, maximumFractionDigits: Math.abs(shown) < 1 ? 2 : 1 })} ${unitSymbol(unit, unitSystem, locale)}/${areaSymbol(unitSystem, locale)}`);
    },
    /** Stored value → shown number and back (charts draw in the shown unit, so their ticks are round lb, not 2.2 lb). */
    toDisplay: (unit: MetricUnit, metric: number) => toDisplay(unit, metric, unitSystem),
    fromDisplay: (unit: MetricUnit, shown: number) => fromDisplay(unit, shown, unitSystem),
    /** An already converted number with its unit, e.g. a chart tick: "5 kg", "10 lb". */
    formatShown: (unit: MetricUnit, shown: number, maximumFractionDigits = 1) =>
      keepTogether(`${formatNumber(shown, { locale, maximumFractionDigits })} ${unitSymbol(unit, unitSystem, locale)}`),
    /** Short unit shown for a stored metric unit ("kg" → "lb" in imperial). */
    unitSymbol: (unit: MetricUnit) => unitSymbol(unit, unitSystem, locale),
    /** Symbol of the chosen currency ("€", "$", "CHF"). */
    currencySymbol: currencySymbol(currency, locale),
    /** A price per stored metric unit (€/kg) as a price per shown unit ($/lb) and back. */
    pricePerToDisplay: (unit: MetricUnit, pricePerMetric: number) => pricePerMetric / toDisplay(unit, 1, unitSystem),
    pricePerFromDisplay: (unit: MetricUnit, pricePerShown: number) => pricePerShown * toDisplay(unit, 1, unitSystem),
  };
}

export type Formatter = ReturnType<typeof createFormatter>;

/** A conjunction list in the locale (Intl.ListFormat): "A, B and C", "A, B und C". */
export function formatList(items: string[], opts: FormatOptions = {}): string {
  return new Intl.ListFormat(intlLocale(opts.locale), { type: "conjunction", style: "long" }).format(items);
}

/** Whole calendar days from an ISO date to `now` (never negative) — one count for every "vor n Tagen". */
export function daysSince(iso: string, now: Date = new Date()): number {
  const d = toDate(iso);
  return d ? Math.max(0, differenceInCalendarDays(now, d)) : 0;
}

/** A cell size as people say it: "1 ft" / "12 in" in imperial, "30 cm" / "30,48 cm" in metric. */
export function cellSizeLabel(f: Pick<Formatter, "formatLength" | "formatShown" | "unitSystem">, cm: number): string {
  return f.unitSystem === "imperial" ? f.formatLength(cm, { wholeFeet: true }) : f.formatShown("cm", cm, 2);
}
