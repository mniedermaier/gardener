import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  addSensorConsumer, fetchReadings, fetchSensors, getSensorEntry, isSensorsAvailable, patchSensor, purgeReadings,
  resetSensors, SENSOR_ERROR_BACKOFF_MS, SENSOR_POLL_MS, SensorApiError,
} from "@/lib/sensors";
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
