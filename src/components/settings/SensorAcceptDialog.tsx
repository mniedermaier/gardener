import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { Input } from "@/components/ui/Input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LABEL_CLASS } from "@/components/ui/Field";
import { SENSOR_KINDS, UNIT_CHOICES, type SensorDto, type SensorKind, type SensorMedium } from "@/types/sensor";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { SENSOR_PATH_MAX, type AssignmentInput, type SensorPatch } from "@/lib/sensors";
import { AssignTargetFields, DryThresholdField, parseDryBelow, showsDryField, targetInput, type TargetValue } from "./SensorAssignDialog";

/**
 * What the server cannot decide before a sensor is used (docs/design/iot.md
 * §9.2): the kind of an unclassified entity, the medium of a temperature,
 * the unit when the reported one is unknown, the value mode of rain without
 * a total state class, a JSON path when an MQTT device's value template is
 * outside the supported subset. `needsDialog` says whether any of that applies.
 * While the dialog is open anyway it also asks where the sensor measures
 * (optional, §9.2); without the dialog the sensor is assigned from its row
 * or from the bed.
 */

const sameUnit = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether `unit` is one of the kind's offered units (the server also takes a few aliases). */
function unitKnown(kind: SensorKind, unit: string | undefined): boolean {
  return UNIT_CHOICES[kind].some((u) => sameUnit(u, unit ?? ""));
}

function needsUnit(sensor: SensorDto, kind: SensorKind | null): boolean {
  if (!kind || kind === "valve") return false;
  if (sensor.problem === "unit") return true;
  // A kind picked here: the reported unit must fit it.
  return sensor.kind === null && !unitKnown(kind, sensor.sourceUnit);
}

export function suggestMedium(name: string): SensorMedium {
  return /soil|boden|sol|suelo|jord/i.test(name) ? "soil" : /water|wasser|agua|eau|vatten|pond|teich/i.test(name) ? "water" : "air";
}

export function needsDialog(sensor: SensorDto): boolean {
  const kind = sensor.kind ?? sensor.suggestedKind ?? null;
  return sensor.kind === null || kind === "temperature" || sensor.problem === "value_mode" || sensor.problem === "template" || needsUnit(sensor, kind);
}

interface Props {
  sensor: SensorDto | null;
  onClose: () => void;
  /** Sends the accept (and the place, if one was chosen); resolves with an error text to show, or null when done. */
  onAccept: (sensor: SensorDto, patch: SensorPatch, place: AssignmentInput | null) => Promise<string | null>;
}

export function SensorAcceptDialog({ sensor, onClose, onAccept }: Props) {
  return (
    <Modal open={sensor !== null} onClose={onClose} title={sensor ? sensorTitle(sensor) : ""} description={<AcceptDescription />}>
      {sensor && <AcceptForm key={sensor.id} sensor={sensor} onClose={onClose} onAccept={onAccept} />}
    </Modal>
  );
}

function sensorTitle(sensor: SensorDto) {
  return sensor.name;
}

function AcceptDescription() {
  const { t } = useTranslation();
  return <>{t("sensors.accept.desc")}</>;
}

function AcceptForm({ sensor, onClose, onAccept }: { sensor: SensorDto; onClose: () => void; onAccept: Props["onAccept"] }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<SensorKind | "">(sensor.kind ?? sensor.suggestedKind ?? "");
  const [medium, setMedium] = useState<SensorMedium>(sensor.medium ?? suggestMedium(sensor.name));
  const chosenKind = kind || null;
  const unitNeeded = needsUnit(sensor, chosenKind);
  const [unit, setUnit] = useState("");
  const [valueMode, setValueMode] = useState<"counter" | "amount" | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { gardens, activeGardenId } = useStore(useShallow((s) => ({ gardens: s.gardens, activeGardenId: s.activeGardenId })));
  const [gardenId, setGardenId] = useState(() => (gardens.some((g) => g.id === activeGardenId) ? activeGardenId! : gardens[0]?.id ?? ""));
  const [place, setPlace] = useState<TargetValue>("");
  const [dryText, setDryText] = useState("");
  const [path, setPath] = useState("");

  const askKind = sensor.kind === null;
  const askMode = sensor.problem === "value_mode" && chosenKind === "rain";
  const askPath = sensor.problem === "template";
  const unitChoices = chosenKind ? UNIT_CHOICES[chosenKind] : [];
  // First focus (with a mouse) goes to the first open question, never to the optional place after it.
  const focusFirst = askKind ? "kind" : askPath ? "path" : unitNeeded ? "unit" : askMode ? "mode" : chosenKind === "temperature" ? "medium" : null;
  const withDry = showsDryField(chosenKind, place);
  const dry = withDry ? parseDryBelow(dryText) : undefined;
  const ready = !!chosenKind && (!unitNeeded || unitChoices.includes(unit)) && (!askMode || valueMode !== "") && (!askPath || !!path.trim()) && !Number.isNaN(dry);

  const submit = async () => {
    if (!chosenKind || !ready) return;
    const patch: SensorPatch = { status: "accepted" };
    if (askKind) patch.kind = chosenKind;
    if (unitNeeded) patch.unit = unit;
    if (askMode && valueMode) patch.valueMode = valueMode;
    if (chosenKind === "temperature") patch.medium = medium;
    if (askPath) patch.valuePath = path.trim();
    setBusy(true);
    setError(null);
    const target = targetInput(gardenId, place);
    const failed = await onAccept(sensor, patch, target && dry !== undefined ? { ...target, dryBelowPct: dry } : target);
    setBusy(false);
    if (failed) setError(failed);
    else onClose();
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p className="break-all text-xs text-gray-500 dark:text-gray-400" title={sensor.origin}>{sensor.origin}</p>
      {askKind && (
        <Select
          label={t("sensors.accept.kind")}
          data-autofocus-field={focusFirst === "kind" ? "" : undefined}
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as SensorKind);
            setUnit("");
          }}
          placeholder={t("sensors.accept.kindPlaceholder")}
          options={SENSOR_KINDS.map((k) => ({ value: k, label: t(`sensors.kind.${k}`) }))}
        />
      )}
      {askPath && (
        <Input
          label={t("sensors.accept.path")}
          data-autofocus-field={focusFirst === "path" ? "" : undefined}
          value={path}
          maxLength={SENSOR_PATH_MAX}
          onChange={(e) => setPath(e.target.value)}
          hint={t("sensors.accept.pathHint")}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
      )}
      {chosenKind === "temperature" && (
        <div>
          <span className={LABEL_CLASS}>{t("sensors.accept.medium")}</span>
          <SegmentedControl
            label={t("sensors.accept.medium")}
            autofocusField={focusFirst === "medium"}
            fullWidth
            value={medium}
            onChange={setMedium}
            options={(["air", "soil", "water"] as const).map((m) => ({ value: m, label: t(`sensors.medium.${m}`) }))}
          />
        </div>
      )}
      {unitNeeded && (
        <Select
          label={t("sensors.accept.unit")}
          data-autofocus-field={focusFirst === "unit" ? "" : undefined}
          hint={
            sensor.source === "ha"
              ? sensor.sourceUnit ? t("sensors.accept.unitHint", { unit: sensor.sourceUnit }) : t("sensors.accept.unitHintNone")
              : sensor.sourceUnit ? t("sensors.accept.unitHintDevice", { unit: sensor.sourceUnit }) : t("sensors.accept.unitHintNoneDevice")
          }
          value={unit}
          onChange={(e) => setUnit(e.target.value)}
          placeholder={t("sensors.accept.unitPlaceholder")}
          options={unitChoices.map((u) => ({ value: u, label: u }))}
        />
      )}
      {askMode && (
        <fieldset>
          <legend className={LABEL_CLASS}>{t("sensors.accept.valueMode")}</legend>
          <div className="space-y-2">
            {(["counter", "amount"] as const).map((m) => (
              <label key={m} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 has-[:checked]:border-garden-600 has-[:checked]:bg-garden-50 dark:border-white/10 dark:text-gray-200 dark:has-[:checked]:border-garden-500 dark:has-[:checked]:bg-garden-500/10">
                <input type="radio" name={`mode-${sensor.id}`} value={m} data-autofocus-field={focusFirst === "mode" && m === "counter" ? "" : undefined} checked={valueMode === m} onChange={() => setValueMode(m)} className="size-4 accent-garden-600" />
                {t(`sensors.accept.${m}`)}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {gardens.length > 0 && (
        <AssignTargetFields optional gardenId={gardenId} value={place} onChange={(g, v) => { setGardenId(g); setPlace(v); }} />
      )}
      {withDry && <DryThresholdField gardenId={gardenId} value={place} text={dryText} onChange={setDryText} />}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={!ready || busy}>{t("sensors.use")}</Button>
      </div>
    </form>
  );
}
