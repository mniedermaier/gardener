import { describe, it, expect, beforeEach, vi } from "vitest";
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { UnitInput } from "@/components/ui/UnitInput";
import { RegionalSettings } from "@/components/settings/RegionalSettings";
import type { MetricUnit } from "@/lib/units";
import { BoundedUnitInput } from "@/components/settings/BoundedUnitInput";
import { formatProductValueHint, ProductDialog } from "@/components/livestock/shared";
import { createFormatter } from "@/lib/format";
import { ToastProvider } from "@/components/ui/Toast";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";

const plain = (s: string | null) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

/** A form that keeps the stored (metric) value, as the dialogs do. */
function Harness({ initial = null, unit = "cm", units }: { initial?: number | null; unit?: MetricUnit; units?: MetricUnit[] }) {
  const [value, setValue] = useState<number | null>(initial);
  const [u, setU] = useState<MetricUnit>(unit);
  return (
    <>
      <UnitInput label="Abstand" unit={u} value={value} onValueChange={setValue} units={units} onUnitChange={units ? setU : undefined} unitLabel="Einheit" />
      <output data-testid="stored">{value === null ? "empty" : String(value)}</output>
      <output data-testid="unit">{u}</output>
    </>
  );
}

function WeightShown() {
  const { formatWeight } = useFormat();
  return <p data-testid="weight">{formatWeight(1200)}</p>;
}

beforeEach(() => {
  useStore.setState({ unitSystem: "metric", currency: "EUR" });
});

describe("UnitInput", () => {
  it("round-trips imperial input: 12 in is stored as 30.48 cm and shown as 12 in", async () => {
    useStore.setState({ unitSystem: "imperial" });
    const { unmount } = render(<Harness />);
    const field = screen.getByLabelText("Abstand (in)");
    await userEvent.type(field, "12");
    expect(Number(screen.getByTestId("stored").textContent)).toBeCloseTo(30.48, 10);
    unmount();

    // Opened again with the stored value: the field shows 12 in, not 12.0000001.
    render(<Harness initial={30.48} />);
    expect(screen.getByLabelText("Abstand (in)")).toHaveValue("12");
  });

  it("stores metric input unchanged and accepts the decimal comma", async () => {
    render(<Harness unit="kg" />);
    const field = screen.getByLabelText("Abstand (kg)");
    await userEvent.type(field, "1,5");
    expect(screen.getByTestId("stored")).toHaveTextContent("1.5");
    expect(field).toHaveValue("1,5");
    await userEvent.clear(field);
    expect(screen.getByTestId("stored")).toHaveTextContent("empty");
  });

  it("reports NaN for text that is no number", async () => {
    render(<Harness />);
    await userEvent.type(screen.getByLabelText("Abstand (cm)"), "abc");
    expect(screen.getByTestId("stored")).toHaveTextContent("NaN");
  });

  it("rewrites the shown value when the unit system changes", async () => {
    render(<Harness initial={30} />);
    expect(screen.getByLabelText("Abstand (cm)")).toHaveValue("30");
    useStore.setState({ unitSystem: "imperial" });
    expect(await screen.findByLabelText("Abstand (in)")).toHaveValue("11,8");
    // Nothing typed, nothing stored: the metric value is untouched.
    expect(screen.getByTestId("stored")).toHaveTextContent("30");
  });

  it("re-reads the typed number when the unit toggle changes (type 250, pick g)", async () => {
    useStore.setState({ unitSystem: "imperial" });
    render(<Harness unit="kg" units={["g", "kg"]} />);
    await userEvent.type(screen.getByLabelText("Abstand (lb)"), "2");
    expect(Number(screen.getByTestId("stored").textContent)).toBeCloseTo(0.90718474, 6);
    await userEvent.click(screen.getByRole("radio", { name: "oz" }));
    expect(screen.getByTestId("unit")).toHaveTextContent("g");
    expect(screen.getByLabelText("Abstand (oz)")).toHaveValue("2");
    expect(Number(screen.getByTestId("stored").textContent)).toBeCloseTo(56.699, 2);
  });
});

describe("Settings › Units", () => {
  it("switches displayed weights between kg and lb", async () => {
    render(<><RegionalSettings /><WeightShown /></>);
    expect(plain(screen.getByTestId("weight").textContent)).toBe("1,2 kg");
    await userEvent.click(screen.getByRole("radio", { name: "settings.unitSystems.imperial" }));
    expect(useStore.getState().unitSystem).toBe("imperial");
    expect(plain(screen.getByTestId("weight").textContent)).toBe("2,6 lb");
    await userEvent.click(screen.getByRole("radio", { name: "settings.unitSystems.metric" }));
    expect(plain(screen.getByTestId("weight").textContent)).toBe("1,2 kg");
  });

  it("stores the chosen currency", async () => {
    render(<RegionalSettings />);
    await userEvent.selectOptions(screen.getByLabelText("settings.currency"), "SEK");
    expect(useStore.getState().currency).toBe("SEK");
  });
});

describe("UnitInput › price and untouched fields", () => {
  it("price mode converts per lb to the stored price per kg", async () => {
    useStore.setState({ unitSystem: "imperial", currency: "USD" });
    function PriceHarness() {
      const [v, setV] = useState<number | null>(null);
      return (<><UnitInput price label="Honig" unit="kg" value={v} onValueChange={setV} /><output data-testid="price">{String(v)}</output></>);
    }
    render(<PriceHarness />);
    const field = screen.getByLabelText(/^Honig \(.*\/lb\)$/);
    expect(field).toBeInTheDocument();
    expect(screen.getByLabelText("Honig ($/lb)")).toBe(field);
    await userEvent.type(field, "5.44");
    expect(Number(screen.getByTestId("price").textContent)).toBeCloseTo(11.99, 2);
  });

  it("an untouched imperial field keeps its exact stored value when another field is edited and saved", async () => {
    useStore.setState({ unitSystem: "imperial" });
    const saved: Array<{ min: number | null; max: number | null }> = [];
    function Form() {
      const [min, setMin] = useState<number | null>(5);
      const [max, setMax] = useState<number | null>(35);
      return (
        <>
          <UnitInput label="Min" unit="c" signed value={min} onValueChange={setMin} />
          <UnitInput label="Max" unit="c" signed value={max} onValueChange={setMax} />
          <button type="button" onClick={() => saved.push({ min, max })}>save</button>
        </>
      );
    }
    render(<Form />);
    expect(screen.getByLabelText("Min (°F)")).toHaveValue("41");
    const maxField = screen.getByLabelText("Max (°F)");
    await userEvent.clear(maxField);
    await userEvent.type(maxField, "100");
    await userEvent.click(screen.getByRole("button", { name: "save" }));
    expect(saved[0].min).toBe(5);
    expect(saved[0].max).toBeCloseTo(37.778, 3);
  });
});

describe("Settings › bounded fields", () => {
  const i18n = i18next.createInstance();
  void i18n.init({ lng: "de", resources: { de: { translation: { settings: { outOfRange: "Erlaubt: {{range}}." } } } }, interpolation: { escapeValue: false } });
  function Bounded({ unit, min, max, initial }: { unit: MetricUnit; min: number; max: number; initial: number }) {
    return <I18nextProvider i18n={i18n}><BoundedInner unit={unit} min={min} max={max} initial={initial} /></I18nextProvider>;
  }
  function BoundedInner({ unit, min, max, initial }: { unit: MetricUnit; min: number; max: number; initial: number }) {
    const [v, setV] = useState(initial);
    return (<><BoundedUnitInput label="Feld" unit={unit} signed min={min} max={max} value={v} onSave={setV} /><output data-testid="saved">{String(v)}</output></>);
  }

  it("does not save out-of-range input and names the range in the user's unit", async () => {
    useStore.setState({ unitSystem: "imperial" });
    render(<Bounded unit="cm" min={10} max={100} initial={30} />);
    const field = screen.getByLabelText("Feld (in)");
    await userEvent.clear(field);
    await userEvent.type(field, "2");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(/Erlaubt: 4–39\sin/);
    expect(screen.getByTestId("saved")).toHaveTextContent("30");
    await userEvent.type(field, "0");
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(Number(screen.getByTestId("saved").textContent)).toBeCloseTo(50.8, 6);
  });

  it("shows the temperature range in °C in metric", async () => {
    render(<Bounded unit="c" min={-5} max={10} initial={2} />);
    const field = screen.getByLabelText("Feld (°C)");
    await userEvent.clear(field);
    expect(field).toHaveAttribute("aria-invalid", "true");
    await userEvent.type(field, "20");
    expect(field).toHaveAccessibleDescription(/\u22125–10\s°C/);
    expect(screen.getByTestId("saved")).toHaveTextContent("2");
  });
});

describe("livestock value hint", () => {
  it("shows the quantity and price per matching unit", async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: { livestock: { valueHint: "{{amount}} × {{price}}", eggCount_other: "{{n}} eggs" } } } } });
    const imperial = createFormatter("en", { unitSystem: "imperial", currency: "USD" });
    const metric = createFormatter("en", { unitSystem: "metric", currency: "USD" });

    expect(plain(formatProductValueHint("milk", 3.785411784, 1.4, imperial, i18n.t))).toBe("1 US gal × $5.30/US gal");
    expect(plain(formatProductValueHint("honey", 0.226796185, 12, imperial, i18n.t))).toBe("0.5 lb × $5.44/lb");
    expect(plain(formatProductValueHint("milk", 3, 1.4, metric, i18n.t))).toBe("3 l × $1.40/l");
    expect(plain(formatProductValueHint("eggs", 4, 0.35, imperial, i18n.t))).toBe("4 eggs × $0.35");
  });
});

describe("ProductDialog", () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  });

  it("starts the amount empty when the product type changes between kg and litres", async () => {
    useStore.setState({ animals: [{ id: "a1", type: "goat", name: "Heidi", count: 1, acquiredDate: "2026-01-01" }] as never, animalProducts: [] });
    render(<ToastProvider><ProductDialog open onClose={() => {}} /></ToastProvider>);
    const milk = await screen.findByLabelText("livestock.quantity (l)");
    await userEvent.type(milk, "2");
    await userEvent.click(screen.getByRole("radio", { name: "livestock.products.meat" }));
    expect(screen.getByLabelText("livestock.quantity (kg)")).toHaveValue("");
    await userEvent.click(screen.getByRole("radio", { name: "livestock.products.milk" }));
    expect(screen.getByLabelText("livestock.quantity (l)")).toHaveValue("");
  });
});
