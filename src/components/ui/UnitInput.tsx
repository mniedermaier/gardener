import { useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "@/hooks/useFormat";
import { fromDisplay, toDisplay, type MetricUnit } from "@/lib/units";
import { Input } from "./Input";
import { SegmentedControl } from "./SegmentedControl";

type InputProps = Omit<ComponentProps<typeof Input>, "value" | "onChange" | "type" | "inputMode" | "placeholder">;

interface UnitInputProps extends InputProps {
  /** Unit the value is stored in; the field shows and accepts its counterpart in the user's system (cm → in, kg → lb, °C → °F …). */
  unit: MetricUnit;
  /** Stored (metric) value; null or NaN shows an empty field. */
  value: number | null | undefined;
  /** Metric value of what was typed: null for an empty field, NaN when it does not parse. Never rounded (12 in → 30.48 cm). */
  onValueChange: (metric: number | null) => void;
  /** Example for the placeholder ("z. B. 1,5"), metric, or one example per system. */
  example?: number | { metric: number; imperial: number };
  /** Decimals the field shows for a stored value (default by unit). */
  decimals?: number;
  /** Inline unit toggle beside the field (harvest g/kg, feed kg/g/l): the choices, as metric units. */
  units?: MetricUnit[];
  onUnitChange?: (unit: MetricUnit) => void;
  /** Accessible name of the unit toggle. */
  unitLabel?: string;
  /** Allow negative values (temperatures); otherwise a minus is not offered by the keypad. */
  signed?: boolean;
  /** A price per `unit` in the chosen currency (€/kg → $/lb): converted inversely, label "(€/kg)". */
  price?: boolean;
}

/** Default decimals of a shown value: what a user would type for that unit. */
function defaultDecimals(unit: MetricUnit, imperial: boolean): number {
  if (unit === "c" || unit === "m2" || unit === "kmh") return imperial ? 0 : 1;
  if (unit === "cm") return 1;
  return 2;
}

/** Equal values; null, undefined and NaN all mean "no number". */
function same(a: number | null | undefined, b: number | null | undefined): boolean {
  const emptyA = a === null || a === undefined || Number.isNaN(a);
  const emptyB = b === null || b === undefined || Number.isNaN(b);
  return emptyA || emptyB ? emptyA === emptyB : a === b;
}

function parse(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // The typographic minus of the formatters may come back in a paste.
  const n = Number(trimmed.replace(",", ".").replace("\u2212", "-"));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * A number field with a unit: stores metric, shows and accepts the user's unit
 * system (Settings › Units). The unit sits in the label in brackets
 * ("Beethöhe (cm)", "Bed height (in)", DESIGN_SYSTEM rule 9), so translations
 * carry no unit. With `units` the field gets an inline unit toggle; switching
 * it re-reads the typed number in the new unit (type "250", pick g → 250 g).
 */
export function UnitInput({ unit, value, onValueChange, example, decimals, units, onUnitChange, unitLabel, signed, price, label, error, wrapperClassName, ...props }: UnitInputProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const system = f.unitSystem;
  const imperial = system === "imperial";
  const show = (u: MetricUnit, metric: number) => (price ? f.pricePerToDisplay(u, metric) : toDisplay(u, metric, system));
  const store = (u: MetricUnit, shown: number) => (price ? f.pricePerFromDisplay(u, shown) : fromDisplay(u, shown, system));

  const textFor = (metric: number | null | undefined, u: MetricUnit) => {
    if (metric === null || metric === undefined || !Number.isFinite(metric)) return "";
    return new Intl.NumberFormat(f.locale, { maximumFractionDigits: decimals ?? (price ? 2 : defaultDecimals(u, imperial)), useGrouping: false }).format(show(u, metric)).replace("\u2212", "-");
  };

  const [text, setText] = useState(() => textFor(value, unit));
  // `prop`: the value last seen from the parent; `emitted`: what this field last
  // reported. A new value from outside (a reset, a record opened for editing)
  // or another unit system rewrites the text; the echo of our own report does
  // not, so "1," or "12.50" stay as typed. State adjusted during render —
  // React's pattern for this, instead of an effect.
  const [seen, setSeen] = useState<{ prop: number | null | undefined; emitted: number | null | undefined; system: string }>({ prop: value, emitted: value, system });
  if (!same(seen.prop, value) || seen.system !== system) {
    setSeen({ prop: value, emitted: seen.emitted, system });
    if (!same(value, seen.emitted) || seen.system !== system) setText(textFor(value, unit));
  }

  const emit = (nextText: string, u: MetricUnit) => {
    const shown = parse(nextText);
    const metric = shown === null || Number.isNaN(shown) ? shown : store(u, shown);
    setSeen((prev) => ({ ...prev, emitted: metric }));
    onValueChange(metric);
  };

  const exampleValue = example === undefined ? undefined
    : typeof example === "number" ? show(unit, example)
    : imperial ? example.imperial : example.metric;
  const placeholder = exampleValue === undefined ? undefined
    : price ? f.formatNumber(exampleValue, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : t("common.examplePlaceholder", { value: f.formatNumber(exampleValue, { maximumFractionDigits: Math.abs(exampleValue) >= 10 ? 0 : 1 }) });

  const field = (
    <Input
      {...props}
      label={label ? `${label} (${price ? `${f.currencySymbol}/` : ""}${f.unitSymbol(unit)})` : undefined}
      inputMode={signed ? "text" : "decimal"}
      autoComplete="off"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        emit(e.target.value, unit);
      }}
      placeholder={placeholder}
      error={error}
      wrapperClassName={units ? "min-w-0 flex-1" : wrapperClassName}
    />
  );
  if (!units || !onUnitChange) return field;

  return (
    <div className={`flex items-end gap-2 ${wrapperClassName ?? ""}`}>
      {field}
      <SegmentedControl
        inline
        className={error ? "mb-5" : ""}
        label={unitLabel ?? t("common.unit")}
        value={unit}
        onChange={(next) => {
          onUnitChange(next);
          // The number stays, its unit changes: re-read it.
          emit(text, next);
        }}
        options={units.map((u) => ({ value: u, label: f.unitSymbol(u) }))}
      />
    </div>
  );
}
