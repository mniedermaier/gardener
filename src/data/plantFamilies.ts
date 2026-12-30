import plants from "@/data/plants.json";
import type { PlantCategory } from "@/types/plant";

export type PlantFamily =
  | "solanaceae"    // Nachtschattengewächse: Tomate, Paprika, Kartoffel
  | "cucurbitaceae" // Kürbisgewächse: Zucchini, Gurke, Kürbis
  | "fabaceae"      // Hülsenfrüchte: Bohne, Erbse
  | "brassicaceae"  // Kreuzblütler: Kohl, Brokkoli, Kohlrabi, Radieschen
  | "apiaceae"      // Doldenblütler: Karotte, Sellerie, Fenchel, Petersilie, Dill
  | "amaryllidaceae"// Lauchgewächse: Zwiebel, Knoblauch, Lauch, Schnittlauch
  | "asteraceae"    // Korbblütler: Kopfsalat, Sonnenblume
  | "chenopodiaceae"// Gänsefußgewächse: Spinat, Rote Bete, Mangold
  | "poaceae"       // Süßgräser: Mais
  | "lamiaceae"     // Lippenblütler: Basilikum, Minze, Rosmarin, Thymian
  | "rosaceae"      // Rosengewächse: Erdbeere, Himbeere
  | "ericaceae"     // Heidekrautgewächse: Heidelbeere
  | "grossulariaceae" // Stachelbeergewächse: Johannisbeere, Stachelbeere
  | "caprifoliaceae" // Geißblattgewächse (früher Baldriangewächse): Feldsalat
  | "other";

export const plantFamilyMap: Record<string, PlantFamily> = {
  tomato: "solanaceae",
  pepper: "solanaceae",
  potato: "solanaceae",
  zucchini: "cucurbitaceae",
  cucumber: "cucurbitaceae",
  pumpkin: "cucurbitaceae",
  bean: "fabaceae",
  pea: "fabaceae",
  cabbage: "brassicaceae",
  broccoli: "brassicaceae",
  cauliflower: "brassicaceae",
  kohlrabi: "brassicaceae",
  kale: "brassicaceae",
  radish: "brassicaceae",
  turnip: "brassicaceae",
  carrot: "apiaceae",
  celery: "apiaceae",
  fennel: "apiaceae",
  parsley: "apiaceae",
  dill: "apiaceae",
  onion: "amaryllidaceae",
  garlic: "amaryllidaceae",
  leek: "amaryllidaceae",
  chives: "amaryllidaceae",
  lettuce: "asteraceae",
  sunflower: "asteraceae",
  alyssum: "brassicaceae",
  calendula: "asteraceae",
  celosia: "chenopodiaceae",
  china_aster: "asteraceae",
  cornflower: "asteraceae",
  cosmos: "asteraceae",
  crimson_clover: "fabaceae",
  dahlia: "asteraceae",
  french_marigold: "asteraceae",
  impatiens: "other",
  lavender: "lamiaceae",
  nasturtium: "other",
  ornamental_salvia: "lamiaceae",
  pansy: "other",
  peony: "other",
  petunia: "solanaceae",
  ranunculus: "other",
  signet_marigold: "asteraceae",
  snapdragon: "other",
  statice: "other",
  stock: "brassicaceae",
  strawflower: "asteraceae",
  sweet_pea: "fabaceae",
  zinnia: "asteraceae",
  spinach: "chenopodiaceae",
  beetroot: "chenopodiaceae",
  chard: "chenopodiaceae",
  corn: "poaceae",
  basil: "lamiaceae",
  mint: "lamiaceae",
  rosemary: "lamiaceae",
  thyme: "lamiaceae",
  strawberry: "rosaceae",
  raspberry: "rosaceae",
  blueberry: "ericaceae",
  currant: "grossulariaceae",
  gooseberry: "grossulariaceae",
  eggplant: "solanaceae",
  arugula: "brassicaceae",
  squash: "cucurbitaceae",
  asparagus: "other",
  lambs_lettuce: "caprifoliaceae", // Feldsalat: Geißblattgewächse (früher Baldriangewächse), fruchtfolgeneutral
  winter_purslane: "other", // Winterportulak: Quellkrautgewächse (Montiaceae), fruchtfolgeneutral
  pak_choi: "brassicaceae",
  endive: "asteraceae",
};

/**
 * Muted categorical palette (mid lightness, low chroma) that reads on white
 * and on the dark surface alike. Neighbours in the rotation order get clearly
 * different hues; meaning is always repeated in text next to the swatch.
 */
export const familyColors: Record<PlantFamily, string> = {
  solanaceae: "#c0675c",
  cucurbitaceae: "#c9a54e",
  fabaceae: "#8f7fb8",
  brassicaceae: "#5c8fab",
  apiaceae: "#d38b5d",
  amaryllidaceae: "#98a65f",
  asteraceae: "#5fa384",
  chenopodiaceae: "#a95f80",
  poaceae: "#b3a387",
  lamiaceae: "#6f9c9c",
  rosaceae: "#d0919b",
  ericaceae: "#6c7fb5",
  grossulariaceae: "#8b6a8f",
  caprifoliaceae: "#7fa86a",
  other: "#a6a297",
};

export const familyNameKeys: Record<PlantFamily, { de: string; en: string }> = {
  solanaceae: { de: "Nachtschattengewächse", en: "Nightshades" },
  cucurbitaceae: { de: "Kürbisgewächse", en: "Cucurbits" },
  fabaceae: { de: "Hülsenfrüchte", en: "Legumes" },
  brassicaceae: { de: "Kreuzblütler", en: "Brassicas" },
  apiaceae: { de: "Doldenblütler", en: "Umbellifers" },
  amaryllidaceae: { de: "Lauchgewächse", en: "Alliums" },
  asteraceae: { de: "Korbblütler", en: "Composites" },
  chenopodiaceae: { de: "Gänsefußgewächse", en: "Amaranths" },
  poaceae: { de: "Süßgräser", en: "Grasses" },
  lamiaceae: { de: "Lippenblütler", en: "Mints" },
  rosaceae: { de: "Rosengewächse", en: "Rose family" },
  ericaceae: { de: "Heidekrautgewächse", en: "Heathers" },
  grossulariaceae: { de: "Stachelbeergewächse", en: "Gooseberry family" },
  caprifoliaceae: { de: "Geißblattgewächse (Feldsalat)", en: "Honeysuckle family (lamb's lettuce)" },
  other: { de: "Sonstige", en: "Other" },
};

// Recommended rotation order: heavy feeders -> medium -> light/legumes -> rest
export const rotationGroups = [
  { families: ["solanaceae", "cucurbitaceae"] as PlantFamily[], label: { de: "Starkzehrer", en: "Heavy feeders" } },
  { families: ["brassicaceae", "apiaceae", "asteraceae"] as PlantFamily[], label: { de: "Mittelzehrer", en: "Medium feeders" } },
  { families: ["chenopodiaceae", "amaryllidaceae"] as PlantFamily[], label: { de: "Schwachzehrer", en: "Light feeders" } },
  { families: ["fabaceae"] as PlantFamily[], label: { de: "Bodenverbesserer", en: "Soil improvers" } },
];

/**
 * Seasons a family should stay out of a cell before it returns (crop rotation,
 * lib/occupancy.ts rotationBreak): soil-borne diseases and pests of these
 * families persist (clubroot, nematodes, onion white rot, carrot fly …).
 * Families not listed use DEFAULT_ROTATION_BREAK_YEARS.
 */
export const ROTATION_BREAK_YEARS: Partial<Record<PlantFamily, number>> = {
  brassicaceae: 4,
  solanaceae: 3,
  fabaceae: 4,
  amaryllidaceae: 3,
  apiaceae: 3,
};

export const DEFAULT_ROTATION_BREAK_YEARS = 2;

export function rotationBreakYears(family: PlantFamily): number {
  return ROTATION_BREAK_YEARS[family] ?? DEFAULT_ROTATION_BREAK_YEARS;
}

/**
 * Family of any plant: the catalogue mapping for built-in plants, the family a
 * custom plant was given in its form, otherwise "other".
 */
export function familyOf(plantId: string, plant?: { family?: PlantFamily }): PlantFamily {
  return (Object.hasOwn(plantFamilyMap, plantId) ? plantFamilyMap[plantId] : undefined) ?? plant?.family ?? "other";
}

/** A botanical family can occur under more than one garden category. */
const familiesByCategory: Record<PlantCategory, Set<PlantFamily>> = {
  vegetable: new Set(),
  fruit: new Set(["rosaceae", "cucurbitaceae"]),
  berry: new Set(),
  herb: new Set(),
  flower: new Set(),
};
for (const { id, category } of plants) {
  const family = familyOf(id);
  if (family !== "other") familiesByCategory[category as PlantCategory].add(family);
}

export function familiesForCategory(category: PlantCategory | ""): readonly PlantFamily[] {
  return category ? [...familiesByCategory[category]] : [];
}
