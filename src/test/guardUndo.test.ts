import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { useStore } from "@/store";
import { guardUndo } from "@/hooks/useUndo";
import { applySnapshot } from "@/hooks/useBackendSync";

/** guardUndo + syncEpoch (design §4.5): an undo recorded before a sync adopt or merge must not run. */

beforeEach(() => {
  useStore.setState({ gardens: [], seasonArchives: [], syncEpoch: 0 });
});

describe("guardUndo", () => {
  it("runs the undo while the epoch is unchanged", () => {
    const fn = vi.fn();
    const stale = vi.fn();
    const undo = guardUndo(fn, stale);
    useStore.getState().addGarden("unrelated local edit");
    undo();
    expect(fn).toHaveBeenCalledOnce();
    expect(stale).not.toHaveBeenCalled();
  });

  it("does nothing and reports it after sync adopted a snapshot", () => {
    const fn = vi.fn();
    const stale = vi.fn();
    const undo = guardUndo(fn, stale);
    applySnapshot({ gardens: [] }, "adopt");
    undo();
    expect(fn).not.toHaveBeenCalled();
    expect(stale).toHaveBeenCalledOnce();
  });

  it("also after a merge", () => {
    const fn = vi.fn();
    const undo = guardUndo(fn);
    applySnapshot({ harvests: [] }, "merge");
    undo();
    expect(fn).not.toHaveBeenCalled();
  });

  it("an undo created after the sync works again", () => {
    applySnapshot({ gardens: [] }, "adopt");
    const fn = vi.fn();
    guardUndo(fn)();
    expect(fn).toHaveBeenCalledOnce();
  });

  it("syncEpoch is not persisted", () => {
    const source = readFileSync("src/store/index.ts", "utf8");
    const start = source.indexOf("const PERSISTED_KEYS");
    const keys = source.slice(start, source.indexOf("] as const", start));
    expect(keys).toContain("gardens");
    expect(keys).not.toContain("syncEpoch");
  });
});

describe("every toast undo goes through guardUndo", () => {
  // Insert-only restores put back what the user just deleted and cannot overwrite synced data.
  const EXEMPT = /^\(\) => (restoreBed|restoreGarden)\(/;

  for (const file of ["src/components/planner/GardenPlanner.tsx", "src/components/planner/usePlanActions.ts", "src/components/planner/GuildPicker.tsx", "src/hooks/usePlantingLifecycle.ts"]) {
    it(file, () => {
      const source = readFileSync(file, "utf8");
      const actions = [...source.matchAll(/action:\s*\{\s*label:\s*t\("common\.undo"\),\s*onClick:\s*([^\n]+)/g)].map((m) => m[1].trim());
      expect(actions.length, "the regex still finds the undo actions").toBeGreaterThan(0);
      const unguarded = actions.filter((a) => !a.startsWith("guardUndo(") && !EXEMPT.test(a));
      expect(unguarded).toEqual([]);
      // Every toast action of these files is either an undo or the "Plan after" offer (not an undo).
      const allActions = [...source.matchAll(/action:\s*\{\s*label:\s*t\("([^"]+)"/g)].map((m) => m[1]);
      expect(allActions.filter((k) => k !== "common.undo" && k !== "planner.plan.planAfter")).toEqual([]);
    });
  }

  it("GardenPlanner keeps exactly the two insert-only restores unguarded", () => {
    const source = readFileSync("src/components/planner/GardenPlanner.tsx", "utf8");
    const actions = [...source.matchAll(/action:\s*\{\s*label:\s*t\("common\.undo"\),\s*onClick:\s*([^\n]+)/g)].map((m) => m[1].trim());
    expect(actions.filter((a) => EXEMPT.test(a)).map((a) => a.match(EXEMPT)![1]).sort()).toEqual(["restoreBed", "restoreGarden"]);
  });
});
