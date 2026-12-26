import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Minus, MoveHorizontal, MoveVertical, Plus, RotateCw, Scissors, Square } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { PlantingUpdate } from "@/store/gardenSlice";
import type { Bed, CellKey, Planting, RowDirection } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useFormat } from "@/hooks/useFormat";
import { bedCellCm, defaultPlants, GRID_LIMITS, isRowDirection, plantsInPlanting, rowShape } from "@/lib/plantCounts";
import { FREE_PLANTING_KEYS, boundingRect, isRectangle, rectKeys, rectRefusal, rotateRect, shiftKeys, shiftRefusal, takenKeys, type FreeEditRefusal, type Rect } from "@/lib/freeBeds";
import { UnitInput } from "@/components/ui/UnitInput";
import { Input } from "@/components/ui/Input";
import { IconButton } from "@/components/ui/IconButton";
import { Button } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LABEL_CLASS } from "@/components/ui/Field";
import type { FreeEditResult } from "./FreeBedCanvas";

interface Props {
  /** The stored bed (the planting and its count). */
  bed: Bed;
  /** The bed as shown (Now, or the month view): what the planting must not cover. */
  shownBed: Bed;
  planting: Planting;
  plant: Plant;
  /** Writes the new keys; `turned` for a rotation by 90°, which turns a row with them. */
  onKeys: (keys: CellKey[], turned?: boolean) => FreeEditResult;
  onSplit: () => void;
  /** Plants and arrangement: written by the planner as one undo step each, like a move (#125). */
  onUpdate: (updates: Pick<PlantingUpdate, "count" | "rowDirection">) => void;
  /** An intercrop (design intercropping §8.2): it shares ground on purpose, so only paths are in its way. */
  intercrop?: boolean;
}

/** Plants per station at most (design §7.3). */
const PER_STATION_MAX = 10;

type Box = { x: number | null; y: number | null; w: number | null; h: number | null };

/** A whole number ≥ 1 from a field, or null. */
function parseWhole(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= 1 ? n : null;
}

/** − field + : a whole number between 1 and `max`, written at once when valid. */
function Stepper({ label, value, max, onChange, hint, lessLabel, moreLabel }: {
  label: string; value: number; max: number; onChange: (n: number) => void; hint?: string; lessLabel: string; moreLabel: string;
}) {
  const { t } = useTranslation();
  const { formatNumber } = useFormat();
  const id = useId();
  const hintId = useId();
  const errorId = useId();
  const [text, setText] = useState(String(value));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(String(value));
  }
  const typed = parseWhole(text);
  const invalid = text.trim() !== "" && (typed === null || typed > max);
  const set = (n: number) => onChange(Math.min(max, Math.max(1, n)));
  return (
    <div>
      <label htmlFor={id} className={LABEL_CLASS}>{label}</label>
      <div className="flex items-center gap-2">
        <IconButton icon={Minus} label={lessLabel} onClick={() => set(value - 1)} disabled={value <= 1} className="border border-gray-200 dark:border-white/10" />
        <Input
          id={id}
          wrapperClassName="min-w-0 flex-1"
          className={`text-center tabular-nums ${invalid ? "border-danger! focus:border-danger! focus:ring-danger/30!" : ""}`}
          inputMode="numeric"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const n = parseWhole(e.target.value);
            if (n !== null && n <= max && n !== value) onChange(n);
          }}
          aria-invalid={invalid || undefined}
          aria-describedby={[invalid ? errorId : "", hint ? hintId : ""].filter(Boolean).join(" ") || undefined}
        />
        <IconButton icon={Plus} label={moreLabel} onClick={() => set(value + 1)} disabled={value >= max} className="border border-gray-200 dark:border-white/10" />
      </div>
      {invalid && <p id={errorId} className="mt-1 text-xs font-medium text-danger">{t("planner.countRange", { max: formatNumber(max) })}</p>}
      {hint && <p id={hintId} className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</p>}
    </div>
  );
}

/**
 * The free-bed part of the inspector (design plant-counts §7.3): position and
 * size in cm ("From left", "From top", "Width", "Length" — on a phone the main
 * way to size a planting), Rotate, "Split into rectangles" for plantings of
 * another shape, the arrangement (an area, or one row along the width or the
 * length: then only its length counts), and the plants: the total with − / + and the stations at the
 * crop's spacing as the hint, and "Plants per station" (1–10), which writes
 * stations × k. Position and size are written when a field is left or Enter
 * is pressed, snapped to the bed's grid; a value that does not fit keeps the
 * planting where it is and says why.
 */
export function FreePlantingEditor({ bed, shownBed, planting, plant, onKeys, onSplit, onUpdate, intercrop = false }: Props) {
  const { t } = useTranslation();
  const { formatLength, formatNumber } = useFormat();
  const { gridCellSizeCm } = useStore(useShallow((s) => ({ gridCellSizeCm: s.gridCellSizeCm })));
  const cm = bedCellCm(bed, gridCellSizeCm);
  const errorId = useId();
  const rowHintId = useId();
  const rect = isRectangle(planting.cells) ? boundingRect(planting.cells) : null;
  const box = boundingRect(planting.cells)!;

  // Drafts in cm, re-read when the planting changes elsewhere (canvas, keyboard, undo).
  const fromRect = (r: Rect): Box => ({ x: r.x * cm, y: r.y * cm, w: r.w * cm, h: r.h * cm });
  const sig = `${box.x},${box.y},${box.w},${box.h}`;
  const [draft, setDraft] = useState<Box>(() => fromRect(box));
  const [seen, setSeen] = useState(sig);
  const [error, setError] = useState<string | null>(null);
  if (seen !== sig) {
    setSeen(sig);
    setDraft(fromRect(box));
    setError(null);
  }

  const refusalText = (r: FreeEditRefusal) => t(`planner.free.refused.${r}`, { cells: formatNumber(FREE_PLANTING_KEYS) });
  const taken = () => {
    const set = intercrop ? new Set<CellKey>(shownBed.paths ?? []) : takenKeys(shownBed, shownBed.cells);
    for (const k of planting.cells) set.delete(k);
    return set;
  };
  const apply = () => {
    const cell = (v: number | null) => (v === null || !Number.isFinite(v) ? NaN : Math.round(v / cm));
    const next: Rect = { x: cell(draft.x), y: cell(draft.y), w: cell(draft.w), h: cell(draft.h) };
    // A planting of another shape only moves: its size fields are read only.
    if (!rect) { next.w = box.w; next.h = box.h; }
    if (next.x === box.x && next.y === box.y && next.w === box.w && next.h === box.h) {
      setDraft(fromRect(box));
      setError(null);
      return;
    }
    if (![next.x, next.y, next.w, next.h].every(Number.isFinite) || next.w < 1 || next.h < 1) {
      setError(refusalText("invalid"));
      return;
    }
    // A rectangle takes the new box; another shape keeps its form and jumps to the new position.
    const dx = next.x - box.x;
    const dy = next.y - box.y;
    const refusal = rect ? rectRefusal(bed, taken(), next) : shiftRefusal(bed, taken(), planting.cells, dx, dy);
    if (refusal) { setError(refusalText(refusal)); return; }
    const keys = rect ? rectKeys(next) : shiftKeys(planting.cells, dx, dy);
    const result = onKeys(keys);
    setError(result.ok ? null : refusalText(result.refusal));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply();
  };
  const rotate = () => {
    if (!rect) return;
    const turned = rotateRect(bed, taken(), rect);
    if ("refusal" in turned) { setError(refusalText(turned.refusal)); return; }
    const result = onKeys(rectKeys(turned.rect), true);
    setError(result.ok ? null : refusalText(result.refusal));
  };

  const total = plantsInPlanting(planting, plant, bed, gridCellSizeCm);
  const stations = defaultPlants(planting, plant, cm);
  const perStation = total / stations;
  const writeTotal = (n: number) => onUpdate({ count: n });
  const field = (key: keyof Box, label: string, readOnly = false) => (
    <UnitInput
      label={label}
      unit="cm"
      decimals={1}
      value={draft[key]}
      onValueChange={(v) => setDraft((d) => ({ ...d, [key]: v }))}
      onBlur={apply}
      readOnly={readOnly}
      aria-describedby={error ? errorId : undefined}
      aria-invalid={error ? true : undefined}
    />
  );

  return (
    <div className="space-y-3" data-free-editor>
      <form onSubmit={submit} className="space-y-2" aria-label={t("planner.free.positionTitle")}>
        <div className="grid grid-cols-2 gap-x-3 gap-y-2">
          {field("x", t("planner.free.fromLeft"))}
          {field("y", t("planner.free.fromTop"))}
          {field("w", t("planner.width"), !rect)}
          {field("h", t("planner.length"), !rect)}
        </div>
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        <p id={errorId} aria-live="polite" className="text-xs font-medium text-danger empty:hidden">{error}</p>
        <p className="text-xs text-gray-500 dark:text-gray-400">{t("planner.free.snapHint", { size: formatLength(cm) })}</p>
        <div className="flex flex-wrap gap-2">
          {rect ? (
            <Button size="sm" variant="secondary" onClick={rotate} disabled={rect.w === rect.h} title={t("planner.free.rotateKey")}>
              <RotateCw size={16} aria-hidden="true" />
              {t("planner.free.rotate")}
            </Button>
          ) : (
            <>
              <p className="w-full text-xs text-gray-600 dark:text-gray-300">{t("planner.free.notRectHint")}</p>
              <Button size="sm" variant="secondary" onClick={onSplit}>
                <Scissors size={16} aria-hidden="true" />
                {t("planner.free.split")}
              </Button>
            </>
          )}
        </div>
      </form>
      {(rect || isRowDirection(planting.rowDirection)) && (
        <div>
          <span className={LABEL_CLASS} aria-hidden="true">{t("planner.free.arrangement")}</span>
          {/* A row of another shape (after a sync) counts by area: only "Area" and its own direction are offered, so it can be cleared. */}
          <SegmentedControl<RowDirection | "area">
            fullWidth
            label={t("planner.free.arrangement")}
            describedBy={rect ? undefined : rowHintId}
            value={isRowDirection(planting.rowDirection) ? planting.rowDirection : "area"}
            onChange={(v) => onUpdate({ rowDirection: v === "area" ? undefined : v })}
            options={[
              { value: "area" as const, label: t("planner.free.area"), icon: Square },
              { value: "x" as const, label: t("planner.free.rowAcross"), icon: MoveHorizontal },
              { value: "y" as const, label: t("planner.free.rowDown"), icon: MoveVertical },
            ].filter((o) => rect || o.value === "area" || o.value === planting.rowDirection)}
          />
          {!rect && <p id={rowHintId} className="mt-1 text-xs text-gray-600 dark:text-gray-300">{t("planner.free.rowNotRectHint")}</p>}
        </div>
      )}
      <Stepper
        label={t("planner.free.plants")}
        value={total}
        max={GRID_LIMITS.countPlants}
        onChange={writeTotal}
        hint={rowShape(planting) && plant.spacingCm > 0
          ? t("planner.free.plantsDefaultRow", { count: stations, spacing: formatLength(plant.spacingCm) })
          : t("planner.free.plantsDefault", { count: stations })}
        lessLabel={t("planner.countLess")}
        moreLabel={t("planner.countMore")}
      />
      <Stepper
        label={t("planner.free.perStation")}
        value={Math.min(PER_STATION_MAX, Math.max(1, Math.round(perStation)))}
        max={PER_STATION_MAX}
        onChange={(k) => writeTotal(stations * k)}
        hint={Number.isInteger(perStation) ? undefined : t("planner.free.perStationCaption", { perStation: formatNumber(perStation, { maximumFractionDigits: 1 }) })}
        lessLabel={t("planner.free.perStationLess")}
        moreLabel={t("planner.free.perStationMore")}
      />
    </div>
  );
}
