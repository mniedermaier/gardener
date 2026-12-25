export interface WaterEntry {
  id: string;
  bedId: string;
  gardenId: string;
  date: string;
  liters: number;
  method: "manual" | "hose" | "drip" | "sprinkler" | "rain";
  duration?: number; // minutes
  notes?: string;
  /**
   * The irrigation run this entry logs (`<sensorId>@<started ISO>`, docs/design/iot.md §8):
   * the water page offers a run as a suggestion until an entry with its id exists.
   */
  irrigationRunId?: string;
}
