import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import i18next from "i18next";
import type { Bed, SiteObject } from "@/types/garden";
import { createFormatter } from "@/lib/format";
import { readingOrder, siteCtx, siteKindLabel, siteObjectLabel, siteObjectName } from "@/lib/site";
import { niceScaleLengthCm } from "@/components/site/ScaleBar";
import { bucketScale, cellDetail, zoomBucket } from "@/components/site/renderProbe";
import { isFullBleed } from "@/components/layout/navigation";

/** Pure helpers of the map page (docs/design/property-map.md §4, §6.4, §8). */

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const t = i18n.t.bind(i18n);
const metric = createFormatter("en", { unitSystem: "metric", currency: "EUR" });
const imperial = createFormatter("en", { unitSystem: "imperial", currency: "USD" });

const STAMP = "2026-01-01T00:00:00.000Z";
const bed: Bed = { id: "b1", name: "Tomatoes", x: 0, y: 0, width: 4, height: 8, cells: [{ cellX: 0, cellY: 0, plantId: "tomato" }], plantings: [] } as unknown as Bed;
const ctx = siteCtx({ beds: [bed] }, 30);
const placed: SiteObject = { id: "so-bed-b1", kind: "bed", bedId: "b1", x: 0, y: 0, rotationDeg: 0, z: 10, updatedAt: STAMP };
const tree: SiteObject = { id: "t", kind: "tree", x: 500, y: 300, diameterCm: 400, rotationDeg: 30, z: 30, updatedAt: STAMP, plantId: "apple", locked: true };

describe("siteObjectLabel", () => {
  it("a bed: name, kind, size, plant count, status, rotation", () => {
    const label = siteObjectLabel({ ...placed, rotationDeg: 15 }, ctx, metric, t, { status: { harvest: ["tomato"], tasks: 2, frost: [] }, plantName: () => "Tomato" });
    expect(label).toBe(["Tomatoes", "Bed", metric.formatDimensions(120, 240), "1 plant", "ready to harvest: Tomato", "2 tasks due", "rotated 15°"].join(" · "));
  });

  it("another kind: kind with plant, size, position, rotation, locked — in the user's units", () => {
    const label = siteObjectLabel(tree, ctx, imperial, t, { plantName: () => "Apple" });
    expect(label).toContain("Tree · Apple");
    expect(label).toContain(`${imperial.formatLength(500)} from the left, ${imperial.formatLength(300)} from the top`);
    expect(label).toContain("rotated 30°");
    expect(label.endsWith("locked")).toBe(true);
  });

  it("an orphan placement has no name", () => {
    expect(siteObjectLabel({ ...placed, bedId: "gone" }, ctx, metric, t)).toBe("");
  });

  it("names: a bed by its name, a label by its text, others by kind", () => {
    expect(siteObjectName(placed, ctx, t)).toBe("Tomatoes");
    expect(siteObjectName({ id: "l", kind: "label", x: 0, y: 0, text: "Gate", rotationDeg: 0, z: 1, updatedAt: STAMP }, ctx, t)).toBe("Gate");
    expect(siteKindLabel({ id: "w", kind: "water", x: 0, y: 0, waterKind: "rain_barrel", rotationDeg: 0, z: 1, updatedAt: STAMP }, t)).toBe("Water source · Rain barrel");
  });
});

describe("readingOrder", () => {
  it("top to bottom, then left to right; orphans skipped", () => {
    const a: SiteObject = { id: "a", kind: "pot", x: 500, y: 100, diameterCm: 40, rotationDeg: 0, z: 1, updatedAt: STAMP };
    const b: SiteObject = { ...a, id: "b", x: 100, y: 100 };
    const c: SiteObject = { ...a, id: "c", x: 100, y: 900 };
    expect(readingOrder([c, a, b, { ...placed, bedId: "gone", id: "o" }], ctx).map((o) => o.id)).toEqual(["b", "a", "c"]);
  });
});

describe("scale bar", () => {
  it("picks 1, 2 or 5 × 10ⁿ of the unit spanning 60–140 px", () => {
    for (const s of [0.05, 0.3, 1, 3.7]) {
      for (const imp of [false, true]) {
        const cm = niceScaleLengthCm(s, imp);
        const unit = imp ? 30.48 : 100;
        const mantissa = (cm / unit) / 10 ** Math.floor(Math.log10(cm / unit) + 1e-9);
        expect([1, 2, 5]).toContainEqual(Math.round(mantissa));
        expect(cm * s).toBeGreaterThanOrEqual(60);
        expect(cm * s).toBeLessThanOrEqual(140);
      }
    }
  });
});

describe("level of detail", () => {
  it("zoom buckets are half octaves; small zooms stay in one bucket", () => {
    expect(zoomBucket(1)).toBe(0);
    expect(zoomBucket(1.1)).toBe(zoomBucket(1));
    expect(zoomBucket(2)).toBe(2);
    expect(bucketScale(zoomBucket(2))).toBe(2);
  });

  it("crops: icons from 18 px per cell, dots from 5 px, soil below", () => {
    expect(cellDetail(18)).toBe("icon");
    expect(cellDetail(17.9)).toBe("dot");
    expect(cellDetail(5)).toBe("dot");
    expect(cellDetail(4.9)).toBe("soil");
  });
});

describe("full-bleed routes", () => {
  it("/map (with or without a trailing slash) and nothing else", () => {
    expect(isFullBleed("/map")).toBe(true);
    expect(isFullBleed("/map/")).toBe(true);
    expect(isFullBleed("/planner")).toBe(false);
    expect(isFullBleed("/")).toBe(false);
  });
});
