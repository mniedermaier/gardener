import { describe, expect, it } from "vitest";
import { topicAllowed } from "@/lib/sensors";
import { allowedTopic, topicMatches } from "../../backend/src/iot/topics";

/**
 * The dialog's early allowlist check must agree with the server's (which
 * decides with 403 topic_not_allowed): both matchers on the same fixtures.
 */
const FILTERS = ["#", "+", "a/#", "a/+", "a/+/c", "+/b", "+/+", "a/b", "$SYS/#", "/+", "a//b", "tele/+/SENSOR", "garden/#"];
const TOPICS = ["a", "a/b", "a/b/c", "a/x/c", "a/", "a//b", "/a", "/", "b", "x/b", "$SYS/load", "$SYS", "tele/t1/SENSOR", "tele/t1/STATE", "garden", "gardenx/a", "garden/bed/1", "a/b/c/d"];

describe("topic matching: app and server agree", () => {
  for (const filter of FILTERS) {
    it(`filter ${filter}`, () => {
      for (const topic of TOPICS) expect([topic, topicAllowed([filter], topic)]).toEqual([topic, topicMatches(filter, topic)]);
    });
  }
  it("lists of filters", () => {
    const lists = [["garden/#", "tele/+/SENSOR"], ["a/+", "$SYS/#"], []];
    for (const list of lists) for (const topic of TOPICS) expect([list, topic, topicAllowed(list, topic)]).toEqual([list, topic, list.length ? allowedTopic(list, topic) : false]);
  });
  it("the MQTT rules the fixtures pin", () => {
    expect(topicMatches("a/#", "a")).toBe(true);
    expect(topicMatches("#", "$SYS/load")).toBe(false);
    expect(topicMatches("$SYS/#", "$SYS/load")).toBe(true);
    expect(topicMatches("a/+", "a/")).toBe(true);
  });
});
