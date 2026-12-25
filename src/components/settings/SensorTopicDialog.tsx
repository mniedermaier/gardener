import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { LABEL_CLASS } from "@/components/ui/Field";
import { SENSOR_KINDS, UNIT_CHOICES, type SensorKind, type SensorMedium, type TopicRequest } from "@/types/sensor";
import { SENSOR_NAME_MAX, SENSOR_PATH_MAX, SENSOR_TOPIC_MAX, topicAllowed } from "@/lib/sensors";
import { suggestMedium } from "./SensorAcceptDialog";

/**
 * "Add MQTT topic" (docs/design/iot.md §4.5, §9.2): a manual topic inside the
 * server's MQTT_TOPICS, read as the payload itself or through a JSON path.
 * The server decides (403 outside the allowlist); the dialog only says early
 * what it will refuse. No preview of the payload: it would echo broker
 * content before it is validated.
 */

const utf8 = new TextEncoder();

interface Props {
  open: boolean;
  /** The server's MQTT_TOPICS filters. */
  topics: readonly string[];
  onClose: () => void;
  /** Sends the request; resolves with an error text to show, or null when done. */
  onAdd: (body: TopicRequest) => Promise<string | null>;
}

export function SensorTopicDialog({ open, topics, onClose, onAdd }: Props) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} title={t("sensors.topic.title")} description={t("sensors.topic.desc")}>
      {open && <TopicForm topics={topics} onClose={onClose} onAdd={onAdd} />}
    </Modal>
  );
}

function TopicForm({ topics, onClose, onAdd }: Omit<Props, "open">) {
  const { t } = useTranslation();
  const [topic, setTopic] = useState("");
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SensorKind | "">("");
  const [unit, setUnit] = useState("");
  const [medium, setMedium] = useState<SensorMedium>("air");
  const [valueMode, setValueMode] = useState<"counter" | "amount">("counter");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = topic.trim();
  const list = topics.join(", ");
  // The server counts the topic in UTF-8 bytes (an umlaut is two), not in characters.
  const topicError = !trimmed
    ? null
    : utf8.encode(trimmed).length > SENSOR_TOPIC_MAX
      ? t("sensors.topic.tooLong", { max: SENSOR_TOPIC_MAX })
      : /[+#]/.test(trimmed)
        ? t("sensors.topic.wildcard")
        : !topicAllowed(topics, trimmed)
          ? t("sensors.topic.notAllowed", { topics: list })
          : null;
  const chosen = kind || null;
  const units = chosen && chosen !== "valve" ? UNIT_CHOICES[chosen] : [];
  const ready = !!trimmed && !topicError && !!name.trim() && !!chosen && (chosen === "valve" || units.includes(unit));

  const submit = async () => {
    if (!ready || !chosen) return;
    const body: TopicRequest = { topic: trimmed, kind: chosen, unit: chosen === "valve" ? "" : unit, name: name.trim() };
    if (path.trim()) body.valuePath = path.trim();
    if (chosen === "temperature") body.medium = medium;
    if (chosen === "rain") body.valueMode = valueMode;
    setBusy(true);
    setError(null);
    const failed = await onAdd(body);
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
      <Input
        label={t("sensors.topic.topic")}
        value={topic}
        maxLength={SENSOR_TOPIC_MAX}
        onChange={(e) => setTopic(e.target.value)}
        hint={t("sensors.topic.topicHint", { topics: list })}
        error={topicError}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="tele/tasmota/SENSOR"
        data-autofocus-field
      />
      <Input
        label={t("sensors.topic.path")}
        value={path}
        maxLength={SENSOR_PATH_MAX}
        onChange={(e) => setPath(e.target.value)}
        hint={t("sensors.topic.pathHint")}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <Input label={t("sensors.topic.name")} value={name} maxLength={SENSOR_NAME_MAX} onChange={(e) => setName(e.target.value)} />
      <Select
        label={t("sensors.accept.kind")}
        value={kind}
        onChange={(e) => {
          const next = e.target.value as SensorKind;
          setKind(next);
          setUnit(next === "valve" ? "" : UNIT_CHOICES[next][0]);
          if (next === "temperature") setMedium(suggestMedium(`${name} ${trimmed}`));
        }}
        placeholder={t("sensors.accept.kindPlaceholder")}
        options={SENSOR_KINDS.map((k) => ({ value: k, label: t(`sensors.kind.${k}`) }))}
      />
      {chosen === "temperature" && (
        <div>
          <span className={LABEL_CLASS}>{t("sensors.accept.medium")}</span>
          <SegmentedControl
            label={t("sensors.accept.medium")}
            fullWidth
            value={medium}
            onChange={setMedium}
            options={(["air", "soil", "water"] as const).map((m) => ({ value: m, label: t(`sensors.medium.${m}`) }))}
          />
        </div>
      )}
      {units.length > 1 && (
        <Select label={t("sensors.accept.unit")} value={unit} onChange={(e) => setUnit(e.target.value)} options={units.map((u) => ({ value: u, label: u }))} />
      )}
      {chosen === "rain" && (
        <fieldset>
          <legend className={LABEL_CLASS}>{t("sensors.accept.valueMode")}</legend>
          <div className="space-y-2">
            {(["counter", "amount"] as const).map((m) => (
              <label key={m} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 has-[:checked]:border-garden-600 has-[:checked]:bg-garden-50 dark:border-white/10 dark:text-gray-200 dark:has-[:checked]:border-garden-500 dark:has-[:checked]:bg-garden-500/10">
                <input type="radio" name="topic-mode" value={m} checked={valueMode === m} onChange={() => setValueMode(m)} className="size-4 accent-garden-600" />
                {t(`sensors.accept.${m}`)}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={!ready || busy}>{t("sensors.topic.submit")}</Button>
      </div>
    </form>
  );
}
