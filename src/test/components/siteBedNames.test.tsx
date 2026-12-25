import { describe, it, expect, beforeEach } from "vitest";
import { render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { useStore } from "@/store";
import type { SiteObject } from "@/types/site";
import { mapBedName, MAP_NAME_MIN_PX } from "@/lib/site";
import { SiteObjectShape } from "@/components/site/SiteObjectShape";
import { zoomBucket, bucketScale } from "@/components/site/renderProbe";
import { GardenMap } from "@/components/dashboard/GardenMap";
import { i18n, seedGarden, stubBrowser } from "./siteTestUtils";

/**
 * Bed names on the property map (docs/design/property-map.md §18 Follow-ups):
 * small beds keep a short name down to MAP_NAME_MIN_PX on screen, cut to the
 * bed's width with an ellipsis; the dashboard draws each name once.
 */

beforeEach(() => stubBrowser());

describe("mapBedName", () => {
  it("keeps a name that fits, cuts a long one with an ellipsis, drops it on tiny beds", () => {
    expect(mapBedName("Roots", 60)).toBe("Roots");
    expect(mapBedName("Hochbeet Süd-West", 30)).toBe("Hochb…");
    expect(mapBedName("Hochbeet Süd-West", MAP_NAME_MIN_PX - 1)).toBeNull();
    expect(mapBedName("   ", 200)).toBeNull();
  });

  it("cuts between graphemes, never inside an emoji", () => {
    const cut = mapBedName("👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧", 30)!;
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.replace("…", "")).toMatch(/^(👨‍👩‍👧)+$/u);
  });
});

/** The text under the bed when the map shows `pxPerCm` (a bed of 4 cells × 30 cm = 120 cm). */
function nameAt(pxPerCm: number): string | null {
  const { b1 } = seedGarden();
  const g = useStore.getState().gardens[0];
  const bed = g.beds.find((b) => b.id === b1)!;
  useStore.getState().updateBed(g.id, b1, { name: "Tomatoes and peppers" });
  const o = g.site!.objects.find((x) => x.kind === "bed" && x.bedId === b1) as SiteObject;
  const { container, unmount } = render(
    <svg>
      <SiteObjectShape object={o} bed={{ ...bed, name: "Tomatoes and peppers" }} cellCm={30} zoom={zoomBucket(pxPerCm)} plantMap={new Map()} idPrefix="t-" interactive />
    </svg>,
  );
  const text = container.querySelector("text")?.textContent ?? null;
  unmount();
  return text;
}

describe("SiteObjectShape bed name", () => {
  it("shows the whole name on a wide bed", () => {
    // 120 cm at 2 px/cm = 240 px.
    expect(nameAt(2)).toBe("Tomatoes and peppers");
  });

  it("shows a short name on a bed below 44 px", () => {
    // 120 cm at 0.25 px/cm = 30 px: was nameless.
    const px = 120 * bucketScale(zoomBucket(0.25));
    expect(px).toBeLessThan(44);
    expect(nameAt(0.25)).toBe("Tomat…");
  });

  it("shows no name once the bed is tiny", () => {
    expect(nameAt(0.125)).toBeNull();
  });
});

describe("dashboard overview", () => {
  it("draws each bed name once (the overview places its own names)", () => {
    seedGarden();
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <GardenMap garden={useStore.getState().gardens[0]} now={new Date(2026, 5, 10, 12)} harvestReady={[]} frost={null} />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const overview = document.querySelector("[data-site-overview]")!;
    const texts = [...overview.querySelectorAll("text")].map((t) => t.textContent);
    expect(texts.filter((t) => t?.startsWith("Tomat"))).toHaveLength(1);
    expect(texts.filter((t) => t?.startsWith("Root"))).toHaveLength(1);
  });
});
