import { describe, expect, it } from "vitest";
import { bottomTabForPath } from "@/components/layout/navigation";

describe("bottomTabForPath", () => {
  it("lights the tab of the page's section", () => {
    expect(bottomTabForPath("/")).toBe("today");
    expect(bottomTabForPath("/weather")).toBe("today");
    expect(bottomTabForPath("/tasks")).toBe("tasks");
    expect(bottomTabForPath("/calendar")).toBe("tasks");
    expect(bottomTabForPath("/harvest")).toBe("harvest");
    expect(bottomTabForPath("/planner")).toBe("planner");
    expect(bottomTabForPath("/import")).toBe("planner");
  });

  it("lights \"Mehr\" for pages without a tab of their own", () => {
    for (const p of ["/plants", "/companions", "/livestock", "/livestock/a1", "/expenses", "/journal", "/settings", "/sufficiency"]) {
      expect(bottomTabForPath(p)).toBe("more");
    }
  });
});

describe("season review in the navigation", () => {
  it("is a tab of the self-sufficiency section (Analysis group)", async () => {
    const { SECTIONS, sectionIdForPath, activeTabPath } = await import("@/components/layout/navigation");
    expect(sectionIdForPath("/analytics")).toBe("sufficiency");
    expect(SECTIONS.sufficiency.map((tab) => tab.to)).toContain("/analytics");
    expect(activeTabPath("sufficiency", "/analytics")).toBe("/analytics");
    expect(bottomTabForPath("/analytics")).toBe("more");
  });
});
