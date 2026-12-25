import { test } from "node:test";
import assert from "node:assert/strict";
import { discoveryFilters, isDiscoveryTopic, isRelevantDiscoveryTopic, parseDiscovery, type MqttCandidate } from "./discovery.js";
import { allowedTopic, isTopicFilter, isTopicName, topicMatches } from "./topics.js";

/**
 * MQTT discovery (docs/design/iot.md §4.6) against configs as ESPHome,
 * Zigbee2MQTT, Tasmota and Shelly publish them, plus Home Assistant's
 * documented abbreviations, `~` and device discovery.
 */

const enc = new TextEncoder();
const P = { prefix: "homeassistant" };
const parse = (topic: string, payload: unknown, opts: { prefix: string; allowlist?: string[] } = P) =>
  parseDiscovery(topic, enc.encode(typeof payload === "string" ? payload : JSON.stringify(payload)), opts);
const entities = (topic: string, payload: unknown, opts?: { prefix: string; allowlist?: string[] }): MqttCandidate[] => {
  const r = parse(topic, payload, opts);
  assert.equal(r.type, "config");
  return r.type === "config" ? r.entities : [];
};
const one = (topic: string, payload: unknown, opts?: { prefix: string; allowlist?: string[] }) => {
  const list = entities(topic, payload, opts);
  assert.equal(list.length, 1);
  return list[0];
};

// ESPHome (abbreviated keys, `ids` as a string, availability topic with the default payloads).
const ESPHOME = {
  dev_cla: "moisture", unit_of_meas: "%", stat_cla: "measurement", name: "Soil Moisture",
  stat_t: "garden-node/sensor/soil_moisture/state", avty_t: "garden-node/status",
  uniq_id: "garden-nodesensorsoil_moisture",
  dev: { ids: "a4cf12aabbcc", name: "garden-node", sw: "esphome v2026.6.0", mdl: "esp32dev", mf: "espressif" },
};

// Zigbee2MQTT (full keys, one state topic for every value, value_template, two availability topics in mode "all").
const Z2M_DEVICE = { identifiers: ["zigbee2mqtt_0x00158d0001234567"], manufacturer: "Xiaomi", model: "Plant sensor", name: "plant_1" };
const Z2M_AVAIL = [
  { topic: "zigbee2mqtt/bridge/state", value_template: "{{ value_json.state }}" },
  { topic: "zigbee2mqtt/plant_1/availability", value_template: "{{ value_json.state }}" },
];
const z2m = (what: string, extra: Record<string, unknown>) => ({
  availability: Z2M_AVAIL, availability_mode: "all", device: Z2M_DEVICE, enabled_by_default: true,
  object_id: `plant_1_${what}`, origin: { name: "Zigbee2MQTT", sw: "2.6.0", url: "https://www.zigbee2mqtt.io" },
  state_class: "measurement", state_topic: "zigbee2mqtt/plant_1", unique_id: `0x00158d0001234567_${what}_zigbee2mqtt`,
  value_template: `{{ value_json.${what} }}`, ...extra,
});

test("ESPHome: abbreviations expanded, name prefixed with the device, availability with online/offline", () => {
  const e = one("homeassistant/sensor/garden-node/soil_moisture/config", ESPHOME);
  assert.equal(e.sourceKey, "mqtt:garden-nodesensorsoil_moisture");
  assert.equal(e.kind, "soil_moisture");
  assert.equal(e.unit, "%");
  assert.equal(e.name, "garden-node Soil Moisture");
  assert.equal(e.deviceKey, "a4cf12aabbcc");
  assert.equal(e.deviceName, "garden-node");
  assert.equal(e.mapping.stateTopic, "garden-node/sensor/soil_moisture/state");
  assert.equal(e.mapping.template, undefined);
  assert.deepEqual(e.mapping.availability, { mode: "latest", topics: [{ topic: "garden-node/status", available: "online", notAvailable: "offline" }] });
  assert.equal(e.mapping.configTopic, "homeassistant/sensor/garden-node/soil_moisture/config");
});

test("Zigbee2MQTT: soil moisture, temperature and battery on one topic, linked by device, availability mode all", () => {
  const moisture = one("homeassistant/sensor/0x00158d0001234567/soil_moisture/config", z2m("soil_moisture", { device_class: "moisture", unit_of_measurement: "%", name: "Soil moisture" }));
  assert.equal(moisture.kind, "soil_moisture");
  assert.equal(moisture.name, "plant_1 Soil moisture");
  assert.equal(moisture.mapping.template, "{{ value_json.soil_moisture }}");
  assert.equal(moisture.mapping.availability?.mode, "all");
  assert.equal(moisture.mapping.availability?.topics[1].template, "{{ value_json.state }}");
  const temp = one("homeassistant/sensor/0x00158d0001234567/temperature/config", z2m("temperature", { device_class: "temperature", unit_of_measurement: "°C", name: "Temperature" }));
  assert.equal(temp.kind, "temperature");
  const battery = one("homeassistant/sensor/0x00158d0001234567/battery/config", z2m("battery", { device_class: "battery", unit_of_measurement: "%", name: "Battery", entity_category: "diagnostic" }));
  assert.equal(battery.kind, "battery");
  assert.equal(moisture.deviceKey, battery.deviceKey);
  // Not for the garden: a link quality sensor of the same device.
  assert.deepEqual(entities("homeassistant/sensor/0x00158d0001234567/linkquality/config", z2m("linkquality", { unit_of_measurement: "lqi", name: "Linkquality" })), []);
});

test("Zigbee2MQTT irrigation valve as a switch: by name, payloads ON/OFF, state_on/state_off", () => {
  const e = one("homeassistant/switch/0x00124b0022aabbcc/switch/config", {
    availability: [{ topic: "zigbee2mqtt/bridge/state", value_template: "{{ value_json.state }}" }],
    command_topic: "zigbee2mqtt/irrigation_valve/set", device: { identifiers: ["zigbee2mqtt_0x00124b0022aabbcc"], name: "Irrigation valve" },
    name: null, object_id: "irrigation_valve", payload_off: "OFF", payload_on: "ON", state_topic: "zigbee2mqtt/irrigation_valve",
    unique_id: "0x00124b0022aabbcc_switch_zigbee2mqtt", value_template: "{{ value_json.state }}",
  });
  assert.equal(e.kind, "valve");
  assert.equal(e.name, "Irrigation valve", "name null: the device's name alone");
  assert.deepEqual([e.mapping.on, e.mapping.off], [["ON"], ["OFF"]]);
  // A switch that is not named like a valve is not a sensor for the garden.
  assert.deepEqual(entities("homeassistant/switch/x/plug/config", { name: "Kitchen plug", stat_t: "x/plug", uniq_id: "plug" }), []);
});

test("Tasmota: val_tpl with ['AM2301'], LWT availability with Online/Offline", () => {
  const e = one("homeassistant/sensor/ABC123/temperature/config", {
    name: "Greenhouse AM2301 Temperature", stat_t: "tele/tasmota_ABC123/SENSOR", avty_t: "tele/tasmota_ABC123/LWT",
    pl_avail: "Online", pl_not_avail: "Offline", uniq_id: "ABC123_AM2301_Temperature", dev: { ids: ["ABC123"] },
    unit_of_meas: "°C", dev_cla: "temperature", frc_upd: true, val_tpl: "{{value_json['AM2301'].Temperature}}",
  });
  assert.equal(e.kind, "temperature");
  assert.equal(e.unit, "°C");
  assert.equal(e.mapping.template, "{{value_json['AM2301'].Temperature}}");
  assert.deepEqual(e.mapping.availability?.topics[0], { topic: "tele/tasmota_ABC123/LWT", available: "Online", notAvailable: "Offline" });
});

test("Shelly: a template indexing a key with a colon, round(1)", () => {
  const e = one("homeassistant/sensor/shellyhtg3-a1b2/temperature/config", {
    name: "Temperature", stat_t: "shellyhtg3-a1b2/events/rpc", uniq_id: "shellyhtg3-a1b2-temperature",
    dev_cla: "temperature", unit_of_meas: "°C", val_tpl: '{{ value_json.params["temperature:0"].tC | round(1) }}',
    dev: { ids: ["shellyhtg3-a1b2"], name: "Shelly H&T", mf: "Shelly" },
  });
  assert.equal(e.mapping.template, '{{ value_json.params["temperature:0"].tC | round(1) }}');
  assert.equal(e.mapping.templateUnsupported, undefined);
});

test("a template outside the subset keeps the entity with problem template (no template stored)", () => {
  const e = one("homeassistant/sensor/n/soil/config", { name: "Soil", stat_t: "n/soil", uniq_id: "soil", dev_cla: "moisture", unit_of_meas: "%", val_tpl: "{{ value_json.a if value_json.a is defined else 0 }}" });
  assert.equal(e.mapping.templateUnsupported, true);
  assert.equal(e.mapping.template, undefined);
});

test("~ substitution at the start and the end, also in the availability list (HA's rule)", () => {
  const e = one("homeassistant/sensor/bed/moisture/config", {
    "~": "garden/bed1", name: "Moisture", stat_t: "~/state", avty: [{ t: "~/status" }, { topic: "status/~" }], dev_cla: "moisture", unit_of_meas: "%", uniq_id: "bed1m",
  });
  assert.equal(e.mapping.stateTopic, "garden/bed1/state");
  assert.deepEqual(e.mapping.availability?.topics.map((t) => t.topic), ["garden/bed1/status", "status/garden/bed1"]);
});

test("device discovery: cmps share dev, o, state topic and availability; abbreviations at both levels", () => {
  const payload = {
    dev: { ids: "ea334450945afc", name: "Kitchen garden", mf: "Bla electronics" },
    o: { name: "bla2mqtt", sw: "2.1", url: "https://bla2mqtt.example.com/support" },
    "~": "garden/kg",
    stat_t: "~/state",
    avty_t: "~/status",
    cmps: {
      moisture: { p: "sensor", dev_cla: "moisture", unit_of_meas: "%", val_tpl: "{{ value_json.moisture }}", uniq_id: "kg_moisture", name: "Moisture" },
      temp: { p: "sensor", device_class: "temperature", unit_of_measurement: "°F", value_template: "{{ value_json.temperature }}", unique_id: "kg_temp", name: "Soil temperature" },
      valve: { platform: "valve", name: "Drip valve", unique_id: "kg_valve", state_topic: "garden/kg/valve" },
      light: { p: "light", name: "Lamp", uniq_id: "kg_light" },
    },
  };
  const list = entities("homeassistant/device/ea334450945afc/config", payload);
  assert.deepEqual(list.map((e) => [e.sourceKey, e.kind]), [["mqtt:kg_moisture", "soil_moisture"], ["mqtt:kg_temp", "temperature"], ["mqtt:kg_valve", "valve"]]);
  assert.ok(list.every((e) => e.deviceKey === "ea334450945afc" && e.deviceName === "Kitchen garden"));
  assert.equal(list[0].mapping.stateTopic, "garden/kg/state", "the shared state topic, with ~");
  assert.equal(list[2].mapping.stateTopic, "garden/kg/valve", "a component's own topic wins");
  assert.equal(list[1].unit, "°F");
  assert.equal(list[0].mapping.availability?.topics[0].topic, "garden/kg/status");
  assert.deepEqual(list[2].mapping.on, ["open", "opening", "closing"]);
  assert.equal(list[0].mapping.configTopic, "homeassistant/device/ea334450945afc/config");
});

test("removal: an empty payload removes what the topic defined; a component with only its platform is left out", () => {
  assert.deepEqual(parse("homeassistant/sensor/n/o/config", ""), { type: "config", configTopic: "homeassistant/sensor/n/o/config", entities: [] });
  assert.deepEqual(parse("homeassistant/device/abc/config", ""), { type: "config", configTopic: "homeassistant/device/abc/config", entities: [] });
  const list = entities("homeassistant/device/abc/config", {
    dev: { ids: "abc" }, stat_t: "abc/state",
    cmps: { a: { p: "sensor", dev_cla: "humidity", unit_of_meas: "%", uniq_id: "abc_h" }, b: { p: "sensor" } },
  });
  assert.deepEqual(list.map((e) => e.sourceKey), ["mqtt:abc_h"]);
});

test("without unique_id the key comes from the discovery topic", () => {
  assert.equal(one("homeassistant/sensor/node1/rain/config", { name: "Rain", stat_t: "node1/rain", dev_cla: "precipitation", unit_of_meas: "mm", stat_cla: "total_increasing" }).sourceKey, "mqtt:sensor/node1/rain");
  assert.equal(one("homeassistant/sensor/rain/config", { name: "Rain", stat_t: "r", dev_cla: "precipitation", unit_of_meas: "mm" }).problem, "value_mode");
});

test("state topics: wildcards, over 256 bytes, or outside MQTT_TOPICS skip the entity", () => {
  const base = { name: "Soil", dev_cla: "moisture", unit_of_meas: "%", uniq_id: "s" };
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { ...base, stat_t: "garden/+/state" }), []);
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { ...base, stat_t: "garden/#" }), []);
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { ...base, stat_t: `g/${"x".repeat(256)}` }), []);
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { ...base }), [], "no state topic");
  const opts = { prefix: "homeassistant", allowlist: ["garden/#"] };
  assert.equal(entities("homeassistant/sensor/a/b/config", { ...base, stat_t: "garden/bed/state" }, opts).length, 1);
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { ...base, stat_t: "zigbee2mqtt/plant" }, opts), []);
  // An availability topic outside the allowlist is not subscribed: the entity counts as available.
  const e = one("homeassistant/sensor/a/b/config", { ...base, stat_t: "garden/bed/state", avty_t: "other/status" }, opts);
  assert.equal(e.mapping.availability, undefined);
});

test("string caps (§11.3): names cut to 100, control characters out, long unique ids skipped, long units are problem unit, long device keys hashed", () => {
  const e = one("homeassistant/sensor/a/b/config", {
    name: `Soil\u0000\u0007 ${"x".repeat(200)}`, stat_t: "a/b", dev_cla: "moisture", unit_of_meas: "%", uniq_id: "u1",
    dev: { ids: ["k".repeat(300)], name: "Dev\nice" },
  });
  assert.ok([...e.name].length <= 100);
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u001f]/.test(e.name));
  assert.equal(e.deviceName, "Dev ice");
  assert.match(e.deviceKey!, /^h-[0-9a-f]{32}$/);
  assert.deepEqual(entities("homeassistant/sensor/a/b/config", { name: "S", stat_t: "a/b", dev_cla: "moisture", unit_of_meas: "%", uniq_id: "u".repeat(256) }), []);
  assert.equal(one("homeassistant/sensor/a/b/config", { name: "S", stat_t: "a/b", dev_cla: "moisture", unit_of_meas: "%".repeat(17), uniq_id: "u" }).problem, "unit");
});

test("broken configs are ignored: over 16 KB, not UTF-8, not JSON, not an object, not a discovery topic", () => {
  const big = { name: "x".repeat(17 * 1024), stat_t: "a", dev_cla: "moisture", uniq_id: "u" };
  assert.deepEqual(parse("homeassistant/sensor/a/b/config", big), { type: "ignore" });
  assert.deepEqual(parseDiscovery("homeassistant/sensor/a/b/config", new Uint8Array([0x7b, 0xff, 0x7d]), P), { type: "ignore" });
  assert.deepEqual(parse("homeassistant/sensor/a/b/config", "{nope"), { type: "ignore" });
  assert.deepEqual(parse("homeassistant/sensor/a/b/config", "[1,2]"), { type: "ignore" });
  assert.deepEqual(parse("homeassistant/sensor/a/config/x", ESPHOME), { type: "ignore" });
  assert.deepEqual(parse("other/sensor/a/b/config", ESPHOME), { type: "ignore" });
  assert.deepEqual(parse("homeassistant/device/abc/config", { dev: { ids: "abc" } }), { type: "ignore" }, "device discovery without cmps");
});

test("prototype keys in a config are plain data", () => {
  const e = one("homeassistant/sensor/a/b/config", JSON.parse('{"__proto__":{"device_class":"moisture"},"name":"Soil moisture","stat_t":"a/b","unit_of_meas":"%","uniq_id":"p"}'));
  assert.equal(e.kind, null, "no device class: only a suggestion");
  assert.equal(e.suggestedKind, "soil_moisture");
  assert.equal(({} as Record<string, unknown>).device_class, undefined);
});

test("discovery filters and topic rules", () => {
  assert.deepEqual(discoveryFilters("homeassistant"), ["homeassistant/+/+/config", "homeassistant/+/+/+/config"]);
  assert.ok(topicMatches("homeassistant/+/+/config", "homeassistant/device/abc/config"), "device discovery is covered by the first filter");
  assert.ok(isDiscoveryTopic("homeassistant/sensor/n/o/config", "homeassistant"));
  assert.ok(!isDiscoveryTopic("homeassistant/sensor/n/o/config", null));
  assert.ok(topicMatches("tele/+/SENSOR", "tele/x/SENSOR"));
  assert.ok(!topicMatches("tele/+/SENSOR", "tele/x/y/SENSOR"));
  assert.ok(topicMatches("garden/#", "garden"));
  assert.ok(topicMatches("garden/#", "garden/a/b"));
  assert.ok(!topicMatches("#", "$SYS/broker/uptime"));
  assert.ok(isTopicFilter("a/+/b/#") && !isTopicFilter("a/#/b") && !isTopicFilter("a+/b") && !isTopicFilter(""));
  assert.ok(isTopicName("a/b") && !isTopicName("a/+") && !isTopicName("a/#") && !isTopicName("a\u0000b"));
  assert.ok(allowedTopic(undefined, "x") && !allowedTopic(["garden/#"], "x"));
});

test("components Gardener cannot use are refused from the topic, before the payload is read; device configs are read up to 200 components", () => {
  assert.equal(isRelevantDiscoveryTopic("homeassistant/light/x/config", "homeassistant"), false);
  assert.equal(isRelevantDiscoveryTopic("homeassistant/binary_sensor/x/y/config", "homeassistant"), false);
  assert.equal(isRelevantDiscoveryTopic("homeassistant/sensor/x/config", "homeassistant"), true);
  assert.equal(isRelevantDiscoveryTopic("homeassistant/device/x/config", "homeassistant"), true);
  // Not even an empty (removal) payload of an unused component is a config.
  assert.deepEqual(parseDiscovery("homeassistant/light/x/config", new Uint8Array(), { prefix: "homeassistant" }), { type: "ignore" });
  const cmps: Record<string, unknown> = {};
  for (let j = 0; j < 250; j++) cmps[`c${j}`] = { p: "sensor", uniq_id: `u${j}`, stat_t: `g/${j}` };
  const res = parseDiscovery("homeassistant/device/d/config", new TextEncoder().encode(JSON.stringify({ dev_cla: "moisture", unit_of_meas: "%", cmps })), { prefix: "homeassistant" });
  assert.equal(res.type, "config");
  if (res.type !== "config") return;
  assert.equal(res.entities.length, 200);
  assert.equal(res.overflow, 50);
  // With a full list, components not in it are counted without being parsed.
  const full = parseDiscovery("homeassistant/device/d/config", new TextEncoder().encode(JSON.stringify({ dev_cla: "moisture", unit_of_meas: "%", cmps })), { prefix: "homeassistant", admit: (k) => k === "mqtt:u7" });
  assert.ok(full.type === "config" && full.entities.length === 1 && full.overflow === 249);
});
