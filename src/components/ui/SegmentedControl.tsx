import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: LucideIcon;
  /** Optional count shown after the label ("Aktiv 2"). */
  count?: number;
  /**
   * Icon only below sm (label stays for screen readers) and no share of the
   * row: a fourth "Datum …" segment then leaves room for the others.
   */
  compact?: boolean;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the group, e.g. "Filter". */
  label: string;
  /** Id of an element that describes the group (a hint below it), as its aria-describedby. */
  describedBy?: string;
  size?: "sm" | "md";
  /**
   * Stretch segments to the full width (mobile filters, dialog toggles).
   * "mobile": only below sm, hugging the content from sm on (a toolbar row
   * whose long labels must not run past a phone's edge).
   * "container": the same by the nearest `@container` instead of the window:
   * full width below @md (28rem), hugging the content from there (a toolbar
   * in a card that is phone-narrow beside a side panel on tablets).
   */
  fullWidth?: boolean | "mobile" | "container";
  /** Hug the content at every width, e.g. a unit toggle beside an input. */
  inline?: boolean;
  /** Marks the segment with the tab stop as the dialog's first field (Modal's `[data-autofocus-field]`). */
  autofocusField?: boolean;
  className?: string;
}

type Layout = "inline" | "container" | "mobile" | "full" | "md" | "sm";

/**
 * Width of the control and of its segments per layout. Full width: segments
 * share the row and may wrap to two lines (a long label such as "Anderes Datum"
 * must never push past the edge). Phones: a regular-size control spans the row
 * (a 2/3-wide control leaves a grey stub that reads as broken) but never shrinks
 * below its content, so a long one still scrolls inside its wrapper; from sm on
 * it hugs its content.
 */
const LAYOUTS: Record<Layout, { width: string; segment: string }> = {
  inline: { width: "inline-flex shrink-0", segment: "whitespace-nowrap" },
  container: { width: "flex w-full @md:inline-flex @md:w-auto @md:shrink-0", segment: "min-w-0 flex-1 text-center leading-tight @md:flex-none @md:whitespace-nowrap" },
  mobile: { width: "flex w-full sm:inline-flex sm:w-auto sm:shrink-0", segment: "min-w-0 flex-1 text-center leading-tight sm:flex-none sm:whitespace-nowrap" },
  full: { width: "flex w-full", segment: "min-w-0 flex-1 text-center leading-tight" },
  md: { width: "flex w-full min-w-max sm:inline-flex sm:w-auto", segment: "flex-1 whitespace-nowrap sm:flex-none" },
  sm: { width: "inline-flex", segment: "whitespace-nowrap" },
};

/**
 * Exclusive choice between 2–5 short options: filters, view modes, type
 * toggles in dialogs. Radio-group semantics with arrow-key navigation.
 */
export function SegmentedControl<T extends string>({ options, value, onChange, label, describedBy, size = "md", fullWidth, inline, autofocusField, className = "" }: SegmentedControlProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const onKeyDown = (e: KeyboardEvent, index: number) => {
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = (index + delta + options.length) % options.length;
    onChange(options[next].value);
    refs.current[next]?.focus();
  };

  const box = size === "sm" ? "min-h-8 px-2.5 text-xs" : "min-h-11 px-3 text-sm pointer-fine:sm:min-h-9";
  const mode: Layout = inline ? "inline" : fullWidth === "container" ? "container" : fullWidth === "mobile" ? "mobile" : fullWidth ? "full" : size === "md" ? "md" : "sm";
  const { width, segment } = LAYOUTS[mode];

  // Nothing chosen yet (a required choice that starts unset): every segment
  // looks like a white field, so the control never reads as disabled.
  const unset = !options.some((x) => x.value === value);

  return (
    <div role="radiogroup" aria-label={label} aria-describedby={describedBy} className={`${width} gap-0.5 rounded-lg bg-gray-100 p-0.5 dark:bg-white/5 ${className}`}>
      {options.map((o, i) => {
        const selected = o.value === value;
        // Nothing chosen yet: the first segment keeps the tab stop.
        const tabStop = selected || (i === 0 && !options.some((x) => x.value === value));
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={tabStop ? 0 : -1}
            data-autofocus-field={autofocusField && tabStop ? "" : undefined}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1 font-medium transition-colors ${o.compact ? "flex-none whitespace-nowrap sm:flex-1" : segment} ${box} ${
              selected
                ? "bg-white text-gray-900 shadow-xs dark:bg-gray-700 dark:text-gray-50"
                : unset
                  ? "bg-white text-gray-700 ring-1 ring-gray-200 hover:text-gray-900 dark:bg-white/10 dark:text-gray-200 dark:ring-white/10"
                  : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
            }`}
          >
            {Icon && <Icon size={14} aria-hidden="true" className="shrink-0" />}
            {o.compact ? <span className="sr-only sm:not-sr-only">{o.label}</span> : o.label}
            {o.count !== undefined && " "}
            {o.count !== undefined && (
              <span className={`tabular-nums ${selected ? "text-gray-600 dark:text-gray-300" : "text-gray-500 dark:text-gray-400"}`}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
