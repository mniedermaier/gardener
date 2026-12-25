import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import i18next from "i18next";
import { SUPPORTED_LOCALES as LOCALES } from "@/lib/deviceLocale";

const LOCALE_DIR = "public/locales";
const SRC_DIR = "src";

type Json = { [key: string]: Json | string | string[] };

function flatten(obj: Json, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? flatten(value as Json, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

function loadLocale(lang: string): Json {
  return JSON.parse(readFileSync(join(LOCALE_DIR, lang, "translation.json"), "utf8"));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "test" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const baseKey = (key: string) => key.replace(PLURAL_SUFFIX, "");

function flattenValues(obj: Json, prefix = ""): Array<[string, string]> {
  return Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? flattenValues(value as Json, `${prefix}${key}.`)
      : [[`${prefix}${key}`, String(value)] as [string, string]],
  );
}

/** Keys passed a `count` option in source: t("key", { count … }). */
function keysUsedWithCount(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sourceFiles(SRC_DIR)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\bt\(\s*["']([^"'$]+)["']\s*,\s*\{[^}]*\bcount\b/g)) {
      if (!found.has(match[1])) found.set(match[1], file);
    }
  }
  return found;
}

/** Static t("…") calls only — template literals are resolved at runtime and can't be checked here. */
function usedKeys(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sourceFiles(SRC_DIR)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\bt\(\s*["']([^"'$]+)["']/g)) {
      if (!found.has(match[1])) found.set(match[1], file);
    }
  }
  return found;
}

describe("Translations", () => {
  it("never ends a sentence on a short date ('17. Okt.' + '.' → double period)", () => {
    for (const lang of LOCALES) {
      const bad = flattenValues(loadLocale(lang)).filter(([, v]) => v.endsWith("{{date}}.")).map(([k]) => k);
      expect(bad, lang).toEqual([]);
    }
  });

  it("never glues a metric unit or currency to a placeholder (the formatted value carries its unit)", () => {
    // "{{size}} cm each", "€{{price}}" or "Bed height (cm)" would stay metric/euro in
    // imperial or with another currency: format the value (useFormat) or let
    // UnitInput put the unit in the label.
    const UNIT = String.raw`(?:kg|g|cm|mm|m|m²|km/h|°C|°F|l|€|\$|£)`;
    const after = new RegExp(String.raw`\{\{\w+\}\}[\s\u00a0]*${UNIT}(?![\p{L}\d])`, "u");
    const before = new RegExp(String.raw`(?:€|\$|£|°C)[\s\u00a0]*\{\{`, "u");
    const bracketed = new RegExp(String.raw`\((?:kg|g|cm|mm|m|m²|l|°C|€|€/kg|€/l|liters|litres|Liter|litros)\)`, "u");
    // Seed stock is counted in grams like packets and seeds; ppm is defined as mg/kg.
    const allowed = /^seeds\.unitCount\.grams_/;
    for (const lang of LOCALES) {
      const bad = flattenValues(loadLocale(lang))
        .filter(([k, v]) => !allowed.test(k) && (after.test(v) || before.test(v) || bracketed.test(v)))
        .map(([k, v]) => `${k}: ${v}`);
      expect(bad, lang).toEqual([]);
    }
    // The check itself still bites.
    expect(after.test("Grid ({{size}} cm each)")).toBe(true);
    expect(after.test("{{value}}\u00a0kg")).toBe(true);
    expect(before.test("€{{amount}}")).toBe(true);
    expect(bracketed.test("Bed height (cm)")).toBe(true);
    expect(after.test("{{kg}} short")).toBe(false);
    expect(after.test("{{count}} gardens")).toBe(false);
  });

  const keysByLocale = new Map(LOCALES.map((l) => [l, new Set(flatten(loadLocale(l)))]));
  const german = keysByLocale.get("de")!;
  const germanBases = new Set([...german].map(baseKey));

  it("defines every key used in the source", () => {
    const missing = [...usedKeys()]
      .filter(([key]) => !germanBases.has(key))
      .map(([key, file]) => `${key} (${file})`);

    expect(missing, `Keys used via t() but not defined in ${LOCALE_DIR}/de`).toEqual([]);
  });

  for (const locale of LOCALES.filter((l) => l !== "de")) {
    it(`keeps ${locale} in sync with de`, () => {
      // Compared on base keys: es/fr carry an extra _many plural form.
      const keys = new Set([...keysByLocale.get(locale)!].map(baseKey));
      const missing = [...germanBases].filter((k) => !keys.has(k));
      const extra = [...keys].filter((k) => !germanBases.has(k));

      expect(missing, `Missing in ${locale}`).toEqual([]);
      expect(extra, `Present in ${locale} but not in de`).toEqual([]);
    });
  }

  describe("plurals", () => {
    for (const locale of LOCALES) {
      it(`${locale}: every plural key has exactly the forms Intl.PluralRules needs`, () => {
        const needed = [...new Intl.PluralRules(locale).resolvedOptions().pluralCategories].sort();
        const keys = keysByLocale.get(locale)!;
        const forms = new Map<string, string[]>();
        for (const key of keys) {
          const m = key.match(PLURAL_SUFFIX);
          if (m) forms.set(baseKey(key), [...(forms.get(baseKey(key)) ?? []), m[1]]);
        }
        const wrong = [...forms]
          .filter(([, f]) => f.sort().join() !== needed.join())
          .map(([base, f]) => `${base}: has ${f.join("/")}, needs ${needed.join("/")}`);
        const clashing = [...forms.keys()].filter((base) => keys.has(base));

        expect(wrong).toEqual([]);
        expect(clashing, "Plain key next to its plural forms").toEqual([]);
      });

      it(`${locale}: {{count}} only appears in plural forms`, () => {
        const offenders = flattenValues(loadLocale(locale))
          .filter(([key, value]) => value.includes("{{count}}") && !PLURAL_SUFFIX.test(key))
          .map(([key]) => key);
        expect(offenders, "Use key_one/key_other and t(key, { count })").toEqual([]);
      });
    }

    it("pluralises the same keys in every language", () => {
      const pluralBases = (l: (typeof LOCALES)[number]) =>
        new Set([...keysByLocale.get(l)!].filter((k) => PLURAL_SUFFIX.test(k)).map(baseKey));
      const de = pluralBases("de");
      for (const locale of LOCALES) {
        expect([...pluralBases(locale)].sort(), locale).toEqual([...de].sort());
      }
    });

    it("every t(key, { count }) in the source points at a plural key", () => {
      const pluralBases = new Set([...german].filter((k) => PLURAL_SUFFIX.test(k)).map(baseKey));
      const used = keysUsedWithCount();
      expect(used.size, "regex still finds count calls").toBeGreaterThan(5);
      const notPlural = [...used]
        .filter(([key]) => !pluralBases.has(key))
        .map(([key, file]) => `${key} (${file})`);
      expect(notPlural).toEqual([]);
    });

    it("resolves plural forms at runtime", async () => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: "de",
        fallbackLng: false,
        resources: Object.fromEntries(LOCALES.map((l) => [l, { translation: loadLocale(l) }])),
      });
      expect(instance.t("dashboard.overdueCount", { count: 1 })).toBe("1 Aufgabe überfällig");
      expect(instance.t("dashboard.overdueCount", { count: 3 })).toBe("3 Aufgaben überfällig");
      expect(instance.t("dashboard.overdueCount", { count: 1, lng: "sv" })).toBe("1 försenad uppgift");
      expect(instance.t("dashboard.overdueCount", { count: 2, lng: "sv" })).toBe("2 försenade uppgifter");
      expect(instance.t("seeds.yearsLeft", { count: 1 })).toBe("noch 1 Jahr");
      expect(instance.t("seeds.yearsLeft", { count: 1, lng: "en" })).toBe("1 year left");
      expect(instance.t("seeds.yearsLeft", { count: 0, lng: "fr" })).toBe("encore 0 an");
      expect(instance.t("seeds.yearsLeft", { count: 1_000_000, lng: "es" })).toBe("quedan 1000000 años");
    });
  });
});

/**
 * docs/GLOSSARY.md: one term per gardening concept. A small denylist of the
 * variants the locales drifted to; each entry names the glossary term to use.
 * Interpolation placeholders ({{cells}}) are not text and are skipped.
 */
describe("glossary (docs/GLOSSARY.md)", () => {
  const DENY: Record<"de" | "es" | "fr" | "sv", Array<{ variant: RegExp; use: string }>> = {
    de: [
      { variant: /\bZell/, use: "Feld" },
    ],
    sv: [
      { variant: /\bcell/i, use: "ruta" },
    ],
    es: [
      { variant: /\ben interior\b/i, use: "en semillero" },
      { variant: /\bcanteros?\b/i, use: "bancal" },
      { variant: /\bceldas?\b/i, use: "casilla" },
      { variant: /\bsenderos?\b/i, use: "camino" },
      { variant: /\bhileras?\b/i, use: "fila" },
      { variant: /\bcompañeras?\b/i, use: "asociaciones" },
      { variant: /\btunel de plastico\b/i, use: "túnel de plástico" },
    ],
    fr: [
      { variant: /\ben intérieur\b/i, use: "à l’abri" },
      { variant: /\bparcelles?\b/i, use: "planche" },
      // "mètre carré", "pied carré" and "potager en carrés" stay correct; only the bed is
      // refused. (\b does not see "é" as a letter.)
      { variant: /(?<!mètres? |pieds? |potagers? en )(?<!\p{L})carrés?(?!\p{L})/iu, use: "planche / bac surélevé" },
      { variant: /\bcellules?\b/i, use: "case" },
      { variant: /\bcompagnes\b|^Compagnons$/i, use: "associations" },
    ],
  };

  const text = (value: string) => value.replace(/\{\{[^}]*\}\}/g, "");

  for (const lang of ["de", "es", "fr", "sv"] as const) {
    it(`${lang} uses the glossary terms`, () => {
      const hits = flattenValues(loadLocale(lang)).map(([key, value]) => [key, text(value)] as const).flatMap(([key, value]) =>
        DENY[lang].filter((d) => d.variant.test(value)).map((d) => `${key}: "${value.match(d.variant)![0]}" → ${d.use}`),
      );
      expect(hits).toEqual([]);
    });
  }

  it("the denylist catches the old variants", () => {
    const old = {
      de: ["eine Zelle belegt", "Zellentage"],
      sv: ["en cell i planeraren", "celldagar"],
      es: ["Eliminar cantero", "días-celda", "Compañeras", "Sembrar en interior"],
      fr: ["Supprimer la parcelle", "dans ce carré", "Grille : 4 cellules", "Semis en intérieur"],
    };
    for (const lang of ["de", "es", "fr", "sv"] as const) {
      for (const s of old[lang]) expect(DENY[lang].some((d) => d.variant.test(s)), s).toBe(true);
    }
    for (const ok of ["10 mètres carrés", "1 mètre carré", "100 pieds carrés", "1 pied carré", "un potager en carrés"]) {
      expect(DENY.fr.some((d) => d.variant.test(ok)), ok).toBe(false);
    }
  });
});
