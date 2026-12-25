import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useNavigate } from "react-router-dom";
import { CircleHelp } from "lucide-react";
import { useStore } from "@/store";
import { useFormat } from "@/hooks/useFormat";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { Input } from "@/components/ui/Input";
import { usePlantMap } from "@/hooks/usePlants";
import { LABEL_CLASS } from "@/components/ui/Field";
import { KIND_ICON, useValueText } from "@/components/sensors/sensorDisplay";
import { assignSensor, bedDryThreshold, moveInput, sameTarget, sensorsByStatus, SensorApiError, type AssignmentInput } from "@/lib/sensors";
import { siteKindLabel } from "@/lib/site";
import type { Garden } from "@/types/garden";
import type { AssignmentDto, SensorDto } from "@/types/sensor";

/**
 * Where a sensor measures (docs/design/iot.md §6, §9.2): a bed, a greenhouse
 * or water source on the map, or the whole garden. `AssignTargetFields` is
 * the step inside the accept dialog and the assign dialog; `BedAssignDialog`
 * is the same choice the other way round, opened from a bed.
 */

/** A target as a select value: "garden", "bed:<id>", "site:<id>"; "" = none. */
export type TargetValue = string;

export function targetValue(a: Pick<AssignmentDto, "bedId" | "siteObjectId"> | undefined): TargetValue {
  if (!a) return "";
  return a.bedId ? `bed:${a.bedId}` : a.siteObjectId ? `site:${a.siteObjectId}` : "garden";
}

export function targetInput(gardenId: string, value: TargetValue): AssignmentInput | null {
  if (!gardenId || !value) return null;
  if (value === "garden") return { gardenId };
  if (value.startsWith("bed:")) return { gardenId, bedId: value.slice(4) };
  if (value.startsWith("site:")) return { gardenId, siteObjectId: value.slice(5) };
  return null;
}

/** Site objects a sensor can stand for besides beds: greenhouses and water sources (§9.2). */
const SITE_TARGET_KINDS = new Set(["greenhouse", "water"]);

/** The place an assignment names, in the local gardens; null when it does not exist here. */
export function useTargetLabel() {
  const { t } = useTranslation();
  const gardens = useStore(useShallow((s) => s.gardens));
  return (a: AssignmentDto): string | null => {
    const g = gardens.find((x) => x.id === a.gardenId);
    if (!g) return null;
    const withGarden = (name: string) => (gardens.length > 1 ? `${name} · ${g.name}` : name);
    if (a.bedId) {
      const bed = g.beds.find((b) => b.id === a.bedId);
      return bed ? withGarden(bed.name) : null;
    }
    if (a.siteObjectId) {
      const o = g.site?.objects.find((x) => x.id === a.siteObjectId);
      return o ? withGarden(o.name || siteKindLabel(o, t)) : null;
    }
    return gardens.length > 1 ? t("sensors.assign.wholeGardenNamed", { garden: g.name }) : t("sensors.assign.wholeGarden");
  };
}

function TargetOptions({ garden }: { garden: Garden | undefined }) {
  const { t } = useTranslation();
  if (!garden) return null;
  const site = (garden.site?.objects ?? []).filter((o) => SITE_TARGET_KINDS.has(o.kind));
  return (
    <>
      <option value="garden">{t("sensors.assign.wholeGarden")}</option>
      {garden.beds.length > 0 && (
        <optgroup label={t("sensors.assign.beds")}>
          {garden.beds.map((b) => <option key={b.id} value={`bed:${b.id}`}>{b.name}</option>)}
        </optgroup>
      )}
      {site.length > 0 && (
        <optgroup label={t("sensors.assign.onMap")}>
          {site.map((o) => <option key={o.id} value={`site:${o.id}`}>{o.name ? `${o.name} · ${siteKindLabel(o, t)}` : siteKindLabel(o, t)}</option>)}
        </optgroup>
      )}
    </>
  );
}

/**
 * Garden (when there are several) and place. `optional`: "No place" is a valid answer (accept dialog).
 * `current`: the chosen place is the one the sensor already has (only its threshold changes), so its
 * readings so far stay and the hint says that instead of "from now on".
 */
export function AssignTargetFields({ gardenId, value, onChange, optional, current }: {
  gardenId: string;
  value: TargetValue;
  onChange: (gardenId: string, value: TargetValue) => void;
  optional?: boolean;
  current?: boolean;
}) {
  const { t } = useTranslation();
  const gardens = useStore(useShallow((s) => s.gardens));
  const garden = gardens.find((g) => g.id === gardenId);
  return (
    <>
      {gardens.length > 1 && (
        <Select
          label={t("sensors.assign.garden")}
          value={gardenId}
          onChange={(e) => onChange(e.target.value, "")}
          options={gardens.map((g) => ({ value: g.id, label: g.name }))}
        />
      )}
      <Select
        label={t("sensors.assign.place")}
        optional={optional}
        hint={t(current ? "sensors.assign.placeHintSame" : "sensors.assign.placeHint")}
        value={value}
        onChange={(e) => onChange(gardenId, e.target.value)}
        placeholder={optional ? t("sensors.assign.none") : t("sensors.assign.choose")}
      >
        <TargetOptions garden={garden} />
      </Select>
    </>
  );
}

/** The dry threshold the server takes (§7.2: 1–99 %). */
const DRY_MIN = 1;
const DRY_MAX = 99;

/** "35", "35,5" → 35.5; "" → undefined (no override); anything else → NaN. */
export function parseDryBelow(text: string): number | undefined {
  const s = text.trim().replace(",", ".");
  if (!s) return undefined;
  const v = /^\d{1,2}(\.\d)?$/.test(s) ? Number(s) : NaN;
  return v >= DRY_MIN && v <= DRY_MAX ? v : NaN;
}

/** Whether a moisture sensor placed at `value` gets the threshold field: beds only (the dry alert is per bed, §10.2). */
export function showsDryField(kind: SensorDto["kind"], value: TargetValue): boolean {
  return kind === "soil_moisture" && value.startsWith("bed:");
}

/**
 * The bed's dry threshold for this sensor (docs/design/iot.md §9.2, §10.2):
 * empty means "from the crops", and the hint says what that is ("Ohne
 * Angabe gilt der Wert der Kulturen: 40 %"); the placeholder shows it as the
 * example number. The unit sits in the label only.
 */
export function DryThresholdField({ gardenId, value, text, onChange }: { gardenId: string; value: TargetValue; text: string; onChange: (text: string) => void }) {
  const { t } = useTranslation();
  const { formatPercent, formatNumber } = useFormat();
  const plantMap = usePlantMap();
  const gardens = useStore(useShallow((s) => s.gardens));
  const bed = gardens.find((g) => g.id === gardenId)?.beds.find((b) => `bed:${b.id}` === value);
  const fromCrops = bed ? bedDryThreshold(bed, plantMap) : undefined;
  const parsed = parseDryBelow(text);
  return (
    <Input
      label={t("sensors.assign.dryBelow")}
      optional
      inputMode="decimal"
      value={text}
      onChange={(e) => onChange(e.target.value)}
      placeholder={t("common.examplePlaceholder", { value: formatNumber(fromCrops ?? 30) })}
      hint={fromCrops !== undefined ? t("sensors.assign.dryHintCrops", { value: formatPercent(fromCrops / 100) }) : t("sensors.assign.dryHintNoCrops")}
      error={Number.isNaN(parsed) ? t("sensors.assign.dryInvalid", { min: formatNumber(DRY_MIN), max: formatNumber(DRY_MAX) }) : undefined}
    />
  );
}

/** The text a stored override starts the field with ("35,5"). */
export function useDryText(dryBelowPct: number | undefined): string {
  const { formatNumber } = useFormat();
  return dryBelowPct === undefined ? "" : formatNumber(dryBelowPct, { maximumFractionDigits: 1 });
}

function useErrorText() {
  const { t } = useTranslation();
  return (err: unknown) => {
    if (err instanceof SensorApiError) {
      if (err.code === "not_accepted") return t("sensors.assign.notAccepted");
      if (err.status === 401) return t("sensors.errors.auth");
    }
    return t("sensors.errors.generic");
  };
}

/** The garden a new assignment starts in: the sensor's, else the active one, else the first. */
function useStartGarden(a: AssignmentDto | undefined): string {
  const { gardens, activeGardenId } = useStore(useShallow((s) => ({ gardens: s.gardens, activeGardenId: s.activeGardenId })));
  if (a && gardens.some((g) => g.id === a.gardenId)) return a.gardenId;
  return activeGardenId && gardens.some((g) => g.id === activeGardenId) ? activeGardenId : gardens[0]?.id ?? "";
}

/** Settings › Sensors: choose or change the place of one sensor in use. */
export function SensorAssignDialog({ backendUrl, sensor, onClose }: { backendUrl: string; sensor: SensorDto | null; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal open={sensor !== null} onClose={onClose} title={sensor?.name ?? ""} description={t("sensors.assign.desc")}>
      {sensor && <AssignForm key={sensor.id} backendUrl={backendUrl} sensor={sensor} onClose={onClose} />}
    </Modal>
  );
}

function AssignForm({ backendUrl, sensor, onClose }: { backendUrl: string; sensor: SensorDto; onClose: () => void }) {
  const { t } = useTranslation();
  const errorText = useErrorText();
  const startGarden = useStartGarden(sensor.assignment);
  const [gardenId, setGardenId] = useState(startGarden);
  const [value, setValue] = useState<TargetValue>(sensor.assignment?.gardenId === gardenId ? targetValue(sensor.assignment) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const storedDry = useDryText(sensor.assignment?.dryBelowPct);
  const [dryText, setDryText] = useState(storedDry);
  const input = targetInput(gardenId, value);
  const withDry = showsDryField(sensor.kind, value);
  const dry = withDry ? parseDryBelow(dryText) : sensor.assignment?.dryBelowPct;
  const samePlace = input !== null && sameTarget(sensor.assignment, input);
  // The same place and threshold: nothing to send. The same place with a new threshold keeps assigned_at (server).
  const unchanged = samePlace && dry === sensor.assignment?.dryBelowPct;

  const submit = async () => {
    if (!input || unchanged || Number.isNaN(dry)) return;
    setBusy(true);
    setError(null);
    try {
      // With the field the typed threshold counts (empty: from the crops); a move elsewhere keeps the sensor's own.
      await assignSensor(backendUrl, sensor.id, withDry ? (dry !== undefined ? { ...input, dryBelowPct: dry } : input) : moveInput(sensor, input));
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <AssignTargetFields gardenId={gardenId} value={value} current={samePlace} onChange={(g, v) => { setGardenId(g); setValue(v); }} />
      {withDry && <DryThresholdField gardenId={gardenId} value={value} text={dryText} onChange={setDryText} />}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={!input || unchanged || Number.isNaN(dry) || busy}>{samePlace ? t("common.save") : t("sensors.assign.action")}</Button>
      </div>
    </form>
  );
}

/** From a bed: choose which sensor in use measures there (§9.2 "reachable from the bed panel"). */
export function BedAssignDialog({ backendUrl, sensors, gardenId, bedId, bedName, open, onClose }: {
  backendUrl: string;
  sensors: readonly SensorDto[];
  gardenId: string;
  bedId: string;
  bedName: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} title={t("sensors.assign.bedTitle")} description={t("sensors.assign.bedDesc", { bed: bedName })}>
      {open && <BedAssignForm backendUrl={backendUrl} sensors={sensors} gardenId={gardenId} bedId={bedId} onClose={onClose} />}
    </Modal>
  );
}

function BedAssignForm({ backendUrl, sensors, gardenId, bedId, onClose }: { backendUrl: string; sensors: readonly SensorDto[]; gardenId: string; bedId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { formatAgo } = useFormat();
  const valueText = useValueText();
  const targetLabel = useTargetLabel();
  const errorText = useErrorText();
  const inUse = useMemo(() => sensorsByStatus(sensors, "accepted"), [sensors]);
  // Sensors already here are not offered again; the rest name where they are now (choosing one moves it).
  const choices = inUse.filter((s) => !(s.assignment?.gardenId === gardenId && s.assignment.bedId === bedId));
  const [chosen, setChosen] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ages as of mounting the dialog: rendering stays pure.
  const [now] = useState(() => new Date());

  if (!choices.length) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-gray-600 dark:text-gray-400">{inUse.length ? t("sensors.assign.allHere") : t("sensors.assign.noSensors")}</p>
        <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
          <Button variant="secondary" onClick={onClose}>{t("common.close")}</Button>
          <Button onClick={() => { onClose(); navigate("/settings?section=sensors"); }}>{t("sensors.assign.openSettings")}</Button>
        </div>
      </div>
    );
  }

  const submit = async () => {
    const sensor = choices.find((s) => s.id === chosen);
    if (!sensor) return;
    setBusy(true);
    setError(null);
    try {
      await assignSensor(backendUrl, sensor.id, moveInput(sensor, { gardenId, bedId }));
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset>
        <legend className={LABEL_CLASS}>{t("sensors.assign.sensor")}</legend>
        <div className="space-y-2">
          {choices.map((s) => {
            const Icon = s.kind ? KIND_ICON[s.kind] : CircleHelp;
            const here = s.assignment ? targetLabel(s.assignment) : null;
            return (
              <label key={s.id} className="flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 has-[:checked]:border-garden-600 has-[:checked]:bg-garden-50 dark:border-white/10 dark:text-gray-200 dark:has-[:checked]:border-garden-500 dark:has-[:checked]:bg-garden-500/10">
                <input type="radio" name="bed-sensor" value={s.id} checked={chosen === s.id} onChange={() => setChosen(s.id)} className="size-4 shrink-0 accent-garden-600" />
                <Icon size={16} aria-hidden="true" className="shrink-0 text-sky-700 dark:text-sky-300" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{s.name}</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">
                    {[
                      s.kind ? t(`sensors.kind.${s.kind}`) : null,
                      s.latest ? `${valueText(s.kind, s.latest.value)}, ${s.latest.retained ? t("sensors.lastReported") : formatAgo(s.latest.at, now)}` : t("sensors.noValue"),
                      here ? t("sensors.assign.currently", { place: here }) : null,
                    ].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={!chosen || busy}>{t("sensors.assign.action")}</Button>
      </div>
    </form>
  );
}
