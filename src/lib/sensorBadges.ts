import type { Garden } from "@/types/garden";
import type { SensorDto, SensorKind, SensorMedium } from "@/types/sensor";
import type { AlertSeverity, WeatherAlert } from "./weatherAlerts";
import { MAP_NAME_MIN_PX, type Rect } from "./site";
import { assignmentTargetExists, groupBedSensors, isStale, type BedSensorGroup } from "./sensors";

/**
 * Sensor badges on the property map (docs/design/iot.md §9.3, PR 6), pure.
 * One badge per bed or map object with sensors in use, derived from the
 * assignments: the value of its most telling sensor group and the kind's
 * icon, in the alert's tone while one of the place's sensor alerts is open
 * (the same alerts as the sensor card on Heute, without those hidden by
 * "Not today"). Whole-garden sensors go to a corner legend. On a crowded or
 * zoomed-out map, badges that would cover another one (or a bed name) are
 * left out, alerts last, and the legend counts them.
 */

export interface SensorBadge {
  /** The target: a bed id or a map object id ("garden:<id>" for whole-garden groups). */
  key: string;
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  /** The group shown, its lead first (the detail chart opens on them). */
  sensorIds: string[];
  kind: SensorKind | null;
  medium?: SensorMedium;
  value?: number;
  at?: string;
  retained?: boolean;
  /** Past `staleAfter` (or retained): shown greyed, never the reason for an alert tone. */
  stale: boolean;
  silent: boolean;
  /** The place's most severe open warning (warning or danger), when not dismissed today. */
  alert?: WeatherAlert;
  /** Other sensor groups at the place, not shown on the badge ("+2"). */
  more: number;
  /** Placement priority, lower first: danger, warning, then by kind. */
  rank: number;
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { danger: 0, warning: 1, info: 2 };
const KIND_RANK: readonly (SensorKind | null)[] = ["soil_moisture", "temperature", "humidity", "rain_rate", "water_flow", "valve", "battery", "rain", "water_volume", null];

const isAirTemp = (s: SensorDto) => s.kind === "temperature" && s.medium !== "soil" && s.medium !== "water";

/** The group an alert is about: its sensor's, else the moisture (dry) or the coldest air (frost) group. */
function alertGroup(alert: WeatherAlert, groups: BedSensorGroup[]): BedSensorGroup | undefined {
  const sid = alert.target?.sensorId;
  if (sid) {
    const g = groups.find((x) => x.sensors.some((s) => s.id === sid));
    if (g) return g;
  }
  if (alert.type === "soil_dry") return groups.find((g) => g.kind === "soil_moisture");
  if (alert.type === "greenhouse_frost_measured") {
    const air = groups.filter((g) => isAirTemp(g.lead) && g.lead.latest);
    return air.sort((a, b) => a.lead.latest!.value - b.lead.latest!.value)[0];
  }
  return undefined;
}

function badgeOf(base: { key: string; gardenId: string; bedId?: string; siteObjectId?: string }, group: BedSensorGroup, more: number, alert: WeatherAlert | undefined, nowMs: number): SensorBadge {
  const lead = group.lead;
  const kindRank = KIND_RANK.indexOf(group.kind);
  return {
    ...base,
    sensorIds: [lead.id, ...group.sensors.filter((s) => s.id !== lead.id).map((s) => s.id)],
    kind: group.kind,
    ...(group.medium ? { medium: group.medium } : {}),
    ...(lead.latest ? { value: lead.latest.value, at: lead.latest.at, ...(lead.latest.retained ? { retained: true } : {}) } : {}),
    stale: isStale(lead, nowMs),
    silent: lead.silent,
    ...(alert ? { alert } : {}),
    more,
    rank: (alert ? SEVERITY_RANK[alert.severity] : 2) + (kindRank < 0 ? KIND_RANK.length : kindRank) / 100,
  };
}

/** The most severe warning or danger among `alerts` (info alerts never tint a badge). */
function worstAlert(alerts: readonly WeatherAlert[]): WeatherAlert | undefined {
  let best: WeatherAlert | undefined;
  for (const a of alerts) {
    if (a.severity === "info") continue;
    if (!best || SEVERITY_RANK[a.severity] < SEVERITY_RANK[best.severity]) best = a;
  }
  return best;
}

export interface SensorBadgeInput {
  /** The polled list (all statuses; accepted sensors with a local target count). */
  sensors: readonly SensorDto[];
  gardens: readonly Garden[];
  gardenId: string;
  /** The open sensor alerts, already without the ones hidden by "Not today". */
  alerts: readonly WeatherAlert[];
  nowMs: number;
}

/**
 * The badges of one garden: per bed and map object one (the alert's group, else
 * the first by kind: moisture, temperature, humidity …), and per whole-garden
 * group one for the legend. Counters (rain totals, water meters) carry no level
 * worth a badge and are left out.
 */
export function sensorBadges(input: SensorBadgeInput): { places: SensorBadge[]; garden: SensorBadge[] } {
  const garden = input.gardens.find((g) => g.id === input.gardenId);
  if (!garden) return { places: [], garden: [] };
  const mine = input.sensors.filter((s) => s.status === "accepted" && s.valueMode === "gauge" && s.assignment?.gardenId === garden.id && assignmentTargetExists(input.gardens, s.assignment));
  const byTarget = new Map<string, { base: { key: string; gardenId: string; bedId?: string; siteObjectId?: string }; sensors: SensorDto[] }>();
  const gardenLevel: SensorDto[] = [];
  for (const s of mine) {
    const a = s.assignment!;
    if (!a.bedId && !a.siteObjectId) {
      gardenLevel.push(s);
      continue;
    }
    const key = a.bedId ?? a.siteObjectId!;
    const entry = byTarget.get(key) ?? { base: { key, gardenId: garden.id, ...(a.bedId ? { bedId: a.bedId } : { siteObjectId: a.siteObjectId }) }, sensors: [] };
    entry.sensors.push(s);
    byTarget.set(key, entry);
  }

  const places: SensorBadge[] = [];
  for (const { base, sensors } of byTarget.values()) {
    const groups = groupBedSensors(sensors, input.nowMs);
    if (!groups.length) continue;
    const here = input.alerts.filter((a) => a.target?.gardenId === garden.id && (base.bedId ? a.target.bedId === base.bedId : a.target.siteObjectId === base.siteObjectId));
    const alert = worstAlert(here);
    const group = (alert && alertGroup(alert, groups)) ?? groups[0];
    places.push(badgeOf(base, group, groups.length - 1, alert, input.nowMs));
  }

  const gardenBadges = groupBedSensors(gardenLevel, input.nowMs).map((g) => {
    const alert = worstAlert(input.alerts.filter((a) => a.target?.sensorId && g.sensors.some((s) => s.id === a.target!.sensorId)));
    return badgeOf({ key: `garden:${g.key}`, gardenId: garden.id }, g, 0, alert, input.nowMs);
  });

  const byRank = (a: SensorBadge, b: SensorBadge) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { places: places.sort(byRank), garden: gardenBadges.sort(byRank) };
}

// ---- placement --------------------------------------------------------------------------

/** Badge height and its gap above the place's bounds (screen px). */
export const BADGE_H = 22;
export const BADGE_GAP = 4;
const CHAR_PX = 6.8;

/** A badge's estimated width in screen px: padding, icon, value text and the "+n" count. */
export function badgeWidth(text: string, more: number): number {
  return Math.ceil(8 + 14 + 4 + text.length * CHAR_PX + (more > 0 ? 4 + `+${more}`.length * CHAR_PX : 0) + 8);
}

export interface BadgeCandidate {
  key: string;
  rank: number;
  alert: boolean;
  /** The place's rotated bounds in world cm. */
  box: Rect;
  /** Estimated screen width (badgeWidth). */
  width: number;
}

export interface PlacedBadge {
  key: string;
  /** World anchor: the top centre of the place's bounds (the badge sits above it, screen-scaled). */
  x: number;
  y: number;
  width: number;
}

/**
 * Where the badges go at scale `s` (px per cm): above each place's bounds,
 * centred, in priority order (alerts first). Left out are badges of places
 * narrower than a bed name needs (MAP_NAME_MIN_PX, the zoom at which bed
 * names hide; alerts stay), and badges that would cover a badge already
 * placed or an obstacle (bed names, in screen px). Pure (tests).
 *
 * `s` is the scale the overlaps are judged at; `lodS` the one for the
 * bed-name rule (default `s`). The map passes the smallest scale of the
 * zoom bucket as `s` (badges keep their screen size while the places shrink,
 * so what is apart there is apart over the whole bucket) and the bucket's
 * own scale as `lodS`, the one bed names hide at.
 */
export function placeBadges(candidates: readonly BadgeCandidate[], s: number, obstacles: readonly Rect[] = [], lodS = s): { placed: PlacedBadge[]; hidden: string[] } {
  const placed: PlacedBadge[] = [];
  const taken: Rect[] = [];
  const hidden: string[] = [];
  const order = [...candidates].sort((a, b) => a.rank - b.rank || b.box.width * b.box.height - a.box.width * a.box.height || (a.key < b.key ? -1 : 1));
  for (const c of order) {
    const bw = c.box.width * lodS;
    if (bw < MAP_NAME_MIN_PX && !c.alert) {
      hidden.push(c.key);
      continue;
    }
    const cx = (c.box.x + c.box.width / 2) * s;
    const r: Rect = { x: cx - c.width / 2, y: c.box.y * s - BADGE_GAP - BADGE_H, width: c.width, height: BADGE_H };
    if (taken.some((o) => overlaps(o, r)) || obstacles.some((o) => overlaps(o, r))) {
      hidden.push(c.key);
      continue;
    }
    taken.push(r);
    placed.push({ key: c.key, x: c.box.x + c.box.width / 2, y: c.box.y, width: c.width });
  }
  return { placed, hidden };
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
