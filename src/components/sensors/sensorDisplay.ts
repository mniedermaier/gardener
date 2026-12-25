import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { BatteryMedium, CloudDrizzle, CloudRain, Droplets, Gauge, Thermometer, ToggleRight, Waves, Wind, type LucideIcon } from "lucide-react";
import { useFormat } from "@/hooks/useFormat";
import type { SensorKind } from "@/types/sensor";

/** One icon per sensor kind (Settings › Sensors, the bed panel). */
export const KIND_ICON: Record<SensorKind, LucideIcon> = {
  soil_moisture: Droplets,
  temperature: Thermometer,
  humidity: Wind,
  rain: CloudRain,
  rain_rate: CloudDrizzle,
  battery: BatteryMedium,
  water_volume: Gauge,
  water_flow: Waves,
  valve: ToggleRight,
};

/** A sensor value in the user's units (canonical metric in, §3.4). */
export function useValueText() {
  const { t } = useTranslation();
  const f = useFormat();
  return useCallback((kind: SensorKind | null, value: number) => {
    switch (kind) {
      case "soil_moisture":
      case "humidity":
      case "battery":
        return f.formatPercent(value / 100);
      case "temperature":
        return f.formatTemperature(value);
      case "rain":
        return f.formatRain(value);
      case "rain_rate":
        return f.formatRainRate(value);
      case "water_volume":
        return f.formatVolume(value);
      case "water_flow":
        return f.formatFlow(value);
      case "valve":
        return value >= 1 ? t("sensors.valve.open") : t("sensors.valve.closed");
      default:
        return f.formatNumber(value);
    }
  }, [f, t]);
}
