import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";

const builtinPlants = plantsData as Plant[];

/** Built-in plus custom plants (custom ones override), as usePlantMap, for code outside React. */
export function plantMapOf(customPlants: readonly Plant[]): Map<string, Plant> {
  const map = new Map<string, Plant>();
  for (const p of builtinPlants) map.set(p.id, p);
  for (const p of customPlants) map.set(p.id, p);
  return map;
}
