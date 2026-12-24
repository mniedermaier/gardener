import { useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "@/hooks/useFormat";
import { UnitInput } from "@/components/ui/UnitInput";
import type { MetricUnit } from "@/lib/units";

type Props = Omit<ComponentProps<typeof UnitInput>, "onValueChange" | "error" | "value"> & {
  unit: MetricUnit;
  value: number;
  /** Allowed range, metric. */
  min: number;
  max: number;
  /** Called only with a value inside the range. */
  onSave: (metric: number) => void;
};

/**
 * A setting that saves on every valid keystroke. Anything outside the range
 * (or no number) is not saved and the field says so, with the range in the
 * user's unit ("Erlaubt: 4–39 in"); the last valid value stays in effect.
 */
export function BoundedUnitInput({ unit, value, min, max, onSave, ...props }: Props) {
  const { t } = useTranslation();
  const { formatRange } = useFormat();
  // What was last typed, while it is not saved; a new value from outside (a preset) clears it.
  const [pending, setPending] = useState<{ typed: number | null; for: number } | null>(null);
  if (pending && pending.for !== value) setPending(null);

  const error = pending ? t("settings.outOfRange", { range: formatRange(unit, min, max, { maximumFractionDigits: unit === "c" ? 0 : undefined }) }) : undefined;

  return (
    <UnitInput
      {...props}
      unit={unit}
      value={value}
      error={error}
      onValueChange={(metric) => {
        if (metric !== null && Number.isFinite(metric) && metric >= min && metric <= max) {
          setPending(null);
          onSave(metric);
        } else {
          setPending({ typed: metric, for: value });
        }
      }}
    />
  );
}
