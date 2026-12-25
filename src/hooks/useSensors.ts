import { useEffect } from "react";
import { addSensorConsumer, useSensorEntry, useSensorsAvailable, type SensorCacheEntry } from "@/lib/sensors";

/**
 * The sensor list of the configured backend, polled while the component is
 * mounted and the page visible (lib/sensors.ts). Without a backend URL it
 * sends nothing and reports "not available". `discover`: also ask Home
 * Assistant for new entities (Settings → Sensors only).
 */
export function useSensors(backendUrl: string | null, opts: { discover?: boolean } = {}): SensorCacheEntry & { available: boolean } {
  const discover = !!opts.discover;
  useEffect(() => {
    if (!backendUrl) return;
    return addSensorConsumer(backendUrl, { discover });
  }, [backendUrl, discover]);
  const entry = useSensorEntry(backendUrl);
  const available = useSensorsAvailable(backendUrl);
  return { ...entry, available };
}
