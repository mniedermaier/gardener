import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BatteryMedium, ChevronDown, CircleHelp, Droplets, EyeOff, MapPin, MapPinOff, Pencil, Plus, Trash2 } from "lucide-react";
import { useFormat } from "@/hooks/useFormat";
import { useSensors } from "@/hooks/useSensors";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { List, ListRow } from "@/components/ui/List";
import { Menu, type MenuItem } from "@/components/ui/Menu";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import {
  assignSensor, createTopicSensor, deleteSensor, patchSensor, purgeReadings, sensorsByStatus, SensorApiError, SENSOR_NAME_MAX, unassignSensor,
  type AssignmentInput, type SensorPatch,
} from "@/lib/sensors";
import type { SensorDto, SourceStatus, TopicRequest } from "@/types/sensor";
import { KIND_ICON, useValueText } from "@/components/sensors/sensorDisplay";
import { Section } from "./Section";
import { SensorAcceptDialog, needsDialog } from "./SensorAcceptDialog";
import { SensorAssignDialog, useTargetLabel } from "./SensorAssignDialog";
import { SensorTopicDialog } from "./SensorTopicDialog";

/**
 * Settings → Sensors (docs/design/iot.md §9.2, PR 1): source status, the
 * found ("New"), used and ignored sensors, accept with what the server cannot
 * decide, ignore, rename and deleting readings on the server; with an MQTT
 * source that has MQTT_TOPICS, manual topics (PR 4). Rendered only
 * with a configured backend URL whose last answer had a source or a sensor;
 * while it is open the list is refreshed every 60 s with discovery.
 */
export function SensorSettings({ backendUrl }: { backendUrl: string | null }) {
  // A plain consumer: one request decides whether the section shows at all.
  const { available } = useSensors(backendUrl);
  if (!backendUrl || !available) return null;
  return <SensorSection backendUrl={backendUrl} />;
}


function SensorSection({ backendUrl }: { backendUrl: string }) {
  const { t } = useTranslation();
  const { toast, confirm } = useToast();
  const { formatTime } = useFormat();
  const entry = useSensors(backendUrl, { discover: true });
  const [accepting, setAccepting] = useState<SensorDto | null>(null);
  const [renaming, setRenaming] = useState<SensorDto | null>(null);
  const [assigning, setAssigning] = useState<SensorDto | null>(null);
  const targetLabel = useTargetLabel();
  const [showIgnored, setShowIgnored] = useState(false);
  const [addingTopic, setAddingTopic] = useState(false);
  const data = entry.data;
  if (!data) return null;
  // Ages are shown as of the last answer (re-rendered with every poll), so rendering stays pure.
  const now = new Date(entry.fetchedAt);

  const pending = sensorsByStatus(data.sensors, "pending");
  const inUse = sensorsByStatus(data.sensors, "accepted");
  const ignored = sensorsByStatus(data.sensors, "ignored");
  const full = data.limits.accepted >= data.limits.maxSensors;

  const errorText = (err: unknown) => {
    if (err instanceof SensorApiError) {
      if (err.code === "limit") return t("sensors.errors.limit", { max: data.limits.maxSensors });
      if (err.code === "unresolved" || err.code === "unit") return t("sensors.errors.unresolved");
      if (err.code === "topic_not_allowed" || err.code === "exists" || err.code === "no_mqtt") return t(`sensors.errors.${err.code}`);
      if (err.status === 401) return t("sensors.errors.auth");
    }
    return t("sensors.errors.generic");
  };

  const apply = async (sensor: SensorDto, patch: SensorPatch): Promise<string | null> => {
    try {
      await patchSensor(backendUrl, sensor.id, patch);
      return null;
    } catch (err) {
      return errorText(err);
    }
  };

  /** Accept, then (if chosen in the dialog) assign; a failed assignment leaves the dialog open, and a retry repeats both. */
  const accept = async (sensor: SensorDto, patch: SensorPatch, place: AssignmentInput | null): Promise<string | null> => {
    const failed = await apply(sensor, patch);
    if (failed || !place) return failed;
    try {
      await assignSensor(backendUrl, sensor.id, place);
      return null;
    } catch (err) {
      return t("sensors.assign.failedAfterAccept", { reason: errorText(err) });
    }
  };

  // A confirmation, not an undo: a re-PUT would restart assigned_at, so the
  // place's trend would still lose everything before it (iot.md §17).
  const unassign = async (sensor: SensorDto) => {
    const place = sensor.assignment ? targetLabel(sensor.assignment) ?? t("sensors.assign.unknownTarget") : "";
    const ok = await confirm({
      title: t("sensors.assign.removeConfirmTitle", { name: sensor.name, place }),
      message: t("sensors.assign.removeConfirm"),
      confirmLabel: t("sensors.assign.remove"),
      danger: false,
    });
    if (!ok) return;
    try {
      await unassignSensor(backendUrl, sensor.id);
    } catch (err) {
      toast(errorText(err), "error");
    }
  };

  const use = async (sensor: SensorDto) => {
    if (needsDialog(sensor)) {
      setAccepting(sensor);
      return;
    }
    const failed = await apply(sensor, { status: "accepted" });
    if (failed) toast(failed, "error");
  };

  const ignore = async (sensor: SensorDto) => {
    const failed = await apply(sensor, { status: "ignored" });
    if (failed) toast(failed, "error");
  };

  const purge = async (sensor: SensorDto) => {
    const ok = await confirm({ title: t("sensors.purgeConfirmTitle", { name: sensor.name }), message: t("sensors.purgeConfirm"), confirmLabel: t("sensors.purgeAction") });
    if (!ok) return;
    try {
      await purgeReadings(backendUrl, { ids: [sensor.id] });
      toast(t("sensors.purgeDone"), "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  };

  const addTopic = async (body: TopicRequest): Promise<string | null> => {
    try {
      await createTopicSensor(backendUrl, body);
      toast(t("sensors.topic.added"), "success");
      return null;
    } catch (err) {
      return err instanceof SensorApiError && err.code === "invalid" ? t("sensors.errors.invalid") : errorText(err);
    }
  };

  const remove = async (sensor: SensorDto) => {
    const ok = await confirm({ title: t("sensors.topic.deleteConfirmTitle", { name: sensor.name }), message: t("sensors.topic.deleteConfirm"), confirmLabel: t("sensors.purgeAction") });
    if (!ok) return;
    try {
      await deleteSensor(backendUrl, sensor.id);
      toast(t("sensors.topic.deleted"), "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  };

  const purgeAll = async () => {
    const ok = await confirm({ title: t("sensors.purgeAllConfirmTitle"), message: t("sensors.purgeAllConfirm"), confirmLabel: t("sensors.purgeAction") });
    if (!ok) return;
    try {
      await purgeReadings(backendUrl, { all: true });
      toast(t("sensors.purgeDone"), "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  };

  const menuFor = (s: SensorDto): Array<MenuItem | "separator"> => {
    const items: Array<MenuItem | "separator"> = [{ label: t("sensors.rename"), icon: Pencil, onSelect: () => setRenaming(s) }];
    if (s.status === "accepted") {
      items.push({ label: s.assignment ? t("sensors.assign.change") : t("sensors.assign.action"), icon: MapPin, onSelect: () => setAssigning(s) });
      // The dry threshold lives on a bed's assignment (docs/design/iot.md §10.2); the place dialog has the field.
      if (s.kind === "soil_moisture" && s.assignment?.bedId) items.push({ label: t("sensors.assign.editThreshold"), icon: Droplets, onSelect: () => setAssigning(s) });
      if (s.assignment) items.push({ label: t("sensors.assign.remove"), icon: MapPinOff, onSelect: () => void unassign(s) });
      items.push({ label: t("sensors.stopUsing"), icon: EyeOff, onSelect: () => void ignore(s) });
    }
    if (s.status !== "pending") items.push("separator", { label: t("sensors.purge"), icon: Trash2, danger: true, onSelect: () => void purge(s) });
    // A manual topic can go entirely (a discovered sensor would come back with the next discovery).
    if (s.source === "topic") items.push({ label: t("sensors.topic.delete"), icon: Trash2, danger: true, onSelect: () => void remove(s) });
    return items;
  };

  // "Add MQTT topic" only when the server has an allowlist (§9.2): without MQTT_TOPICS it refuses every manual topic.
  const allowlist = data.sources.find((src) => src.kind === "mqtt")?.topics;

  return (
    <Section id="settings-sensors" title={t("sensors.title")} description={t("sensors.desc")}>
      <div className="space-y-5">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {data.sources.map((src) => <SourceChip key={src.kind} source={src} />)}
            <span className="text-sm text-gray-500 dark:text-gray-400">
              {t("sensors.limit", { accepted: data.limits.accepted, max: data.limits.maxSensors })}
            </span>
          </div>
          {data.sources.map((src) => {
            const lines = [
              src.detail ? sourceText(t, src.kind, `detail.${src.detail}`) : src.state === "auth_failed" ? sourceText(t, src.kind, "authHint") : src.state === "error" && src.kind === "mqtt" ? t("sensors.source.mqttError") : null,
              src.dropped ? t("sensors.source.dropped", { count: src.dropped }) : null,
            ].filter(Boolean);
            return lines.length ? (
              <p key={src.kind} className="text-sm text-gray-600 dark:text-gray-400">
                {lines.join(" ")}
              </p>
            ) : null;
          })}
          {entry.status === "error" && (
            <p role="status" className="text-sm text-warning">{t("sensors.asOf", { time: formatTime(entry.fetchedAt) })}</p>
          )}
        </div>

        <SensorGroup title={t("sensors.new")} hint={pending.length ? t("sensors.newHint") : undefined} count={pending.length} empty={t("sensors.emptyNew")}>
          <DeviceGroups idPrefix="sensors-new" list={pending}>
            {(s) => (
              <SensorRow
                key={s.id}
                sensor={s}
                now={now}
                stackActions
                actions={
                  <>
                    <Button size="sm" onClick={() => void use(s)} disabled={full} title={full ? t("sensors.errors.limit", { max: data.limits.maxSensors }) : undefined} aria-label={t("sensors.useNamed", { name: s.name })}>
                      {t("sensors.use")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void ignore(s)} aria-label={t("sensors.ignoreNamed", { name: s.name })}>
                      {t("sensors.ignore")}
                    </Button>
                    <Menu items={menuFor(s)} label={t("sensors.actionsFor", { name: s.name })} align="end" />
                  </>
                }
              />
            )}
          </DeviceGroups>
        </SensorGroup>

        <SensorGroup
          title={t("sensors.inUse")}
          count={inUse.length}
          empty={t("sensors.emptyInUse")}
          action={
            allowlist?.length ? (
              <Button size="sm" variant="secondary" onClick={() => setAddingTopic(true)}>
                <Plus size={16} aria-hidden="true" />
                {t("sensors.topic.add")}
              </Button>
            ) : undefined
          }
        >
          <DeviceGroups idPrefix="sensors-in-use" list={inUse}>
            {(s) => {
              const place = s.assignment ? targetLabel(s.assignment) : null;
              return (
                <SensorRow
                  key={s.id}
                  sensor={s}
                  now={now}
                  place={place ?? (s.assignment ? t("sensors.assign.unknownTarget") : undefined)}
                  // With the text button "Assign": on phones the actions go below the text, as for new sensors.
                  stackActions={!place}
                  actions={
                    <>
                      {!place && (
                        <Button size="sm" variant="secondary" onClick={() => setAssigning(s)} aria-label={t("sensors.assign.actionNamed", { name: s.name })}>
                          {t("sensors.assign.action")}
                        </Button>
                      )}
                      <Menu items={menuFor(s)} label={t("sensors.actionsFor", { name: s.name })} align="end" />
                    </>
                  }
                />
              );
            }}
          </DeviceGroups>
        </SensorGroup>

        {ignored.length > 0 && (
          <div>
            <button
              type="button"
              aria-expanded={showIgnored}
              aria-controls="sensors-ignored"
              onClick={() => setShowIgnored((v) => !v)}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-1 text-left text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-focus dark:text-gray-300 dark:hover:bg-white/5"
            >
              <span>
                {t("sensors.ignored")} <span className="font-normal text-gray-500 dark:text-gray-400">{ignored.length}</span>
              </span>
              <ChevronDown size={18} aria-hidden="true" className={`transition-transform ${showIgnored ? "rotate-180" : ""}`} />
            </button>
            {showIgnored && (
              <div id="sensors-ignored" className="mt-2">
                <List label={t("sensors.ignored")}>
                  {ignored.map((s) => (
                    <SensorRow
                      key={s.id}
                      sensor={s}
                      now={now}
                      muted
                      actions={
                        <>
                          <Button size="sm" variant="secondary" onClick={() => void use(s)} disabled={full} aria-label={t("sensors.useNamed", { name: s.name })}>
                            {t("sensors.use")}
                          </Button>
                          <Menu items={menuFor(s)} label={t("sensors.actionsFor", { name: s.name })} align="end" />
                        </>
                      }
                    />
                  ))}
                </List>
              </div>
            )}
          </div>
        )}

        {(inUse.length > 0 || ignored.length > 0) && (
          <div className="border-t border-gray-100 pt-4 dark:border-white/10">
            <Button variant="danger-ghost" onClick={() => void purgeAll()}>
              <Trash2 size={16} aria-hidden="true" />
              {t("sensors.purgeAll")}
            </Button>
          </div>
        )}
      </div>

      <SensorAcceptDialog sensor={accepting} onClose={() => setAccepting(null)} onAccept={accept} />
      <SensorAssignDialog backendUrl={backendUrl} sensor={assigning} onClose={() => setAssigning(null)} />
      {allowlist?.length ? <SensorTopicDialog open={addingTopic} topics={allowlist} onClose={() => setAddingTopic(false)} onAdd={addTopic} /> : null}
      <RenameDialog
        sensor={renaming}
        onClose={() => setRenaming(null)}
        onSave={async (s, name) => {
          const failed = await apply(s, { name });
          if (failed) toast(failed, "error");
          setRenaming(null);
        }}
      />
    </Section>
  );
}

/**
 * Rows in list order; consecutive rows of one device (two or more) are a
 * nested list named by the device line above them, so screen readers hear
 * the device too ("Hochbeet 1, list, 2 items").
 */
function DeviceGroups({ list, idPrefix, children: row }: { list: SensorDto[]; idPrefix: string; children: (s: SensorDto) => ReactNode }) {
  const runs: SensorDto[][] = [];
  for (const s of list) {
    const last = runs.at(-1);
    if (last && s.device?.key && last[0].device?.key === s.device.key) last.push(s);
    else runs.push([s]);
  }
  return (
    <>
      {runs.map((run) => {
        if (run.length < 2 || !run[0].device) return run.map(row);
        const id = `${idPrefix}-${run[0].id}`;
        return (
          <li key={id} className="first:rounded-t-xl last:rounded-b-xl">
            <div id={id} className="bg-gray-50 px-4 py-1.5 text-xs font-semibold text-gray-600 dark:bg-white/5 dark:text-gray-400">
              {run[0].device.name}
            </div>
            <ul aria-labelledby={id} className="divide-y divide-gray-100 dark:divide-white/5">
              {run.map(row)}
            </ul>
          </li>
        );
      })}
    </>
  );
}

function SensorGroup({ title, hint, count, empty, action, children }: { title: string; hint?: string; count: number; empty: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
          {title} <span className="font-normal text-gray-500 dark:text-gray-400">{count}</span>
        </h3>
        {action}
      </div>
      {hint && <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{hint}</p>}
      {count === 0 ? <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">{empty}</p> : <List label={title} className="mt-2">{children}</List>}
    </div>
  );
}

const TONE: Record<SourceStatus["state"], "positive" | "neutral" | "warning" | "danger"> = {
  connected: "positive",
  connecting: "neutral",
  backoff: "warning",
  auth_failed: "danger",
  error: "danger",
};

type T = ReturnType<typeof useTranslation>["t"];

/**
 * A source text with its MQTT wording where it differs ("login rejected",
 * "Is the broker running at MQTT_URL?"), else the shared one. `key` is
 * relative to `sensors.source` (`detail.refused`, `state.auth_failed`, `authHint`).
 */
function sourceText(t: T, kind: SourceStatus["kind"], key: string, params?: Record<string, string>): string {
  const own = kind === "mqtt" ? `sensors.source.mqtt${key.charAt(0).toUpperCase()}${key.slice(1)}` : null;
  return t(own ? [own, `sensors.source.${key}`] : `sensors.source.${key}`, params ?? {});
}

function SourceChip({ source }: { source: SourceStatus }) {
  const { t } = useTranslation();
  const name = t(`sensors.source.${source.kind}`);
  return (
    <Badge tone={TONE[source.state]} dot size="md">
      {sourceText(t, source.kind, `state.${source.state}`, { source: name })}
    </Badge>
  );
}

const SensorRow = memo(function SensorRow({ sensor: s, now, actions, muted, stackActions, place }: { sensor: SensorDto; now: Date; actions: ReactNode; muted?: boolean; stackActions?: boolean; place?: string }) {
  const { t } = useTranslation();
  const { formatAgo, formatPercent } = useFormat();
  const valueText = useValueText();
  const kind = s.kind ?? s.suggestedKind ?? null;
  const Icon = kind ? KIND_ICON[kind] : CircleHelp;
  const stale = !!s.staleAfter && Date.parse(s.staleAfter) < now.getTime();
  const kindLabel = kind ? t(`sensors.kind.${kind}`) : t("sensors.kind.unknown");
  const medium = s.medium && kind === "temperature" ? t(`sensors.medium.${s.medium}`) : null;

  const value = s.latest ? (
    <span className={stale ? "text-gray-400 dark:text-gray-500" : "font-medium text-gray-800 dark:text-gray-200"}>
      {valueText(kind, s.latest.value)}{" "}
      {s.latest.retained ? (
        <span className="font-normal text-gray-500 dark:text-gray-400">{t("sensors.lastReported")}</span>
      ) : (
        <time dateTime={s.latest.at} className="font-normal text-gray-500 dark:text-gray-400">{formatAgo(s.latest.at, now)}</time>
      )}
    </span>
  ) : (
    <span>{t("sensors.noValue")}</span>
  );

  const badges = (
    <>
      {s.problem && <Badge tone="warning">{t(`sensors.problem.${s.problem}`)}</Badge>}
      {s.status === "accepted" && s.silent && <Badge tone="danger">{t("sensors.silent")}</Badge>}
      {s.available === false && !s.silent && <Badge tone="warning">{t("sensors.unavailable")}</Badge>}
      {s.removed && <Badge tone="neutral">{s.source === "ha" ? t("sensors.removed") : t("sensors.removedMqtt")}</Badge>}
      {s.battery && s.battery.value <= 10 && <Badge tone="warning" icon={BatteryMedium}>{formatPercent(s.battery.value / 100)}</Badge>}
    </>
  );

  return (
    <ListRow
      muted={muted}
      stackActions={stackActions}
      leading={
        <span className="flex size-8 items-center justify-center rounded-lg bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300" title={kindLabel}>
          {/* The kind is named in the meta line; the icon is decoration. */}
          <Icon size={16} aria-hidden="true" />
        </span>
      }
      title={s.name}
      badges={badges}
      meta={[
        value,
        medium ? `${kindLabel} (${medium})` : kindLabel,
        place ? (
          <span key="place" className="inline-flex items-center gap-1">
            <MapPin size={12} aria-hidden="true" />
            {place}
          </span>
        ) : null,
        s.battery && s.battery.value > 10 ? t("sensors.battery", { value: formatPercent(s.battery.value / 100) }) : null,
        <span key="origin" className="inline-block max-w-full truncate align-bottom sm:max-w-[16rem]" title={s.origin}>{s.origin}</span>,
      ]}
      actions={<div className="flex shrink-0 flex-wrap items-center justify-end gap-1">{actions}</div>}
    />
  );
});

function RenameDialog({ sensor, onClose, onSave }: { sensor: SensorDto | null; onClose: () => void; onSave: (s: SensorDto, name: string) => Promise<void> }) {
  const { t } = useTranslation();
  return (
    <Modal open={sensor !== null} onClose={onClose} title={t("sensors.renameTitle")}>
      {sensor && <RenameForm key={sensor.id} sensor={sensor} onClose={onClose} onSave={onSave} />}
    </Modal>
  );
}

function RenameForm({ sensor, onClose, onSave }: { sensor: SensorDto; onClose: () => void; onSave: (s: SensorDto, name: string) => Promise<void> }) {
  const { t } = useTranslation();
  const [name, setName] = useState(sensor.name);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void onSave(sensor, name.trim()).finally(() => setBusy(false));
      }}
    >
      <Input label={t("sensors.renameLabel")} value={name} maxLength={SENSOR_NAME_MAX} onChange={(e) => setName(e.target.value)} hint={t("sensors.renameHint")} data-autofocus-field />
      <div className="flex flex-col-reverse gap-2 border-t border-gray-100 pt-4 sm:flex-row sm:justify-end dark:border-white/10">
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={busy}>{t("common.save")}</Button>
      </div>
    </form>
  );
}
