import { test } from "node:test";
import assert from "node:assert/strict";
import { IOT_LIMITS } from "../limits.js";
import { MERGE_S, NO_FLOW_WINDOW_S, RunDetector, SETTLE_S, TOO_LONG_S, type Companions, type RunRow } from "./runs.js";

/** The run state machine on its own (docs/design/iot.md §8): sequences of valve, flow and meter values. */

const VALVE = 1;
const FLOW = 2;
const METER = 3;
const T0 = 1_800_000_000;

function setup(companions: Companions = {}) {
  const values = new Map<number, { value: number; known: boolean }>();
  const warnings: string[] = [];
  const d = new RunDetector({ companions: () => companions, current: (sid) => values.get(sid) ?? null, warn: (m) => warnings.push(m) });
  d.track(VALVE, T0, { known: 0 });
  /** Live valve changes at T0 + seconds. */
  const open = (s: number) => d.valve(VALVE, T0 + s, 1, { canStart: true }, T0 + s);
  const close = (s: number) => d.valve(VALVE, T0 + s, 0, { canStart: true }, T0 + s);
  const runs = (s: number) => d.live(T0 + s).map((r) => ({ ...r, started: r.started - T0, ended: r.ended === null ? null : r.ended - T0 }));
  return { d, values, warnings, open, close, runs };
}

test("a run starts at an observed 0 → 1 and ends at 1 → 0", () => {
  const { open, close, runs } = setup();
  open(10);
  assert.deepEqual(runs(20), [{ sid: VALVE, started: 10, ended: null, liters: null, outcome: "running" }]);
  close(610);
  assert.deepEqual(runs(620), [{ sid: VALVE, started: 10, ended: 610, liters: null, outcome: "ok" }]);
});

test("unknown states start nothing: the first value after accept, a value after a gap, a change that may not start one", () => {
  const { d, open, close, runs } = setup();
  d.track(VALVE, T0); // just accepted: state unknown
  open(10);
  close(100);
  assert.deepEqual(runs(110), [], "the first value (open) only sets the state");
  // A snapshot or retained state: the change was not witnessed.
  d.valve(VALVE, T0 + 200, 1, { canStart: false }, T0 + 200);
  close(300);
  assert.deepEqual(runs(310), []);
  // After a gap the state is unknown again.
  d.gap(VALVE, T0 + 400, T0 + 400);
  open(500);
  assert.deepEqual(runs(510), []);
  close(600);
  open(700);
  assert.equal(runs(710).length, 1, "closed, then opened: a run");
});

test("a gap during a run ends it as offline at the gap's time", () => {
  const { d, open, close, runs } = setup();
  open(0);
  d.gap(VALVE, T0 + 300, T0 + 300);
  assert.deepEqual(runs(310), [{ sid: VALVE, started: 0, ended: 300, liters: null, outcome: "offline" }]);
  close(310);
  open(340);
  assert.deepEqual(runs(350).map((r) => [r.started, r.outcome]), [[0, "offline"], [340, "running"]], "an offline run is never continued, even within the merge window");
});

test("Home Assistant's own time ends a run (a close learnt late is not stretched), never before its start", () => {
  const { d, open, runs } = setup();
  open(0);
  d.valve(VALVE, T0 + 3000, 0, { canStart: true, endTs: T0 + 900 }, T0 + 3000);
  assert.equal(runs(3000)[0].ended, 900);
  open(5000);
  d.valve(VALVE, T0 + 5100, 0, { canStart: true, endTs: T0 + 10 }, T0 + 5100);
  assert.equal(runs(5100).find((r) => r.started === 5000)?.ended, 5000, "bounded by the start");
});

test("flapping: reopening within the merge window continues the run; the per-day cap bounds the rest", () => {
  const { open, close, runs } = setup();
  for (let i = 0; i < 20; i++) {
    open(i * 20);
    close(i * 20 + 10);
  }
  assert.equal(runs(400).length, 1, "a chattering relay is one run");
  assert.deepEqual(runs(400)[0], { sid: VALVE, started: 0, ended: 390, liters: null, outcome: "ok" });
  open(390 + MERGE_S + 1);
  assert.equal(runs(500).filter((r) => r.ended === null).length, 1, "past the window: a new run");

});

test("the per-day cap: runs past IOT_LIMITS.runsPerDay in 24 h are not recorded, one warning, free again a day later", () => {
  const s = setup();
  for (let i = 0; i <= IOT_LIMITS.runsPerDay + 2; i++) {
    s.open(i * 100);
    s.close(i * 100 + 20);
  }
  assert.equal(new Set(s.d.pending(T0 + 50_000).map((r) => r.started)).size, IOT_LIMITS.runsPerDay);
  assert.equal(s.warnings.length, 1);
  s.open(86_400 + 10);
  assert.ok(s.runs(86_400 + 20).some((r) => r.started === 86_410), "a day later a run is recorded again");
});

test("liters from the meter: deltas over the run with the counter rule, plus the first report after the end", () => {
  const { values, d, open, close, runs } = setup({ volume: METER });
  values.set(METER, { value: 1000, known: true });
  open(0);
  d.companionValue(METER, T0 + 60, 1004);
  d.companionValue(METER, T0 + 120, 1003.9); // jitter: nothing fell
  d.companionValue(METER, T0 + 300, 1030);
  close(310);
  assert.equal(runs(310)[0].liters, 30);
  d.companionValue(METER, T0 + 350, 1034); // the meter's last minute of the run
  assert.equal(runs(350)[0].liters, 34);
  d.companionValue(METER, T0 + 400, 1050); // later water is not the run's
  assert.equal(runs(400)[0].liters, 34);
});

test("a meter that resets or rolls over during a run counts what fell since (§5.3)", () => {
  const { values, d, open, close, runs } = setup({ volume: METER });
  values.set(METER, { value: 99_990, known: true });
  open(0);
  d.companionValue(METER, T0 + 60, 99_998);
  d.companionValue(METER, T0 + 120, 3); // rolled over at 100,000: below half the base, a reset
  d.companionValue(METER, T0 + 180, 10);
  close(200);
  assert.equal(runs(200)[0].liters, 8 + 3 + 7);
});

test("a meter unknown at the start: its first report only sets the base; no report at all: no liters", () => {
  const s = setup({ volume: METER });
  s.open(0);
  s.d.companionValue(METER, T0 + 60, 500);
  s.d.companionValue(METER, T0 + 120, 512);
  s.close(130);
  assert.equal(s.runs(130)[0].liters, 12);
  const t = setup({ volume: METER });
  t.open(0);
  t.close(60);
  assert.equal(t.runs(60)[0].liters, null);
});

test("liters from the flow when there is no meter: its step function integrated over the run, gaps excluded", () => {
  const { values, d, open, close, runs } = setup({ flow: FLOW });
  values.set(FLOW, { value: 6, known: true });
  open(0);
  assert.equal(runs(300)[0].liters, 30, "so far while running");
  d.companionValue(FLOW, T0 + 300, 12);
  d.companionGap(FLOW, T0 + 450);
  d.companionValue(FLOW, T0 + 510, 12);
  close(600);
  assert.equal(runs(600)[0].liters, 30 + 30 + 18);
  d.companionValue(FLOW, T0 + 620, 0);
  assert.equal(runs(620)[0].liters, 78, "nothing after the end");
});

test("no_flow: a known flow below 0.1 l/min for the first 3 minutes; water early clears it; unknown flow is no verdict", () => {
  const dry = setup({ flow: FLOW });
  dry.values.set(FLOW, { value: 0, known: true });
  dry.open(0);
  dry.d.tick(T0 + NO_FLOW_WINDOW_S - 1, () => false);
  assert.equal(dry.runs(170)[0].outcome, "running");
  dry.d.tick(T0 + NO_FLOW_WINDOW_S, () => false);
  assert.deepEqual(dry.runs(180)[0], { sid: VALVE, started: 0, ended: null, liters: 0, outcome: "no_flow" }, "shown as running with the problem");
  dry.close(600);
  assert.equal(dry.runs(600)[0].outcome, "no_flow", "the problem stays the outcome");

  const wet = setup({ flow: FLOW });
  wet.values.set(FLOW, { value: 0, known: true });
  wet.open(0);
  wet.d.companionValue(FLOW, T0 + 40, 5);
  wet.d.tick(T0 + 200, () => false);
  wet.close(600);
  assert.equal(wet.runs(600)[0].outcome, "ok");

  const late = setup({ flow: FLOW });
  late.values.set(FLOW, { value: 0, known: true });
  late.open(0);
  late.d.companionValue(FLOW, T0 + NO_FLOW_WINDOW_S + 30, 5); // too late for the window
  late.d.tick(T0 + 240, () => false);
  assert.equal(late.runs(240)[0].outcome, "no_flow");

  const unknown = setup({ flow: FLOW });
  unknown.values.set(FLOW, { value: 0, known: false });
  unknown.open(0);
  unknown.d.tick(T0 + 300, () => false);
  assert.equal(unknown.runs(300)[0].outcome, "running", "a stale flow says nothing");

  const short = setup({ flow: FLOW });
  short.values.set(FLOW, { value: 0, known: true });
  short.open(0);
  short.close(90);
  assert.equal(short.runs(90)[0].outcome, "ok", "a run shorter than the window is not judged");

  const endedLate = setup({ flow: FLOW });
  endedLate.values.set(FLOW, { value: 0, known: true });
  endedLate.open(0);
  endedLate.close(400); // before any tick
  assert.equal(endedLate.runs(400)[0].outcome, "no_flow", "judged at the end when no tick did");
});

test("too_long: open for 4 hours (shown running), and a run that ended after 4 hours", () => {
  const s = setup();
  s.open(0);
  s.d.tick(T0 + TOO_LONG_S - 60, () => false);
  assert.equal(s.runs(TOO_LONG_S - 60)[0].outcome, "running");
  s.d.tick(T0 + TOO_LONG_S, () => false);
  assert.deepEqual(s.runs(TOO_LONG_S)[0], { sid: VALVE, started: 0, ended: null, liters: null, outcome: "too_long" });
  s.close(TOO_LONG_S + 600);
  assert.equal(s.runs(TOO_LONG_S + 600)[0].outcome, "too_long");

  const t = setup();
  t.open(0);
  t.close(TOO_LONG_S + 1);
  assert.equal(t.runs(TOO_LONG_S + 1)[0].outcome, "too_long");
});

test("a run restored after a restart is judged too long only once the valve is heard again", () => {
  const values = new Map<number, { value: number; known: boolean }>();
  const d = new RunDetector({ companions: () => ({ volume: METER }), current: (sid) => values.get(sid) ?? null });
  values.set(METER, { value: 2000, known: true });
  const open: RunRow = { sid: VALVE, started: T0, ended: null, liters: 40, outcome: "running" };
  d.track(VALVE, T0 + 6 * 3600, { known: 1, open, starts: [T0] });
  d.tick(T0 + 6 * 3600, () => false);
  assert.equal(d.live(T0 + 6 * 3600)[0].outcome, "running", "not heard yet: the valve may have closed while the backend was down");
  d.confirm(VALVE);
  d.tick(T0 + 6 * 3600 + 60, () => false);
  assert.equal(d.live(T0 + 6 * 3600 + 60)[0].outcome, "too_long");
  // The meter's downtime water belongs to the run that stayed open: deltas continue from the stored base.
  d.companionValue(METER, T0 + 6 * 3600 + 70, 2015);
  assert.equal(d.live(T0 + 6 * 3600 + 70)[0].liters, 55);
});

test("a silent valve ends its run as offline; an ignored valve ends it too", () => {
  const s = setup();
  s.open(0);
  s.d.tick(T0 + 7200, (sid) => sid === VALVE);
  assert.deepEqual(s.runs(7200)[0], { sid: VALVE, started: 0, ended: 7200, liters: null, outcome: "offline" });
  const t = setup();
  t.open(0);
  t.d.untrack(VALVE, T0 + 50);
  assert.equal(t.runs(50)[0]?.outcome, "offline");
});

test("closed runs leave memory after their windows; pending rows are written once", () => {
  const s = setup({ volume: METER });
  s.open(0);
  s.close(100);
  const rows = s.d.pending(T0 + 100);
  assert.equal(rows.length, 1);
  s.d.written(rows);
  assert.deepEqual(s.d.pending(T0 + 110), []);
  s.d.tick(T0 + 100 + Math.max(MERGE_S, SETTLE_S) + 1, () => false);
  assert.deepEqual(s.d.live(T0 + 300), [], "gone from memory (the database has it)");
  // A row that changed after it was handed to a flush stays for the next one.
  s.open(400);
  const first = s.d.pending(T0 + 400);
  s.close(500);
  s.d.written(first);
  assert.equal(s.d.pending(T0 + 500)[0].ended, T0 + 500);
});

test("purge drops the open run of a purged valve, and a purged meter starts a new base", () => {
  const s = setup({ volume: METER });
  s.values.set(METER, { value: 100, known: true });
  s.open(0);
  s.d.forget([METER]);
  s.d.companionValue(METER, T0 + 50, 5); // the meter's history is gone: this only sets the base
  s.d.companionValue(METER, T0 + 80, 9);
  assert.equal(s.runs(80)[0].liters, 4);
  s.d.forget([VALVE]);
  assert.deepEqual(s.d.live(T0 + 90), []);
  assert.deepEqual(s.d.pending(T0 + 90), []);
});

test("valve 1 closes, valve 2 opens on the same meter, valve 1 reopens within the merge window: neither run gets liters", () => {
  const VALVE2 = 4;
  const values = new Map<number, { value: number; known: boolean }>([[METER, { value: 1000, known: true }]]);
  const d = new RunDetector({ companions: () => ({ volume: METER }), current: (sid) => values.get(sid) ?? null });
  d.track(VALVE, T0, { known: 0 });
  d.track(VALVE2, T0, { known: 0 });
  const set = (sid: number, s: number, v: 0 | 1) => d.valve(sid, T0 + s, v, { canStart: true }, T0 + s);
  set(VALVE, 0, 1);
  set(VALVE, 300, 0);
  set(VALVE2, 310, 1); // valve 1 is settling: they share the meter
  set(VALVE, 330, 1); // reopened within MERGE_S: the same run continues
  values.set(METER, { value: 1050, known: true });
  d.companionValue(METER, T0 + 600, 1050);
  set(VALVE, 600, 0);
  set(VALVE2, 600, 0);
  const runs = d.live(T0 + 610).map((r) => [r.sid, r.started - T0, r.liters]);
  assert.deepEqual(runs.sort(), [[VALVE, 0, null], [VALVE2, 310, null]]);
  assert.ok(330 - 300 <= MERGE_S);
});

