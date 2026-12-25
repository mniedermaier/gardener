import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { usePlantMap } from "@/hooks/usePlants";
import { useSensors } from "@/hooks/useSensors";
import { useIrrigationRuns, useSensorSeries, valvesOf } from "@/lib/sensors";
import {
  alertSeriesIds, assignedSensors, getMoistureGaps, getSensorAlerts, getSensorFacts, mergeMeasuredFrost,
  type GardenSensorFacts, type MoistureGap,
} from "@/lib/sensorAlerts";
import { groupAlerts, type AlertGroup, type WeatherAlert } from "@/lib/weatherAlerts";
import { useWeatherAlerts } from "@/components/weather/alerts";
import type { WeatherForecastItem } from "@/types/weather";
import type { SeriesDto } from "@/types/sensor";

export interface SensorAlertState {
  /** A backend with sensors, and at least one sensor in use has a place this device has: Heute shows the sensor card. */
  shown: boolean;
  alerts: WeatherAlert[];
  gaps: MoistureGap[];
  facts: GardenSensorFacts[];
  /** When the sensor list was fetched (ms): ages and rules are as of then, so rendering stays pure. */
  fetchedAt: number;
}

const EMPTY: SensorAlertState = { shown: false, alerts: [], gaps: [], facts: [], fetchedAt: 0 };
const NO_SERIES: readonly string[] = [];

/**
 * The sensor alerts and the sensor card's facts (lib/sensorAlerts.ts) for
 * the configured backend: the polled list plus one request for the 24 h
 * hourly series of every assigned moisture, greenhouse and rain sensor
 * (§9.4), and the irrigation runs when a valve is in use. Without a backend
 * URL nothing is asked and nothing is shown.
 */
export function useSensorAlerts(): SensorAlertState {
  const { backendUrl, gardens, config } = useStore(useShallow((s) => ({ backendUrl: s.backendUrl, gardens: s.gardens, config: s.alerts })));
  const plants = usePlantMap();
  const entry = useSensors(backendUrl);
  const sensors = entry.available ? entry.data?.sensors : undefined;
  const ids = useMemo(() => (sensors ? alertSeriesIds(sensors, gardens) : NO_SERIES), [sensors, gardens]);
  const seriesEntry = useSensorSeries(entry.available ? backendUrl : null, ids, 1);
  // The last answered series of this backend: when the ids change (a sensor assigned, a bed added) the
  // new key starts idle, and the alerts keep judging on the previous hours meanwhile instead of vanishing.
  // Only the very first load waits. Derived state, adjusted during render (no effect, no extra commit).
  const [kept, setKept] = useState<{ url: string | null; series: SeriesDto[] } | null>(null);
  if (seriesEntry.status !== "idle" && seriesEntry.series && (kept?.series !== seriesEntry.series || kept.url !== backendUrl)) {
    setKept({ url: backendUrl, series: seriesEntry.series });
  }
  const answered = seriesEntry.series ?? (kept?.url === backendUrl ? kept.series : null);
  // Irrigation runs (§8): asked only when a valve is in use; shared with the water page and the bed panel.
  const runsEntry = useIrrigationRuns(entry.available ? backendUrl : null, sensors);
  const runs = runsEntry.runs;
  return useMemo(() => {
    if (!sensors || assignedSensors(sensors, gardens).length === 0) return EMPTY;
    const series = new Map<string, SeriesDto>((answered ?? []).map((s) => [s.id, s]));
    const input = { sensors, series, gardens, plants, config, runs: runs ?? [] };
    const nowMs = entry.fetchedAt;
    // Until the first series answer the replay would judge on the current value alone: only the server's verdicts then.
    // The same for the first runs answer when a valve is in use (a dry bed's task waits for its irrigation).
    const seriesReady = ids.length === 0 || seriesEntry.status !== "idle" || answered !== null;
    const runsReady = runs !== null || runsEntry.status !== "idle" || valvesOf(assignedSensors(sensors, gardens)).length === 0;
    const alerts = getSensorAlerts(input, nowMs).filter((a) => (seriesReady && runsReady) || a.type === "sensor_silent");
    return { shown: true, alerts, gaps: getMoistureGaps(input, nowMs), facts: getSensorFacts(input, nowMs), fetchedAt: nowMs };
  }, [sensors, gardens, plants, config, seriesEntry.status, answered, ids, entry.fetchedAt, runs, runsEntry.status]);
}

/**
 * Forecast and sensor alerts together (docs/design/iot.md §10.3, §10.7).
 * `forecast` is given only while the forecast card renders (weather ready),
 * so cold warnings exist only then: a measured greenhouse frost is folded
 * into the forecast's cold warning of the same bed and left out of the
 * sensor alerts, so it appears once. Without a forecast every sensor alert
 * stays in `sensor`.
 */
export function useGardenAlerts(forecast: WeatherForecastItem[] | undefined): {
  weather: { alerts: WeatherAlert[]; groups: AlertGroup[] };
  sensor: WeatherAlert[];
  sensorState: SensorAlertState;
} {
  const sensorState = useSensorAlerts();
  // Rain a whole-garden sensor measured in the last 24 h (the wettest garden): the watering advice says what fell (PR 6).
  const rain = sensorState.facts.reduce<number | undefined>((m, g) => (g.rain24h !== undefined ? Math.max(m ?? 0, g.rain24h) : m), undefined);
  const weather = useWeatherAlerts(forecast, rain);
  return useMemo(() => {
    const merged = mergeMeasuredFrost(weather.alerts, sensorState.alerts);
    return { weather: { alerts: merged.weather, groups: groupAlerts(merged.weather) }, sensor: merged.sensor, sensorState };
  }, [weather.alerts, sensorState]);
}
