import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import type { Bed, Garden, Planting } from "@/types/garden";
import { EPOCH, withPlantings } from "@/lib/plantings";
import { HarvestLog } from "@/components/harvest/HarvestLog";
import { ToastProvider } from "@/components/ui/Toast";

/** The harvest log never offers a bedding flower (lib/season isHarvested), but keeps an existing entry for one. */

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const initialState = useStore.getState();

function garden(): Garden {
  const p = (plantId: string, key: string): Planting => ({ id: `pl-${plantId}`, plantId, cells: [key], status: "growing", plantedDate: "2026-05-20", updatedAt: EPOCH });
  const bed = withPlantings({ id: "b", name: "Border", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [] } as unknown as Bed, [p("petunia", "0-0"), p("zinnia", "1-0")]);
  return { id: "g", name: "G", season: "2026", createdAt: "2026-01-01", updatedAt: EPOCH, beds: [bed] };
}

function open(url: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <ToastProvider>
        <MemoryRouter initialEntries={[url]}><HarvestLog /></MemoryRouter>
      </ToastProvider>
    </I18nextProvider>,
  );
}

const plantField = () => within(screen.getByRole("dialog")).getByRole("combobox", { name: /^Plant/ }) as HTMLInputElement;
const offered = (query: string) => {
  fireEvent.change(plantField(), { target: { value: query } });
  return within(screen.getByRole("dialog")).queryAllByRole("option").map((o) => o.textContent ?? "");
};

describe("harvest log and bedding flowers", () => {
  beforeEach(() => {
    useStore.setState(initialState, true);
    useStore.setState({ locale: "en", unitSystem: "metric", gardens: [garden()], harvests: [] });
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  });

  it("a new entry offers the zinnia but not the petunia", () => {
    open("/harvest?add=1");
    expect(offered("Zinn").some((o) => o.includes("Zinnia"))).toBe(true);
    expect(offered("Petu").some((o) => o.includes("Petunia"))).toBe(false);
  });

  it("a deep link for a petunia opens an empty form; one for a zinnia is prefilled", () => {
    const { unmount } = open("/harvest?plant=petunia&bed=b");
    expect(plantField().value).toBe("");
    unmount();
    open("/harvest?plant=zinnia&bed=b");
    expect(plantField().value).toBe("Zinnia");
  });

  it("an existing petunia entry still opens with its plant and saves", () => {
    useStore.setState({ harvests: [{ id: "h1", gardenId: "g", bedId: "b", plantId: "petunia", date: "2026-07-01", weightGrams: 500 }] });
    open("/harvest");
    fireEvent.click(screen.getByRole("button", { name: /Petunia/ }));
    expect(plantField().value).toBe("Petunia");
    // The list keeps the entry's own plant while editing.
    expect(offered("Petu").some((o) => o.includes("Petunia"))).toBe(true);
    fireEvent.change(screen.getByLabelText(/^Weight/), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(useStore.getState().harvests[0]).toMatchObject({ plantId: "petunia", weightGrams: 300 });
  });
});
