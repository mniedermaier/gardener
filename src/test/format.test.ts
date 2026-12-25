import { describe, it, expect } from "vitest";
import {
  createFormatter,
  formatArea,
  formatCurrency,
  formatDate,
  formatDateRange,
  formatLength,
  formatNumber,
  formatPercent,
  roundShares,
  formatTemperature,
  formatTime,
  formatAgo,
  formatDuration,
  formatRain,
  formatRainRate,
  formatFlow,
  formatVolume,
  formatWeight,
  intlLocale,
  toDate,
  toISODate,
} from "@/lib/format";

// Intl uses (narrow) no-break spaces in several locales; compare on plain spaces.
const n = (s: string) => s.replace(/[  ]/g, " ");
const NOW = new Date(2026, 9, 5, 14, 30); // Mon 5 Oct 2026, local time

describe("intlLocale", () => {
  it("maps app languages and falls back to German", () => {
    expect(intlLocale("de")).toBe("de-DE");
    expect(intlLocale("en")).toBe("en-GB");
    expect(intlLocale("fr-CA")).toBe("fr-FR");
    expect(intlLocale("sv-FI")).toBe("sv-SE");
    expect(intlLocale("xx")).toBe("de-DE");
  });
});

describe("toDate / toISODate", () => {
  it("parses a date-only ISO string as a local date", () => {
    const d = toDate("2026-10-03")!;
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 9, 3]);
    expect(toISODate(d)).toBe("2026-10-03");
  });

  it("returns null/empty for garbage", () => {
    expect(toDate("not a date")).toBeNull();
    expect(formatDate("", "short")).toBe("");
  });
});

describe("formatDate", () => {
  it("short omits the current year and keeps other years", () => {
    expect(formatDate("2026-10-03", "short", { locale: "de", now: NOW })).toBe("3.\u00a0Okt.");
    expect(formatDate("2025-10-03", "short", { locale: "de", now: NOW })).toBe("3.\u00a0Okt.\u00a02025");
    expect(formatDate("2026-10-03", "short", { locale: "en", now: NOW })).toBe("3\u00a0Oct");
  });

  it("numeric and long", () => {
    expect(formatDate("2026-10-03", "numeric", { locale: "de" })).toBe("03.10.2026");
    expect(formatDate("2026-10-05", "numeric", { locale: "sv" })).toBe("2026-10-05");
    expect(formatDate("2026-10-05", "long", { locale: "de" })).toBe("Montag, 5. Oktober 2026");
    expect(formatDate("2026-10-05", "monthYear", { locale: "fr" })).toBe("octobre 2026");
  });

  it("relative within a week, short beyond", () => {
    const rel = (iso: string, locale = "de") => formatDate(iso, "relative", { locale, now: NOW });
    expect(rel("2026-10-05")).toBe("Heute");
    expect(rel("2026-10-04")).toBe("Gestern");
    expect(rel("2026-10-06")).toBe("Morgen");
    expect(rel("2026-10-02")).toBe("Vor 3 Tagen");
    expect(rel("2026-10-08")).toBe("In 3 Tagen");
    expect(rel("2026-09-01")).toBe("1.\u00a0Sept.");
    expect(rel("2026-10-04", "en")).toBe("Yesterday");
    expect(rel("2026-10-02", "es")).toBe("Hace 3 días");
  });

  it("relativeInline stays lower case for the middle of a sentence", () => {
    const inl = (iso: string, locale = "de") => formatDate(iso, "relativeInline", { locale, now: NOW });
    expect(inl("2026-10-02")).toBe("vor 3 Tagen");
    expect(inl("2026-10-04", "en")).toBe("yesterday");
    expect(inl("2026-09-01")).toBe("1.\u00a0Sept.");
  });
});

describe("formatDateRange", () => {
  it("writes a repeated month once, with a tight en dash", () => {
    expect(n(formatDateRange("2026-10-05", "2026-10-11", { locale: "de", now: NOW }))).toBe("5.–11. Okt.");
    expect(n(formatDateRange("2026-10-05", "2026-10-11", { locale: "en", now: NOW }))).toBe("5–11 Oct");
  });

  it("spans months without spaces around the dash", () => {
    expect(n(formatDateRange("2026-10-10", "2026-11-15", { locale: "de", now: NOW }))).toBe("10. Okt.–15. Nov.");
  });

  it("orders the dates and adds the year outside the current one", () => {
    expect(n(formatDateRange("2027-03-20", "2027-03-01", { locale: "de", now: NOW }))).toBe("1.–20. März 2027");
  });
});

describe("numbers and units", () => {
  it("formatNumber uses the locale's separators", () => {
    expect(formatNumber(1234.56, { locale: "de" })).toBe("1.234,6");
    expect(formatNumber(1234.56, { locale: "en" })).toBe("1,234.6");
    expect(formatNumber(2, { locale: "de", minimumFractionDigits: 2 })).toBe("2,00");
    expect(formatNumber(Number.NaN)).toBe("–");
  });

  it("never breaks between number and unit", () => {
    for (const text of [formatWeight(750, { locale: "de" }), formatTemperature(1, { locale: "de" }), formatVolume(10, { locale: "fr" }), formatPercent(0.25, { locale: "de" }), formatCurrency(4.5, { locale: "de" }), formatArea(2, { locale: "de" })]) {
      expect(text).not.toMatch(/ /);
    }
  });

  it("formatWeight switches between g and kg", () => {
    expect(n(formatWeight(750, { locale: "de" }))).toBe("750 g");
    expect(n(formatWeight(1900, { locale: "de" }))).toBe("1,9 kg");
    expect(n(formatWeight(55500, { locale: "en" }))).toBe("55.5 kg");
    expect(n(formatWeight(252000, { locale: "de" }))).toBe("252 kg");
    expect(n(formatWeight(500, { locale: "de", unit: "kg" }))).toBe("0,5 kg");
  });

  it("formatCurrency puts the euro sign where the locale wants it", () => {
    expect(n(formatCurrency(473.1, { locale: "de" }))).toBe("473,10 €");
    expect(n(formatCurrency(473.1, { locale: "en" }))).toBe("€473.10");
    expect(n(formatCurrency(1200, { locale: "sv" }))).toBe("1 200,00 €");
    expect(n(formatCurrency(1200, { locale: "fr" }))).toBe("1 200,00 €");
  });

  it("formatVolume, formatArea, formatTemperature, formatPercent", () => {
    expect(n(formatVolume(10, { locale: "de" }))).toBe("10 l");
    expect(n(formatVolume(2.25, { locale: "en" }))).toBe("2.3 l");
    expect(n(formatArea(13.5, { locale: "de" }))).toBe("13,5 m²");
    expect(n(formatTemperature(-1.4, { locale: "de" }))).toBe("\u22121 °C");
    expect(n(formatTemperature(-0.3, { locale: "de" }))).toBe("0 °C");
    expect(n(formatCurrency(-181.51, { locale: "de" }))).toBe("\u2212181,51 €");
    expect(n(formatNumber(-2.5, { locale: "en" }))).toBe("\u22122.5");
    expect(n(formatPercent(0.25, { locale: "de" }))).toBe("25 %");
    expect(n(formatPercent(0.25, { locale: "en" }))).toBe("25%");
  });
});

describe("formatLength wholeFeet", () => {
  it("shows whole feet in feet only when asked, and only in imperial", () => {
    const imp = { locale: "en", unitSystem: "imperial" } as const;
    expect(n(formatLength(30.48, imp))).toBe("12 in");
    expect(n(formatLength(30.48, { ...imp, wholeFeet: true }))).toBe("1 ft");
    expect(n(formatLength(60.96, { ...imp, wholeFeet: true }))).toBe("2 ft");
    expect(n(formatLength(15.24, { ...imp, wholeFeet: true }))).toBe("6 in");
    expect(n(formatLength(45.72, { ...imp, wholeFeet: true }))).toBe("18 in");
    expect(n(formatLength(91.44, { ...imp, wholeFeet: true }))).toBe("3 ft");
    expect(n(formatLength(50, { locale: "en", unitSystem: "metric", wholeFeet: true }))).toBe("50 cm");
    expect(n(createFormatter("de", { unitSystem: "imperial" }).formatLength(30.48, { wholeFeet: true }))).toBe("1 ft");
  });
});

describe("createFormatter", () => {
  it("binds all formatters to one language", () => {
    const f = createFormatter("de");
    expect(f.locale).toBe("de-DE");
    expect(n(f.formatWeight(1900))).toBe("1,9 kg");
    expect(f.formatDate("2026-10-05", "relative", NOW)).toBe("Heute");
    expect(n(f.formatCurrency(5))).toBe("5,00 €");
  });
});

describe("roundShares", () => {
  it("rounds parts so they add up to the rounded total", () => {
    // 0,84 % + 3,46 % = 4,3 %; rounding each alone would give 0,8 + 3,5.
    const [garden, animals] = roundShares([0.0084, 0.0346], 1);
    expect(garden + animals).toBeCloseTo(0.043, 6);
    expect(roundShares([0.0076, 0.0346], 1).reduce((a, b) => a + b)).toBeCloseTo(0.042, 6);
  });

  it("keeps exact values unchanged", () => {
    expect(roundShares([0.25, 0.5], 0)).toEqual([0.25, 0.5]);
  });
});

describe("formatPerArea", () => {
  const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
  it("metric: kg per m², one decimal from 1, two below", () => {
    expect(plain(createFormatter("de").formatPerArea("kg", 2.44))).toBe("2,4 kg/m²");
    expect(plain(createFormatter("de").formatPerArea("kg", 0.456))).toBe("0,46 kg/m²");
    expect(plain(createFormatter("en").formatPerArea("kg", 2.44))).toBe("2.4 kg/m²");
    expect(plain(createFormatter("en").formatPerArea("kg", 0))).toBe("0 kg/m²");
  });

  it("imperial: lb per sq ft", () => {
    // 2.44 kg/m² = 5.379 lb per 10.764 sq ft = 0.4998 lb/sq ft.
    expect(plain(createFormatter("en", { unitSystem: "imperial" }).formatPerArea("kg", 2.44))).toBe("0.5 lb/sq ft");
    expect(plain(createFormatter("en", { unitSystem: "imperial" }).formatPerArea("kg", 10))).toBe("2 lb/sq ft");
    expect(plain(createFormatter("de", { unitSystem: "imperial" }).formatPerArea("kg", 2))).toMatch(/^0,41 lb\//);
  });

  it("keeps number and unit together and shows a dash for no number", () => {
    expect(createFormatter("de").formatPerArea("kg", 2)).not.toMatch(/ /);
    expect(createFormatter("de").formatPerArea("kg", Number.NaN)).toBe("–");
  });
});

describe("formatTime", () => {
  const morning = new Date(2026, 5, 21, 8, 16);
  const evening = new Date(2026, 5, 21, 19, 5);

  it.each([
    ["de", "08:16", "19:05"],
    ["en", "08:16", "19:05"],
    ["es", "8:16", "19:05"],
    ["fr", "08:16", "19:05"],
    ["sv", "08:16", "19:05"],
  ])("%s: the short clock time (as the sunlight widget)", (locale, am, pm) => {
    expect(formatTime(morning, { locale })).toBe(am);
    expect(formatTime(evening, { locale })).toBe(pm);
    expect(createFormatter(locale).formatTime(morning)).toBe(am);
  });

  it("is empty for an invalid date", () => {
    expect(formatTime("not a date")).toBe("");
  });
});

describe("formatAgo", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const ago = (s: number, locale: string) => formatAgo(new Date(now.getTime() - s * 1000), { locale, now }).replace(/\u00a0/g, " ");
  it("minutes below an hour, hours below two days, then days, in short units", () => {
    expect(ago(30, "de")).toBe("jetzt");
    expect(ago(4 * 60, "de")).toBe("vor 4 Min.");
    expect(ago(3 * 3600 + 100, "de")).toBe("vor 3 Std.");
    expect(ago(30 * 3600, "en")).toMatch(/^30 hr\.? ago$/);
    expect(ago(3 * 86_400, "de")).toBe("vor 3 Tagen");
  });
  it("a time in the future reads as now; an invalid date as empty", () => {
    expect(ago(-120, "en")).toBe("now");
    expect(formatAgo("not a date", { locale: "en", now })).toBe("");
  });
});

describe("formatDuration", () => {
  const d = (s: number, locale: string) => formatDuration(s, { locale }).replace(/[\u00a0\u202f]/g, " ");
  it("whole minutes below an hour, hours and minutes above, in short units", () => {
    expect(d(25 * 60, "de")).toBe("25 Min.");
    expect(d(65 * 60, "de")).toBe("1 Std. 5 Min.");
    expect(d(2 * 3600, "de")).toBe("2 Std.");
    expect(d(25 * 60 + 20, "en")).toBe("25 mins");
    expect(d(3 * 3600 + 30 * 60, "sv")).toBe("3 tim 30 min");
  });
  it("a few seconds are a minute, nothing is 0, and an invalid length is a dash", () => {
    expect(d(10, "fr")).toBe("1 min");
    expect(d(0, "es")).toBe("0 min");
    expect(d(-5, "de")).toBe("–");
    expect(d(Number.NaN, "de")).toBe("–");
  });
});

describe("formatRain / formatRainRate / formatFlow", () => {
  const n = (x: string) => x.replace(/[\u00a0\u202f]/g, " ");
  it("metric with one decimal, imperial in inches (two decimals) and US gallons", () => {
    expect(n(formatRain(1.25, { locale: "de" }))).toBe("1,3 mm");
    expect(n(formatRain(25.4, { locale: "en", unitSystem: "imperial" }))).toBe("1 in");
    expect(n(formatRain(1.27, { locale: "en", unitSystem: "imperial" }))).toBe("0.05 in");
    expect(n(formatRainRate(2.5, { locale: "de" }))).toBe("2,5 mm/h");
    expect(n(formatFlow(4.5, { locale: "de" }))).toBe("4,5 l/min");
    expect(n(formatFlow(3.785411784, { locale: "en", unitSystem: "imperial" }))).toMatch(/^1 (US )?gal\/min$/);
    expect(formatFlow(Number.NaN)).toBe("–");
  });
});
