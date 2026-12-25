/**
 * A sync payload of a long-time, heavy user, in the shape the app's
 * buildPayload (src/hooks/useBackendSync.ts) sends: three gardens of 20 beds
 * with ten seasons of plantings each, and ten years of records. Used to size
 * BODY_LIMITS.sync and to check that such a snapshot still syncs.
 *
 * The app keeps all of this in one localStorage entry (~5 MiB per origin, also
 * inside the native WebView), so a real snapshot cannot grow much past it.
 */

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const date = (year: number, i: number) => `${year}-${pad((i % 12) + 1)}-${pad((i % 28) + 1)}`;
const stamp = (year: number, i: number) => `${date(year, i)}T08:${pad(i % 60)}:00.000Z`;
const id = (prefix: string, ...parts: number[]) => `${prefix}-${parts.join("-")}-lzx3k9q2`;
// Free text with umlauts: they take two bytes in UTF-8 but one character in localStorage.
const prose = (chars: number) =>
  "Tomaten gegossen, Mulch erneuert, Schnecken abgesammelt. Die Bohnen blühen früh; Gurken brauchen Rankhilfe. "
    .repeat(Math.ceil(chars / 108))
    .slice(0, chars);

const PLANTS = ["tomato", "carrot", "lettuce", "bean", "cucumber", "zucchini", "onion", "garlic", "potato", "kale"];
const SEASONS = 10;
const FIRST_YEAR = 2017;

function bed(g: number, b: number) {
  const width = 10;
  const height = 4;
  const plantings = [];
  for (let s = 0; s < SEASONS; s++) {
    const year = FIRST_YEAR + s;
    for (let p = 0; p < 8; p++) {
      plantings.push({
        id: id("pl", g, b, s, p),
        plantId: PLANTS[(b + p + s) % PLANTS.length],
        variety: p % 2 ? "Ochsenherz" : undefined,
        notes: p % 3 === 0 ? prose(80) : undefined,
        cells: [`${p}-0`, `${p}-1`, `${p}-2`, `${p}-3`],
        status: s === SEASONS - 1 ? "planted" : "cleared",
        plannedDate: date(year, p),
        plantedDate: date(year, p + 1),
        clearedDate: s === SEASONS - 1 ? undefined : date(year, p + 4),
        method: p % 2 ? "transplant" : "direct",
        season: String(year),
        updatedAt: stamp(year, p),
      });
    }
  }
  const cells = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      cells.push({ cellX: x, cellY: y, plantId: PLANTS[(x + b) % PLANTS.length], plantedDate: date(2026, x), plantingId: id("pl", g, b, SEASONS - 1, x % 8) });
    }
  }
  return {
    id: id("bed", g, b),
    name: `Beet ${b + 1}`,
    x: (b % 5) * 12,
    y: Math.floor(b / 5) * 6,
    width,
    height,
    cells,
    plantings,
    paths: ["0-0", "9-3"],
    environmentType: b % 7 === 0 ? "greenhouse" : "outdoor",
    ...(b % 7 === 0 && {
      greenhouseConfig: { material: "glass", heated: false, ventilation: "manual", minTempC: 2, maxTempC: 35, frostProtectionWeeks: 4 },
    }),
  };
}

export function heavySnapshot() {
  const gardens = [0, 1, 2].map((g) => ({
    id: id("garden", g),
    name: `Garten ${g + 1}`,
    beds: Array.from({ length: 20 }, (_, b) => bed(g, b)),
    season: "2026",
    createdAt: stamp(FIRST_YEAR, g),
    updatedAt: stamp(2026, g),
    site: { version: 1, image: { ref: "photo:site-abcdefgh12" }, objects: [] },
  }));
  const gardenId = (i: number) => id("garden", i % 3);
  const bedId = (i: number) => id("bed", i % 3, i % 20);
  const years = (perYear: number, make: (year: number, i: number) => unknown) =>
    Array.from({ length: SEASONS * perYear }, (_, i) => make(FIRST_YEAR + Math.floor(i / perYear), i));

  return {
    gardens,
    tasks: years(200, (year, i) => ({
      id: id("task", i), gardenId: gardenId(i), bedId: bedId(i), plantId: PLANTS[i % 10], type: "water",
      title: "Beet gießen", description: i % 4 === 0 ? prose(120) : undefined, dueDate: date(year, i),
      completedDate: year < 2026 ? date(year, i) : null, source: "plan", plantingId: id("pl", i % 3, i % 20, 0, i % 8),
      generatedKey: `${id("pl", i % 3, i % 20, 0, i % 8)}:water:${i}`,
    })),
    harvests: years(300, (year, i) => ({
      id: id("harvest", i), gardenId: gardenId(i), bedId: bedId(i), plantId: PLANTS[i % 10],
      plantingId: id("pl", i % 3, i % 20, year - FIRST_YEAR, i % 8), date: date(year, i), weightGrams: 250 + (i % 900), rating: 1 + (i % 5),
      notes: i % 5 === 0 ? prose(60) : undefined,
    })),
    journalEntries: years(100, (year, i) => ({
      id: id("journal", i), gardenId: gardenId(i), date: date(year, i), title: "Rundgang", text: prose(600),
      tags: ["watering", "pests"], bedId: bedId(i),
    })),
    expenses: years(120, (year, i) => ({
      id: id("expense", i), date: date(year, i), category: "seeds", amount: 3.5 + (i % 40), description: "Saatgut Tomaten", gardenId: gardenId(i),
    })),
    seeds: Array.from({ length: 300 }, (_, i) => ({
      id: id("seed", i), plantId: PLANTS[i % 10], variety: "Sorte", quantity: 50, unit: "seeds", purchaseDate: date(2024, i),
      expiryDate: date(2028, i), supplier: "Bingenheimer", notes: prose(80),
    })),
    soilTests: years(12, (year, i) => ({ id: id("soil", i), gardenId: gardenId(i), bedId: bedId(i), date: date(year, i), ph: 6.5, nitrogen: 3, phosphorus: 2, potassium: 4, notes: prose(80) })),
    amendments: years(30, (year, i) => ({ id: id("amend", i), gardenId: gardenId(i), bedId: bedId(i), date: date(year, i), type: "compost", amount: 20, unit: "l" })),
    pests: years(40, (year, i) => ({ id: id("pest", i), gardenId: gardenId(i), bedId: bedId(i), plantId: PLANTS[i % 10], date: date(year, i), type: "aphids", severity: "low", treatment: prose(80), resolved: true })),
    waterEntries: years(300, (year, i) => ({ id: id("water", i), gardenId: gardenId(i), bedId: bedId(i), date: stamp(year, i), liters: 10 + (i % 30), source: "manual" })),
    animals: Array.from({ length: 30 }, (_, i) => ({ id: id("animal", i), type: "chicken", name: `Huhn ${i}`, breed: "Sussex", count: 1, acquiredDate: date(2020, i) })),
    animalProducts: years(250, (year, i) => ({ id: id("product", i), animalId: id("animal", i % 30), date: date(year, i), type: "eggs", quantity: 1 + (i % 6) })),
    feedEntries: years(100, (year, i) => ({ id: id("feed", i), animalId: id("animal", i % 30), date: date(year, i), feedType: "Legekorn", amountKg: 5, cost: 4.2 })),
    healthEvents: years(20, (year, i) => ({ id: id("health", i), animalId: id("animal", i % 30), date: date(year, i), type: "deworming", notes: prose(80) })),
    pantryItems: Array.from({ length: 300 }, (_, i) => ({ id: id("pantry", i), name: "Tomatensoße", plantId: PLANTS[i % 10], method: "canning", quantity: 6, unit: "jars", date: date(2026, i) })),
    customPlants: Array.from({ length: 30 }, (_, i) => ({ id: id("custom", i), displayName: `Eigene Pflanze ${i}`, family: "Solanaceae", spacingCm: 40, daysToMaturity: 70, notes: prose(200) })),
    seasonArchives: [],
    settings: { locale: "de", lastFrostDate: "05-15", gridCellSizeCm: 30, locationLat: 48.1, locationLon: 11.6, locationName: "München", theme: "system", unitSystem: "metric", currency: "EUR" },
  };
}
