import { describe, it, expect } from "vitest";
import { shopSuggestions } from "@/lib/seedShops";
import type { SeedItem } from "@/types/seed";

const shop = (shopName?: string, source: SeedItem["source"] = "shop") => ({ source, shopName });

describe("shopSuggestions", () => {
  it("lists the most used shop first, ties alphabetically", () => {
    expect(shopSuggestions([shop("Dreschflegel"), shop("Bingenheimer"), shop("Sativa"), shop("Bingenheimer")]))
      .toEqual(["Bingenheimer", "Dreschflegel", "Sativa"]);
  });

  it("merges names that differ only in case or spaces, in the most used spelling", () => {
    expect(shopSuggestions([shop("bingenheimer"), shop(" Bingenheimer "), shop("Bingenheimer")])).toEqual(["Bingenheimer"]);
  });

  it("ignores empty names and seed that was not bought", () => {
    expect(shopSuggestions([shop(""), shop("  "), shop(undefined), shop("Nachbar", "gifted")])).toEqual([]);
  });
});
