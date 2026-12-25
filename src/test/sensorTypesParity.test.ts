// @vitest-environment node
import { describe, it, expect } from "vitest";
import * as app from "@/types/sensor";
import { SENSOR_NAME_MAX, SENSOR_PATH_MAX, SENSOR_TOPIC_MAX } from "@/lib/sensors";
// The backend is built on its own and cannot import the app; its copy is checked against the app's here.
import * as server from "../../backend/src/iot/types";
import { IOT_LIMITS } from "../../backend/src/limits";

/**
 * src/types/sensor.ts and backend/src/iot/types.ts must declare the same
 * lists and shapes (docs/design/iot.md §3.1, §7.1, §15): a kind, unit or
 * status the app does not know would be dropped or mislabelled.
 */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(ok: Equal<A, B>) => ok;

describe("sensor types: app and backend agree", () => {
  it("every runtime list and table is the same", () => {
    const names = [
      "SENSOR_KINDS", "SENSOR_MEDIA", "VALUE_MODES", "SENSOR_STATUSES", "SENSOR_SOURCES", "SENSOR_PROBLEMS",
      "SOURCE_STATES", "SOURCE_DETAILS", "CANONICAL_UNITS", "UNIT_CHOICES", "KIND_VALUE_MODES", "RESOLUTIONS", "SENSOR_ERROR_CODES",
      "RUN_OUTCOMES",
    ] as const;
    for (const name of names) expect(app[name], name).toEqual(server[name]);
    expect(Object.keys(app).sort()).toEqual(Object.keys(server).sort());
  });

  it("the interfaces are identical (checked by the type checker)", () => {
    expect(same<app.SensorDto, server.SensorDto>(true)).toBe(true);
    expect(same<app.SourceStatus, server.SourceStatus>(true)).toBe(true);
    expect(same<app.AssignmentDto, server.AssignmentDto>(true)).toBe(true);
    expect(same<app.AssignmentRequest, server.AssignmentRequest>(true)).toBe(true);
    expect(same<app.TopicRequest, server.TopicRequest>(true)).toBe(true);
    expect(same<app.SeriesDto, server.SeriesDto>(true)).toBe(true);
    expect(same<app.SensorListDto, server.SensorListDto>(true)).toBe(true);
    expect(same<app.SensorKind, server.SensorKind>(true)).toBe(true);
    expect(same<app.Resolution, server.Resolution>(true)).toBe(true);
    expect(same<app.IrrigationRunDto, server.IrrigationRunDto>(true)).toBe(true);
    expect(same<app.RunsDto, server.RunsDto>(true)).toBe(true);
    expect(same<app.RunOutcome, server.RunOutcome>(true)).toBe(true);
  });

  it("the caps the fields use are the server's", () => {
    expect(SENSOR_NAME_MAX).toBe(IOT_LIMITS.nameChars);
    expect(SENSOR_TOPIC_MAX).toBe(IOT_LIMITS.topicBytes);
    expect(SENSOR_PATH_MAX).toBe(IOT_LIMITS.pathChars);
  });
});
