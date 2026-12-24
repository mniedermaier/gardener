export interface HarvestEntry {
  id: string;
  gardenId: string;
  bedId: string;
  plantId: string;
  /**
   * The planting the harvest came from (design §6.3), set by the planner's
   * "Log harvest" link. Optional: older entries are attributed by
   * lib/analytics.ts attributeHarvest, which never writes it back.
   */
  plantingId?: string;
  date: string;
  weightGrams?: number;
  count?: number;
  /** Optional: unrated harvests do not pull the average (no preset "Sehr gut"). */
  quality?: 1 | 2 | 3 | 4 | 5;
  notes?: string;
}
