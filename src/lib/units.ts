/**
 * Unit system and currency. Everything is **stored metric** (cm, m, g, kg,
 * m², l, °C, km/h); the imperial system only changes what the UI shows and
 * how typed numbers are read back (`toDisplay` / `fromDisplay`). Weather data
 * from the APIs stays °C as well.
 */

export type UnitSystem = "metric" | "imperial";
export const UNIT_SYSTEMS: readonly UnitSystem[] = ["metric", "imperial"];

/** Currencies offered in Settings (ISO 4217). Amounts are not converted: the setting only labels them. */
export const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "SEK", "NOK", "DKK", "PLN", "CAD", "AUD"] as const;
export type Currency = (typeof CURRENCIES)[number];

export function isUnitSystem(value: unknown): value is UnitSystem {
  return value === "metric" || value === "imperial";
}

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && (CURRENCIES as readonly string[]).includes(value);
}

/**
 * The metric unit a value is stored in. Each maps to one imperial unit:
 * cm → in, m → ft, g → oz, kg → lb, l → gal (US), °C → °F, m² → sq ft, km/h → mph,
 * mm (rain depth) → in, l/min (water flow) → gal (US)/min.
 */
export type MetricUnit = "cm" | "m" | "g" | "kg" | "l" | "c" | "m2" | "kmh" | "mm" | "lmin";

const MM_PER_IN = 25.4;

const CM_PER_IN = 2.54;
const M_PER_FT = 0.3048;
const G_PER_OZ = 28.349523125;
const KG_PER_LB = 0.45359237;
const L_PER_GAL = 3.785411784;
const M2_PER_SQFT = M_PER_FT * M_PER_FT;
const KMH_PER_MPH = 1.609344;

/** Metric value → the number shown in the given system. */
export function toDisplay(unit: MetricUnit, metric: number, system: UnitSystem): number {
  if (system === "metric") return metric;
  switch (unit) {
    case "cm": return metric / CM_PER_IN;
    case "m": return metric / M_PER_FT;
    case "g": return metric / G_PER_OZ;
    case "kg": return metric / KG_PER_LB;
    case "l": return metric / L_PER_GAL;
    case "c": return (metric * 9) / 5 + 32;
    case "m2": return metric / M2_PER_SQFT;
    case "kmh": return metric / KMH_PER_MPH;
    case "mm": return metric / MM_PER_IN;
    case "lmin": return metric / L_PER_GAL;
  }
}

/** A number typed in the given system → the metric value to store (unrounded: 12 in → 30.48 cm). */
export function fromDisplay(unit: MetricUnit, shown: number, system: UnitSystem): number {
  if (system === "metric") return shown;
  switch (unit) {
    case "cm": return shown * CM_PER_IN;
    case "m": return shown * M_PER_FT;
    case "g": return shown * G_PER_OZ;
    case "kg": return shown * KG_PER_LB;
    case "l": return shown * L_PER_GAL;
    case "c": return ((shown - 32) * 5) / 9;
    case "m2": return shown * M2_PER_SQFT;
    case "kmh": return shown * KMH_PER_MPH;
    case "mm": return shown * MM_PER_IN;
    case "lmin": return shown * L_PER_GAL;
  }
}

/** A temperature *difference* (a greenhouse buffer of 2 °C is 3.6 °F, no +32). */
export function temperatureDeltaToDisplay(celsius: number, system: UnitSystem): number {
  return system === "imperial" ? (celsius * 9) / 5 : celsius;
}

/** Intl unit identifier of the unit shown for `unit` in `system` (m² and sq ft have none). */
export function intlUnit(unit: MetricUnit, system: UnitSystem): string | null {
  const imperial = system === "imperial";
  switch (unit) {
    case "cm": return imperial ? "inch" : "centimeter";
    case "m": return imperial ? "foot" : "meter";
    case "g": return imperial ? "ounce" : "gram";
    case "kg": return imperial ? "pound" : "kilogram";
    case "l": return imperial ? "gallon" : "liter";
    case "c": return imperial ? "fahrenheit" : "celsius";
    case "kmh": return imperial ? "mile-per-hour" : "kilometer-per-hour";
    case "mm": return imperial ? "inch" : "millimeter";
    case "lmin": return imperial ? "gallon-per-minute" : "liter-per-minute";
    case "m2": return null;
  }
}

/** "m²" / "sq ft" (English) or "ft²" — there is no Intl unit for areas. */
export function areaSymbol(system: UnitSystem, locale: string): string {
  if (system === "metric") return "m²";
  return locale.startsWith("en") ? "sq ft" : "ft²";
}

/** The short unit text as Intl writes it in `locale` ("kg", "lb", "tum", "°F", "US gal"). */
const symbolCache = new Map<string, string>();
export function unitSymbol(unit: MetricUnit, system: UnitSystem, locale: string): string {
  const id = intlUnit(unit, system);
  if (!id) return areaSymbol(system, locale);
  const key = `${locale}|${id}`;
  let symbol = symbolCache.get(key);
  if (symbol === undefined) {
    const parts = new Intl.NumberFormat(locale, { style: "unit", unit: id }).formatToParts(1);
    symbol = parts.filter((p) => p.type === "unit").map((p) => p.value).join("").trim();
    symbolCache.set(key, symbol);
  }
  return symbol;
}

/** The symbol of a currency in `locale` ("€", "$", "CHF", "kr"). */
export function currencySymbol(currency: string, locale: string): string {
  try {
    const part = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(1).find((p) => p.type === "currency");
    return part?.value ?? currency;
  } catch {
    return currency;
  }
}

// ------------------------------------------------------------------ first run

/** Countries that measure in imperial units in everyday life. */
const IMPERIAL_REGIONS = new Set(["US", "LR", "MM"]);
const REGION_CURRENCY: Record<string, Currency> = {
  US: "USD", GB: "GBP", SE: "SEK", CH: "CHF", LI: "CHF", NO: "NOK", DK: "DKK", PL: "PLN", CA: "CAD", AU: "AUD",
};

/** The region of the first device language that names one ("en-US" → "US"); a bare "en" names none. */
export function deviceRegion(tags?: readonly string[]): string | null {
  let prefs: readonly string[] = tags ?? [];
  if (!tags) {
    try {
      prefs = typeof navigator === "undefined" ? [] : [...(navigator.languages ?? []), navigator.language];
    } catch {
      prefs = [];
    }
  }
  for (const tag of prefs) {
    if (!tag) continue;
    try {
      const region = new Intl.Locale(tag).region;
      if (region) return region.toUpperCase();
    } catch {
      // Malformed tag: try the next one.
    }
  }
  return null;
}

/** First-run unit system: imperial only for US, Liberia and Myanmar. A stored choice always wins. */
export function deviceUnitSystem(tags?: readonly string[]): UnitSystem {
  const region = deviceRegion(tags);
  return region && IMPERIAL_REGIONS.has(region) ? "imperial" : "metric";
}

/** First-run currency from the device region; EUR otherwise. */
export function deviceCurrency(tags?: readonly string[]): Currency {
  const region = deviceRegion(tags);
  return (region && REGION_CURRENCY[region]) || "EUR";
}
