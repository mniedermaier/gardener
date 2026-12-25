import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  addSensorConsumer, assignmentTargetExists, assignSensor, bedDryThreshold, fetchReadings, fetchSensors, getSensorEntry, getSeriesEntry,
  groupBedSensors, hourlySlots, isSensorsAvailable, isStale, loadSeries, minSlots, patchSensor, purgeReadings, resetSensors,
  SENSOR_ERROR_BACKOFF_MS, SENSOR_POLL_MS, SensorApiError, sensorsForBed, seriesCacheSize, SERIES_TTL_MS, unassignSensor, useSensorSeries,
  anyValveOpen, resolveSensorPlace, fetchRuns, getRunsEntry, irrigationRunId, isFailedRun, loadRuns, runSeconds, runWatered, valveSignature,
} from "@/lib/sensors";
import { renderHook } from "@testing-library/react";
import type { Bed, Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { clearSyncToken, setSyncToken } from "@/lib/syncToken";
import { resetBackendAuth } from "@/lib/backendFetch";
import type { SensorDto, SensorListDto } from "@/types/sensor";

/** The sensor API client: availability, 404 memo, 401 pause, visible-only polling (docs/design/iot.md §9.1, §9.4, §11.5). */

const URL_A = "http://backend-a";
const URL_B = "http://backend-b";

const sensor = (o: Partial<SensorDto> = {}): SensorDto => ({
  id: "ha-0123456789abcdef", source: "ha", status: "pending", kind: "soil_moisture", valueMode: "gauge", name: "Beet 1",
  origin: "sensor.beet_1_moisture", unit: "%", reportsUnchanged: false, silent: false, ...o,
});
const LIST: SensorListDto = { sources: [{ kind: "ha", state: "connected", since: "2027-03-01T08:00:00Z" }], sensors: [sensor()], limits: { maxSensors: 100, accepted: 0 } };
const EMPTY: SensorListDto = { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } };

interface Seen { url: string; method: string; auth: string | null; body?: string }
let seen: Seen[] = [];

function stub(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  seen = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    seen.push({ url, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization"), body: typeof init.body === "string" ? init.body : undefined });
    return answer(url, init);
  }));
}
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let visibility: DocumentVisibilityState = "visible";
beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  clearSyncToken();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => {
  resetSensors();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setVisible = (v: DocumentVisibilityState) => {
  visibility = v;
  document.dispatchEvent(new Event("visibilitychange"));
};
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("availability", () => {
  it("true only after a 200 with a source or a sensor; an empty answer (backend without IoT) is not available", async () => {
    stub(() => ok(LIST));
    expect(isSensorsAvailable(URL_A)).toBe(false);
    await fetchSensors(URL_A);
    expect(isSensorsAvailable(URL_A)).toBe(true);
    expect(isSensorsAvailable(null)).toBe(false);
    stub(() => ok(EMPTY));
    await fetchSensors(URL_B);
    expect(isSensorsAvailable(URL_B)).toBe(false);
    expect(getSensorEntry(URL_B).status).toBe("ok");
  });

  it("asks for every status (Settings lists the ignored ones too) and discovery only on request", async () => {
    stub(() => ok(LIST));
    await fetchSensors(URL_A);
    await fetchSensors(URL_A, { discover: true });
    expect(seen.map((s) => new URL(s.url).search)).toEqual(["?status=pending,accepted,ignored", "?status=pending,accepted,ignored&discover=1"]);
  });

  it("a 404 (older backend) is remembered per URL for the session: no further requests to it", async () => {
    stub((url) => (url.startsWith(URL_A) ? new Response("{}", { status: 404 }) : ok(LIST)));
    await fetchSensors(URL_A);
    await fetchSensors(URL_A);
    await fetchSensors(URL_B);
    expect(seen.filter((s) => s.url.startsWith(URL_A))).toHaveLength(1);
    expect(getSensorEntry(URL_A).status).toBe("absent");
    expect(isSensorsAvailable(URL_B)).toBe(true);
  });

  it("network errors keep the last data", async () => {
    stub(() => ok(LIST));
    await fetchSensors(URL_A);
    stub(() => Promise.reject(new TypeError("offline")));
    await fetchSensors(URL_A);
    expect(getSensorEntry(URL_A).status).toBe("error");
    expect(getSensorEntry(URL_A).data).toEqual(LIST);
    expect(isSensorsAvailable(URL_A)).toBe(true);
  });
});

describe("token and 401", () => {
  it("sends the token entered for exactly this URL; a 401 pauses until the token changes", async () => {
    vi.useFakeTimers();
    setSyncToken(URL_A, "old");
    stub((_url, init) => (new Headers(init.headers).get("authorization") === "Bearer new" ? ok(LIST) : ok({ error: "Unauthorized" }, 401)));
    const stop = addSensorConsumer(URL_A);
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0].auth).toBe("Bearer old");
    expect(getSensorEntry(URL_A).status).toBe("blocked");
    expect(isSensorsAvailable(URL_A)).toBe(false);
    await vi.advanceTimersByTimeAsync(3 * SENSOR_POLL_MS);
    expect(seen).toHaveLength(1);
    await fetchSensors(URL_A);
    expect(seen).toHaveLength(1);

    setSyncToken(URL_A, "new");
    await flush();
    expect(seen).toHaveLength(2);
    expect(seen[1].auth).toBe("Bearer new");
    expect(isSensorsAvailable(URL_A)).toBe(true);
    stop();
  });
});

describe("polling", () => {
  it("polls at once, then every 60 s while visible; nothing while hidden; catches up when visible again", async () => {
    vi.useFakeTimers();
    stub(() => ok(LIST));
    const stop = addSensorConsumer(URL_A);
    await flush();
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SENSOR_POLL_MS);
    expect(seen).toHaveLength(2);
    setVisible("hidden");
    await vi.advanceTimersByTimeAsync(5 * SENSOR_POLL_MS);
    expect(seen).toHaveLength(2);
    setVisible("visible");
    await flush();
    expect(seen).toHaveLength(3);
    stop();
    await vi.advanceTimersByTimeAsync(5 * SENSOR_POLL_MS);
    expect(seen).toHaveLength(3);
  });

  it("consumers are reference-counted; a discover consumer adds discovery to the polls; a fresh cache is not refetched", async () => {
    vi.useFakeTimers();
    stub(() => ok(LIST));
    const a = addSensorConsumer(URL_A);
    await flush();
    const b = addSensorConsumer(URL_A);
    await flush();
    expect(seen).toHaveLength(1);
    const c = addSensorConsumer(URL_A, { discover: true });
    await flush();
    expect(seen).toHaveLength(2);
    expect(seen[1].url).toContain("discover=1");
    c();
    a();
    await vi.advanceTimersByTimeAsync(SENSOR_POLL_MS);
    expect(seen).toHaveLength(3);
    expect(seen[2].url).not.toContain("discover=1");
    b();
    await vi.advanceTimersByTimeAsync(3 * SENSOR_POLL_MS);
    expect(seen).toHaveLength(3);
  });

  it("after a network error it backs off to 5 minutes", async () => {
    vi.useFakeTimers();
    stub(() => Promise.reject(new TypeError("offline")));
    const stop = addSensorConsumer(URL_A);
    await flush();
    await vi.advanceTimersByTimeAsync(SENSOR_POLL_MS * 2);
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SENSOR_ERROR_BACKOFF_MS);
    expect(seen).toHaveLength(2);
    stop();
  });

  it("a 404 stops polling", async () => {
    vi.useFakeTimers();
    stub(() => new Response("{}", { status: 404 }));
    const stop = addSensorConsumer(URL_A);
    await vi.advanceTimersByTimeAsync(5 * SENSOR_POLL_MS);
    expect(seen).toHaveLength(1);
    stop();
  });
});

describe("requests", () => {
  it("readings of several sensors in one request, with range, resolution and zone", async () => {
    stub(() => ok({ series: [{ id: "a", resolution: "hour", valueMode: "gauge", points: [] }] }));
    const series = await fetchReadings(URL_A, { ids: ["ha-1", "ha-2"], from: "2027-03-01T00:00:00Z", to: "2027-03-02T00:00:00Z", resolution: "hour", tz: "Europe/Berlin" });
    expect(series).toHaveLength(1);
    expect(seen).toHaveLength(1);
    const q = new URL(seen[0].url).searchParams;
    expect([q.get("ids"), q.get("resolution"), q.get("tz"), q.get("from")]).toEqual(["ha-1,ha-2", "hour", "Europe/Berlin", "2027-03-01T00:00:00Z"]);
  });

  it("patch updates the cached list (and its accepted count); errors carry status and code", async () => {
    stub(() => ok(LIST));
    await fetchSensors(URL_A);
    stub(() => ok(sensor({ status: "accepted" })));
    await patchSensor(URL_A, "ha-0123456789abcdef", { status: "accepted" });
    expect(seen[0]).toMatchObject({ method: "PATCH", body: JSON.stringify({ status: "accepted" }) });
    expect(getSensorEntry(URL_A).data!.sensors[0].status).toBe("accepted");
    expect(getSensorEntry(URL_A).data!.limits.accepted).toBe(1);
    stub(() => ok({ error: "full", code: "limit" }, 409));
    const err = await patchSensor(URL_A, "ha-0123456789abcdef", { status: "accepted" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SensorApiError);
    expect([(err as SensorApiError).status, (err as SensorApiError).code]).toEqual([409, "limit"]);
  });

  it("purge posts the ids or all", async () => {
    stub(() => ok({ deletedReadings: 7 }));
    expect(await purgeReadings(URL_A, { all: true })).toBe(7);
    expect(seen[0]).toMatchObject({ method: "POST", body: '{"all":true}' });
  });
});

describe("assignments", () => {
  it("PUT and DELETE through backendFetch (with the token); the cached sensor shows the answer at once", async () => {
    setSyncToken(URL_A, "tok");
    const accepted = sensor({ status: "accepted" });
    stub(() => ok({ ...LIST, sensors: [accepted] }));
    await fetchSensors(URL_A);
    const answer = { gardenId: "g1", bedId: "b-new", assignedAt: "2027-03-01T08:00:00.000Z", orphaned: true };
    stub(() => ok(answer));
    expect(await assignSensor(URL_A, accepted.id, { gardenId: "g1", bedId: "b-new" })).toEqual(answer);
    expect(seen[0]).toMatchObject({ method: "PUT", url: `${URL_A}/api/sensors/${accepted.id}/assignment`, auth: "Bearer tok", body: '{"gardenId":"g1","bedId":"b-new"}' });
    expect(getSensorEntry(URL_A).data!.sensors[0].assignment).toEqual(answer);

    stub(() => new Response(null, { status: 204 }));
    await unassignSensor(URL_A, accepted.id);
    expect(seen[0]).toMatchObject({ method: "DELETE", url: `${URL_A}/api/sensors/${accepted.id}/assignment` });
    expect(getSensorEntry(URL_A).data!.sensors[0].assignment).toBeUndefined();

    stub(() => ok({ error: "use it first", code: "not_accepted" }, 409));
    const err = await assignSensor(URL_A, accepted.id, { gardenId: "g1" }).catch((e: unknown) => e);
    expect([(err as SensorApiError).status, (err as SensorApiError).code]).toEqual([409, "not_accepted"]);
  });

  it("a bed's sensors are the accepted ones assigned to it, orphaned or not; targets count when they exist locally", () => {
    const a = sensor({ id: "ha-a", status: "accepted", assignment: { gardenId: "g1", bedId: "b1", assignedAt: "2027-03-01T08:00:00Z", orphaned: true } });
    const b = sensor({ id: "ha-b", status: "ignored", assignment: { gardenId: "g1", bedId: "b1", assignedAt: "2027-03-01T08:00:00Z" } });
    const c = sensor({ id: "ha-c", status: "accepted", assignment: { gardenId: "g1", assignedAt: "2027-03-01T08:00:00Z" } });
    const d = sensor({ id: "ha-d", status: "accepted", assignment: { gardenId: "g2", bedId: "b1", assignedAt: "2027-03-01T08:00:00Z" } });
    expect(sensorsForBed([a, b, c, d], "g1", "b1").map((s) => s.id)).toEqual(["ha-a"]);
    const gardens = [{ id: "g1", name: "G", beds: [{ id: "b1" }], site: { objects: [{ id: "so-gh" }] } }] as unknown as Garden[];
    expect(assignmentTargetExists(gardens, a.assignment!)).toBe(true);
    expect(assignmentTargetExists(gardens, c.assignment!)).toBe(true);
    expect(assignmentTargetExists(gardens, { gardenId: "g1", bedId: "gone", assignedAt: "" })).toBe(false);
    expect(assignmentTargetExists(gardens, { gardenId: "g1", siteObjectId: "so-gh", assignedAt: "" })).toBe(true);
    expect(assignmentTargetExists(gardens, d.assignment!)).toBe(false);
  });
});

describe("bed helpers", () => {
  const plants = new Map([
    ["tomato", { id: "tomato", waterNeed: "high" }],
    ["onion", { id: "onion", waterNeed: "low" }],
  ]) as unknown as Map<string, Plant>;
  const bed = (ids: string[]) => ({ id: "b1", cells: ids.map((plantId, i) => ({ cellX: i, cellY: 0, plantId })) }) as unknown as Bed;

  it("dry threshold: the highest need of the growing crops, the override first, none without crops", () => {
    expect(bedDryThreshold(bed(["onion"]), plants)).toBe(20);
    expect(bedDryThreshold(bed(["onion", "tomato"]), plants)).toBe(40);
    expect(bedDryThreshold(bed(["onion"]), plants, 33)).toBe(33);
    expect(bedDryThreshold(bed([]), plants)).toBeUndefined();
    expect(bedDryThreshold(bed(["unknown"]), plants)).toBeUndefined();
  });

  it("hourly slots: missing buckets and hours before the assignment are gaps", () => {
    const from = Date.parse("2027-03-01T00:00:00Z");
    const h = (n: number) => new Date(from + n * 3_600_000).toISOString();
    const series = { id: "x", resolution: "hour" as const, valueMode: "gauge" as const, points: [[h(0), 30, 29, 31, 1], [h(1), 31, 30, 32, 1], [h(4), 25, 24, 26, 0.5], [h(9), 1, 1, 1, 1]] };
    expect(hourlySlots(series, from, 6)).toEqual([30, 31, null, null, 25, null]);
    expect(hourlySlots(series, from, 6, from + 3_600_000 + 1)).toEqual([null, 31, null, null, 25, null]);
    expect(hourlySlots(undefined, from, 3)).toEqual([null, null, null]);
    expect(minSlots([[30, null, 20], [25, 40, null]])).toEqual([25, 40, 20]);
  });

  it("moisture sensors form one group led by the driest fresh value; stale ones lead only when none is fresh", () => {
    const now = Date.parse("2027-03-01T08:00:00Z");
    const fresh = (id: string, value: number) => sensor({ id, status: "accepted", latest: { value, at: "2027-03-01T07:00:00Z" }, staleAfter: "2027-03-02T07:00:00Z" });
    const stale = sensor({ id: "ha-s", status: "accepted", latest: { value: 5, at: "2027-02-27T07:00:00Z" }, staleAfter: "2027-02-28T07:00:00Z" });
    const temp = sensor({ id: "ha-t", kind: "temperature", medium: "soil", status: "accepted", latest: { value: 12, at: "2027-03-01T07:00:00Z" } });
    expect(isStale(stale, now)).toBe(true);
    expect(isStale(fresh("ha-1", 30), now)).toBe(false);
    const groups = groupBedSensors([temp, fresh("ha-1", 30), stale, fresh("ha-2", 22)], now);
    expect(groups.map((g) => [g.kind, g.sensors.length, g.lead.id])).toEqual([["soil_moisture", 3, "ha-2"], ["temperature", 1, "ha-t"]]);
    expect(groupBedSensors([stale], now)[0].lead.id).toBe("ha-s");
  });

  it("a retained MQTT value (time unknown) is never fresh, even without staleAfter, and does not lead over a fresh one", () => {
    const now = Date.parse("2027-03-01T08:00:00Z");
    const retained = sensor({ id: "mq-r", source: "mqtt", status: "accepted", latest: { value: 5, at: "2027-03-01T07:59:00Z", retained: true } });
    const fresh = sensor({ id: "mq-f", source: "mqtt", status: "accepted", latest: { value: 30, at: "2027-03-01T07:00:00Z" }, staleAfter: "2027-03-02T07:00:00Z" });
    expect(isStale(retained, now)).toBe(true);
    expect(groupBedSensors([retained, fresh], now)[0].lead.id).toBe("mq-f");
  });
});

describe("series cache", () => {
  const SERIES = { series: [{ id: "ha-1", resolution: "hour", valueMode: "gauge", points: [] }] };

  it("one hourly request for several sensors over 7 days; reused for 5 minutes; nothing while hidden or blocked", async () => {
    stub(() => ok(SERIES));
    const now = Date.parse("2027-03-01T08:30:00Z");
    await loadSeries(URL_A, ["ha-2", "ha-1"], 7, now);
    expect(seen).toHaveLength(1);
    const q = new URL(seen[0].url).searchParams;
    expect([q.get("ids"), q.get("resolution"), q.get("from")]).toEqual(["ha-1,ha-2", "hour", "2027-02-22T09:00:00.000Z"]);
    expect(getSeriesEntry(URL_A, ["ha-1", "ha-2"], 7)).toMatchObject({ status: "ok", fromMs: Date.parse("2027-02-22T09:00:00Z") });
    await loadSeries(URL_A, ["ha-1", "ha-2"], 7, now + SERIES_TTL_MS - 1);
    expect(seen).toHaveLength(1);
    setVisible("hidden");
    await loadSeries(URL_A, ["ha-1", "ha-2"], 7, now + SERIES_TTL_MS);
    expect(seen).toHaveLength(1);
    setVisible("visible");
    await loadSeries(URL_A, ["ha-1", "ha-2"], 7, now + SERIES_TTL_MS);
    expect(seen).toHaveLength(2);

    setSyncToken(URL_B, "bad");
    stub(() => ok({ error: "Unauthorized" }, 401));
    await fetchSensors(URL_B);
    await loadSeries(URL_B, ["ha-1"], 7, now);
    expect(seen).toHaveLength(1);
  });

  it("each write drops entries past the TTL that nothing shows; one in use stays", async () => {
    stub(() => ok(SERIES));
    const now = Date.parse("2027-03-01T08:30:00Z");
    const shown = renderHook(() => useSensorSeries(URL_A, ["ha-9"], 7));
    await loadSeries(URL_A, ["ha-9"], 7, now);
    await loadSeries(URL_A, ["ha-1"], 7, now);
    await loadSeries(URL_A, ["ha-2"], 7, now + SERIES_TTL_MS - 1);
    expect(seriesCacheSize()).toBe(3);
    await loadSeries(URL_A, ["ha-3"], 7, now + SERIES_TTL_MS);
    expect(getSeriesEntry(URL_A, ["ha-1"], 7).status).toBe("idle");
    expect(getSeriesEntry(URL_A, ["ha-9"], 7).status).toBe("ok");
    expect(seriesCacheSize()).toBe(3);
    shown.unmount();
    await loadSeries(URL_A, ["ha-4"], 7, now + 2 * SERIES_TTL_MS);
    expect(getSeriesEntry(URL_A, ["ha-9"], 7).status).toBe("idle");
    expect(seriesCacheSize()).toBe(1);
  });

  it("an error keeps the last series", async () => {
    stub(() => ok(SERIES));
    const now = Date.parse("2027-03-01T08:30:00Z");
    await loadSeries(URL_A, ["ha-1"], 7, now);
    stub(() => Promise.reject(new TypeError("offline")));
    const entry = await loadSeries(URL_A, ["ha-1"], 7, now + SERIES_TTL_MS);
    expect(entry.status).toBe("error");
    expect(entry.series).toEqual(SERIES.series);
  });
});

describe("irrigation runs (§8)", () => {
  const valve = (o: Partial<SensorDto> = {}) => sensor({ id: "ha-00000000000000v1", status: "accepted", kind: "valve", unit: "", latest: { value: 0, at: "2027-03-01T08:00:00Z" }, ...o });
  const RUN = { sensorId: "ha-00000000000000v1", started: "2027-03-01T06:00:00.000Z", ended: "2027-03-01T06:25:00.000Z", liters: 42, outcome: "ok" as const };

  it("fetchRuns asks GET /api/sensors/runs with the range and garden; a bad body or status throws", async () => {
    stub(() => ok({ runs: [RUN] }));
    expect(await fetchRuns(URL_A, { from: "2027-02-15T00:00:00.000Z", gardenId: "g1" })).toEqual([RUN]);
    expect(seen[0].url).toBe(`${URL_A}/api/sensors/runs?from=2027-02-15T00%3A00%3A00.000Z&gardenId=g1`);
    stub(() => ok({ nope: 1 }));
    await expect(fetchRuns(URL_A)).rejects.toBeInstanceOf(SensorApiError);
    stub(() => ok({ error: "bad_range" }, 400));
    await expect(fetchRuns(URL_A)).rejects.toMatchObject({ status: 400 });
  });

  it("loadRuns: one request per backend; again when the valves change, every 30 s while one is open, else after the TTL", async () => {
    stub(() => ok({ runs: [RUN] }));
    const t0 = 1_800_000_000_000;
    const sig = valveSignature([valve()]);
    await loadRuns(URL_A, sig, false, t0);
    expect(getRunsEntry(URL_A)).toMatchObject({ status: "ok", runs: [RUN] });
    await loadRuns(URL_A, sig, false, t0 + SERIES_TTL_MS - 1);
    expect(seen).toHaveLength(1);
    await loadRuns(URL_A, sig, false, t0 + SERIES_TTL_MS);
    expect(seen).toHaveLength(2);
    // A valve opens: a new signature asks at once, then every 30 s while it is open.
    const opened = valveSignature([valve({ latest: { value: 1, at: "2027-03-01T09:00:00Z" } })]);
    expect(opened).not.toBe(sig);
    await loadRuns(URL_A, opened, true, t0 + SERIES_TTL_MS + 1);
    expect(seen).toHaveLength(3);
    await loadRuns(URL_A, opened, true, t0 + SERIES_TTL_MS + 29_000);
    expect(seen).toHaveLength(3);
    await loadRuns(URL_A, opened, true, t0 + SERIES_TTL_MS + 31_000);
    expect(seen).toHaveLength(4);
    // The from of the 14-day window.
    expect(new URL(seen[3].url).searchParams.get("from")).toBe(new Date(t0 + SERIES_TTL_MS + 31_000 - 14 * 86_400_000).toISOString());
  });

  it("loadRuns keeps the last runs on an error and asks nothing while hidden", async () => {
    stub(() => ok({ runs: [RUN] }));
    await loadRuns(URL_A, "a", false, 1_000);
    stub(() => new Response("x", { status: 500 }));
    await loadRuns(URL_A, "b", false, 2_000);
    expect(getRunsEntry(URL_A)).toMatchObject({ status: "ok", runs: [RUN] });
    visibility = "hidden";
    await loadRuns(URL_A, "c", false, 3_000);
    expect(seen).toHaveLength(1);
  });

  it("helpers: signature over accepted valves only, open only for a live 1, run id, seconds, failed and watered", () => {
    expect(valveSignature([sensor({ status: "accepted" })])).toBe("");
    expect(valveSignature([valve({ status: "pending" })])).toBe("");
    expect(anyValveOpen([valve({ latest: { value: 1, at: "x" } })])).toBe(true);
    expect(anyValveOpen([valve({ latest: { value: 1, at: "x", retained: true } })])).toBe(false);
    expect(irrigationRunId(RUN)).toBe("ha-00000000000000v1@2027-03-01T06:00:00.000Z");
    expect(runSeconds(RUN, 0)).toBe(1500);
    expect(runSeconds({ started: RUN.started }, Date.parse(RUN.started) + 90_000)).toBe(90);
    expect(["running", "ok", "no_flow", "too_long", "offline"].map((o) => isFailedRun({ outcome: o as never }))).toEqual([false, false, true, true, true]);
    expect(runWatered({ outcome: "running" })).toBe(true);
    expect(runWatered({ outcome: "too_long", ended: "x" })).toBe(true);
    expect(runWatered({ outcome: "no_flow", ended: "x" })).toBe(false);
    expect(runWatered({ outcome: "offline", ended: "x" })).toBe(false);
  });
});

describe("resolveSensorPlace (one place resolver for alerts, water page and bed panel)", () => {
  const g1 = { id: "g1", name: "Home", beds: [{ id: "b1", name: "Beet" }], site: { objects: [{ id: "o1", kind: "greenhouse", name: "" }, { id: "o2", kind: "water", name: "Pond" }] } } as unknown as Garden;
  const g2 = { id: "g2", name: "Allotment", beds: [], site: { objects: [] } } as unknown as Garden;
  const at = (o: Record<string, string>) => ({ gardenId: "g1", assignedAt: "2027-01-01T00:00:00Z", ...o });

  it("bed, bed with several gardens, named and unnamed map object, garden; null for a place not on this device", () => {
    expect(resolveSensorPlace(at({ bedId: "b1" }), [g1])).toEqual({ gardenId: "g1", bedId: "b1", label: "Beet" });
    expect(resolveSensorPlace(at({ bedId: "b1" }), [g1, g2])?.label).toBe("Home · Beet");
    expect(resolveSensorPlace(at({ siteObjectId: "o2" }), [g1])).toEqual({ gardenId: "g1", siteObjectId: "o2", label: "Pond" });
    expect(resolveSensorPlace(at({ siteObjectId: "o1" }), [g1])).toEqual({ gardenId: "g1", siteObjectId: "o1", label: "", siteKind: "greenhouse" });
    expect(resolveSensorPlace(at({}), [g1])).toEqual({ gardenId: "g1", label: "Home" });
    expect(resolveSensorPlace(at({ bedId: "gone" }), [g1])).toBeNull();
    expect(resolveSensorPlace({ gardenId: "g9", assignedAt: "x" }, [g1])).toBeNull();
    expect(resolveSensorPlace(undefined, [g1])).toBeNull();
  });
});

