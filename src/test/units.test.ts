import { describe, it, expect, vi } from "vitest";
import { createStore } from "zustand";
import {
  createFormatter,
  formatArea,
  formatDimensions,
  formatLength,
  formatRange,
  formatSpeed,
  formatTemperature,
  formatTemperatureDelta,
  formatVolume,
  formatWeight,
} from "@/lib/format";
import { deviceCurrency, deviceRegion, deviceUnitSystem, fromDisplay, isCurrency, isUnitSystem, toDisplay, unitSymbol } from "@/lib/units";
import { migratePersistedState, useStore } from "@/store";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { bedToDraft, draftToBed } from "@/components/planner/PlannerDialogs";

// Intl uses (narrow) no-break spaces in several locales; compare on plain spaces.
const n = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
const imp = { locale: "en", unitSystem: "imperial" as const };
const met = { locale: "en", unitSystem: "metric" as const };

describe("unit conversion", () => {
  it("converts to the shown unit and back without loss", () => {
    expect(toDisplay("cm", 30.48, "imperial")).toBeCloseTo(12, 10);
    expect(fromDisplay("cm", 12, "imperial")).toBeCloseTo(30.48, 10);
    expect(toDisplay("kg", 1, "imperial")).toBeCloseTo(2.20462, 4);
    expect(toDisplay("c", 2, "imperial")).toBeCloseTo(35.6, 10);
    expect(fromDisplay("c", 32, "imperial")).toBeCloseTo(0, 10);
    expect(toDisplay("l", 3.785411784, "imperial")).toBeCloseTo(1, 10);
    expect(toDisplay("m2", 1, "imperial")).toBeCloseTo(10.7639, 3);
    expect(toDisplay("mm", 25.4, "imperial")).toBeCloseTo(1, 10);
    expect(fromDisplay("mm", 0.5, "imperial")).toBeCloseTo(12.7, 10);
    expect(toDisplay("lmin", 3.785411784, "imperial")).toBeCloseTo(1, 10);
    expect(fromDisplay("lmin", 2, "imperial")).toBeCloseTo(7.570823568, 10);
    for (const unit of ["cm", "m", "g", "kg", "l", "c", "m2", "kmh", "mm", "lmin"] as const) {
      expect(fromDisplay(unit, toDisplay(unit, 17.3, "imperial"), "imperial")).toBeCloseTo(17.3, 10);
      expect(toDisplay(unit, 17.3, "metric")).toBe(17.3);
    }
  });

  it("validates stored values", () => {
    expect(isUnitSystem("imperial")).toBe(true);
    expect(isUnitSystem("nautical")).toBe(false);
    expect(isCurrency("SEK")).toBe(true);
    expect(isCurrency("XYZ")).toBe(false);
    expect(isCurrency(undefined)).toBe(false);
  });

  it("names the units the way Intl writes them in the app language", () => {
    expect(unitSymbol("kg", "metric", "de-DE")).toBe("kg");
    expect(unitSymbol("kg", "imperial", "en-GB")).toBe("lb");
    expect(unitSymbol("cm", "imperial", "sv-SE")).toBe("tum");
    expect(unitSymbol("m2", "imperial", "en-GB")).toBe("sq ft");
    expect(unitSymbol("m2", "metric", "fr-FR")).toBe("m²");
    expect(unitSymbol("mm", "metric", "de-DE")).toBe("mm");
    expect(unitSymbol("mm", "imperial", "en-GB")).toBe("in");
    expect(unitSymbol("lmin", "metric", "en-GB")).toBe("l/min");
    expect(unitSymbol("lmin", "imperial", "en-GB")).toBe("US gal/min");
  });
});

describe("first-run defaults from the device region", () => {
  it("picks imperial only for the US (and Liberia, Myanmar)", () => {
    expect(deviceUnitSystem(["en-US"])).toBe("imperial");
    expect(deviceUnitSystem(["my-MM"])).toBe("imperial");
    expect(deviceUnitSystem(["en-GB"])).toBe("metric");
    // A bare language names no region: metric, never a guess.
    expect(deviceUnitSystem(["en"])).toBe("metric");
    expect(deviceUnitSystem([])).toBe("metric");
  });

  it("derives the currency from the region, euro otherwise", () => {
    expect(deviceCurrency(["en-US"])).toBe("USD");
    expect(deviceCurrency(["en-GB"])).toBe("GBP");
    expect(deviceCurrency(["sv-SE"])).toBe("SEK");
    expect(deviceCurrency(["de-CH"])).toBe("CHF");
    expect(deviceCurrency(["de-DE"])).toBe("EUR");
    expect(deviceCurrency(["fr"])).toBe("EUR");
    expect(deviceRegion(["fr", "es-MX"])).toBe("MX");
  });
});

describe("formatters in imperial", () => {
  it("weights: oz below a pound, lb with one decimal", () => {
    expect(n(formatWeight(1200, imp))).toBe("2.6 lb");
    expect(n(formatWeight(250, imp))).toBe("8.8 oz");
    expect(n(formatWeight(500, imp))).toBe("1.1 lb");
    expect(n(formatWeight(300, imp))).toBe("11 oz");
    expect(n(formatWeight(100_000, imp))).toBe("220 lb");
    expect(n(formatWeight(250, { ...imp, unit: "kg" }))).toBe("0.6 lb");
    expect(n(formatWeight(1200, met))).toBe("1.2 kg");
  });

  it("lengths: inches below 3 ft, then feet", () => {
    expect(n(formatLength(30, imp))).toBe("12 in");
    expect(n(formatLength(5, imp))).toBe("2 in");
    expect(n(formatLength(2.5, imp))).toBe("1 in");
    expect(n(formatLength(120, imp))).toBe("3.9 ft");
    expect(n(formatLength(30, met))).toBe("30 cm");
    expect(n(formatLength(50_000, met))).toBe("500 m");
    expect(n(formatDimensions(120, 240, imp))).toBe("3.9 × 7.9 ft");
    expect(n(formatDimensions(120, 240, { ...met, locale: "de" }))).toBe("1,2 × 2,4 m");
  });

  it("temperatures, areas, volumes and speeds", () => {
    expect(n(formatTemperature(2, imp))).toBe("36°F");
    expect(n(formatTemperature(-6, { ...imp, locale: "de" }))).toBe("21 °F");
    expect(n(formatTemperature(-20, { ...imp, locale: "de" }))).toBe("\u22124 °F");
    expect(n(formatTemperature(2, { ...met, locale: "de" }))).toBe("2 °C");
    // A difference has no +32 offset.
    expect(n(formatTemperatureDelta(2, { ...imp, locale: "de" }))).toBe("4 °F");
    expect(n(formatArea(13.5, imp))).toBe("145 sq ft");
    expect(n(formatArea(13.5, { ...imp, locale: "de" }))).toBe("145 ft²");
    expect(n(formatArea(13.5, { ...met, locale: "de" }))).toBe("13,5 m²");
    expect(n(formatVolume(10, imp))).toBe("2.6 US gal");
    expect(n(formatVolume(2, { ...imp, locale: "de" }))).toBe("0,53 gal");
    expect(n(formatSpeed(20, imp))).toBe("12 mph");
    expect(n(formatSpeed(20, { ...met, locale: "de" }))).toBe("20 km/h");
  });

  it("ranges and rates write the unit once", () => {
    expect(n(formatRange("c", 1, 4, { ...met, locale: "de" }))).toBe("1–4 °C");
    expect(n(formatRange("c", 1, 4, imp))).toBe("34–39 °F");
    expect(n(formatRange("g", 50, 100, { ...met, locale: "de", perArea: true }))).toBe("50–100 g/m²");
    expect(n(formatRange("g", 50, 100, { ...imp, perArea: true }))).toBe("0.16–0.33 oz/sq ft");
  });

  it("createFormatter binds unit system and currency", () => {
    const us = createFormatter("en", { unitSystem: "imperial", currency: "USD" });
    expect(n(us.formatWeight(1200))).toBe("2.6 lb");
    expect(n(us.formatCurrency(12.5))).toBe("$12.50");
    expect(us.unitSymbol("kg")).toBe("lb");
    // €12/kg stays the stored price; shown per pound.
    expect(n(us.formatPricePer("kg", 12))).toBe("$5.44/lb");
    expect(us.pricePerFromDisplay("kg", us.pricePerToDisplay("kg", 12))).toBeCloseTo(12, 10);
    const de = createFormatter("de", { currency: "CHF" });
    expect(n(de.formatCurrency(12.5))).toBe("12,50 CHF");
    expect(de.unitSystem).toBe("metric");
    expect(n(de.formatPricePer("kg", 12))).toBe("12,00 CHF/kg");
  });
});

describe("store migration to v5", () => {
  it("gives existing users metric and euros, never the device region", () => {
    const old = { gardens: [], locale: "en", gridCellSizeCm: 30 };
    const migrated = migratePersistedState(old, 4);
    expect(migrated.unitSystem).toBe("metric");
    expect(migrated.currency).toBe("EUR");
    expect(migrated.gridCellSizeCm).toBe(30);
  });

  it("keeps values that are already there", () => {
    const migrated = migratePersistedState({ gardens: [], unitSystem: "imperial", currency: "USD" }, 4);
    expect(migrated.unitSystem).toBe("imperial");
    expect(migrated.currency).toBe("USD");
  });

  it("runs the older steps too", () => {
    const migrated = migratePersistedState({ gardens: [{ id: "g", name: "G", beds: [{ id: "b", cells: [] }] }] }, 1);
    expect(migrated.gardens[0].beds[0].environmentType).toBe("outdoor_bed");
    expect(migrated.unitSystem).toBe("metric");
  });
});

describe("new bed defaults", () => {
  it.each([
    { locale: "en-GB", grid: 30, dimensions: "1.2 × 2.4 m" },
    { locale: "en-US", grid: 30.48, dimensions: "4 × 8 ft" },
  ])("saves the expected dimensions on a fresh $locale install", ({ locale, grid, dimensions }) => {
    const languages = vi.spyOn(navigator, "languages", "get").mockReturnValue([locale]);
    try {
      const store = createStore<SettingsSlice>()(createSettingsSlice);
      const { gridCellSizeCm, unitSystem, setUnitSystem } = store.getState();
      const draft = bedToDraft(undefined, gridCellSizeCm, unitSystem);
      const bed = draftToBed(draft, gridCellSizeCm);
      expect(gridCellSizeCm).toBe(grid);
      expect([bed.width, bed.height]).toEqual([4, 8]);
      expect(n(formatDimensions(bed.width * grid, bed.height * grid, { locale: "en", unitSystem }))).toBe(dimensions);

      setUnitSystem(unitSystem === "imperial" ? "metric" : "imperial");
      expect(store.getState().gridCellSizeCm).toBe(grid);
    } finally {
      languages.mockRestore();
    }
  });

  it("uses the legacy grid for saved data without a size and keeps explicit sizes", () => {
    const current = { ...useStore.getInitialState(), gridCellSizeCm: 30.48 };
    const merge = useStore.persist.getOptions().merge;
    expect(merge?.(undefined, current).gridCellSizeCm).toBe(30.48);
    expect(merge?.({}, current).gridCellSizeCm).toBe(30);
    expect(merge?.({ gridCellSizeCm: 45 }, current).gridCellSizeCm).toBe(45);
  });
});
