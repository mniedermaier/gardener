import type { SeedItem } from "@/types/seed";

/**
 * Shops already entered for bought seed, for the "Gekauft bei" suggestions:
 * most used first (ties alphabetical), each name once regardless of case and
 * surrounding spaces, shown in its most used spelling.
 */
export function shopSuggestions(seeds: readonly Pick<SeedItem, "source" | "shopName">[]): string[] {
  const groups = new Map<string, { count: number; spellings: Map<string, number> }>();
  for (const s of seeds) {
    const name = s.source === "shop" ? s.shopName?.trim() : undefined;
    if (!name) continue;
    const key = name.toLocaleLowerCase();
    const g = groups.get(key) ?? { count: 0, spellings: new Map<string, number>() };
    g.count++;
    g.spellings.set(name, (g.spellings.get(name) ?? 0) + 1);
    groups.set(key, g);
  }
  const mostUsedFirst = (a: [string, number], b: [string, number]) => b[1] - a[1] || a[0].localeCompare(b[0]);
  return [...groups.values()]
    .map((g) => ({ count: g.count, name: [...g.spellings.entries()].sort(mostUsedFirst)[0][0] }))
    .sort((a, b) => mostUsedFirst([a.name, a.count], [b.name, b.count]))
    .map((g) => g.name);
}
