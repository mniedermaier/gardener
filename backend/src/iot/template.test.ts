import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePath, compileTemplate, pyRound, tryCompile, TemplateError } from "./template.js";
import { parseNumberText, parseState } from "./normalize.js";

/** The value_template subset (docs/design/iot.md §4.6): grammar, precedence, filters, gaps, refusals. */

const run = (template: string, payload: string) => compileTemplate(template).run(payload);
const val = (template: string, payload: string) => {
  const r = run(template, payload);
  return r.type === "value" ? r.value : "GAP";
};

test("operands: value, value_json with .key, ['key'], [\"key\"], [0], numbers", () => {
  assert.equal(val("{{ value }}", "21.5"), "21.5");
  assert.equal(val("{{ value_json.soil_moisture }}", '{"soil_moisture": 41}'), 41);
  assert.equal(val("{{ value_json['AM2301'].Temperature }}", '{"AM2301":{"Temperature":19.3}}'), 19.3);
  assert.equal(val('{{ value_json["temperature:0"].tC }}', '{"temperature:0":{"tC":7.25}}'), 7.25);
  assert.equal(val("{{ value_json.list[1] }}", '{"list":[1,2,3]}'), 2);
  assert.equal(val("{{ 42 }}", "x"), 42);
  assert.equal(val("{{value_json.a}}", '{"a":"12.5"}'), "12.5", "no spaces needed");
  assert.equal(val("{{- value_json.a -}}", '{"a":3}'), 3, "whitespace control markers");
});

test("precedence as in Jinja: a filter binds tighter than * and /", () => {
  // (value_json.x | float) * 100, not value_json.x | (float * 100)
  assert.equal(val("{{ value_json.x | float * 100 }}", '{"x":"0.42"}'), 42);
  // round applies to the product inside the parentheses
  assert.equal(val("{{ (value | float * 0.1) | round(1) }}", "123"), 12.3);
  // without parentheses round binds to 0.1 only: 123 * round(0.1, 1)
  assert.equal(val("{{ value | float * 0.1 | round(1) }}", "123"), 123 * 0.1);
  assert.equal(val("{{ value | float / 10 }}", "215"), 21.5);
  assert.equal(val("{{ value | float / 2 * 3 }}", "10"), 15, "left to right");
  assert.equal(val("{{ (value_json.raw | float) / 1023 * 100 | round(0) }}", '{"raw":1023}'), 100);
  assert.equal(val("{{ ((value | float) / 4) * (2) }}", "8"), 4, "nested parentheses");
});

test("unary minus: Jinja applies the filter to the negated operand", () => {
  assert.equal(val("{{ -value_json.t }}", '{"t":3}'), -3);
  assert.equal(val("{{ -value_json.t | float }}", '{"t":3}'), -3);
  // (-"3") fails in Python before float sees it
  assert.equal(val("{{ -value | float }}", "3"), "GAP");
  assert.equal(val("{{ -(value | float) }}", "3"), -3);
  assert.equal(val("{{ value | float * -1 }}", "3"), -3);
});

test("filters: float, float(0), float(default=0), int, int(default=0), round(n), default(x)", () => {
  assert.equal(val("{{ value | float }}", " 12.5 "), 12.5);
  assert.equal(val("{{ value | float }}", "abc"), "GAP", "float without a default fails on text");
  assert.equal(val("{{ value | float(0) }}", "abc"), 0);
  assert.equal(val("{{ value | float(default=-1) }}", "abc"), -1);
  assert.equal(val("{{ value | int }}", "3.7"), 3, "int truncates");
  assert.equal(val("{{ value | int }}", "-3.7"), -3);
  assert.equal(val("{{ value | int(default=0) }}", "x"), 0);
  assert.equal(val("{{ value | round }}", "2.5"), 2, "Python rounds half to even");
  assert.equal(val("{{ value | round(1) }}", "2.25"), 2.2);
  assert.equal(val("{{ value | round(2) }}", "2.675"), 2.67, "the binary value decides, as in Python");
  assert.equal(val("{{ value_json.missing | default(5) }}", "{}"), 5);
  assert.equal(val("{{ value_json.there | default(5) }}", '{"there":7}'), 7);
  assert.equal(pyRound(-2.5, 0), -2);
  assert.equal(pyRound(0.125, 2), 0.12);
});

test("a missing key is a gap unless a default supplies a value", () => {
  assert.equal(val("{{ value_json.soil_moisture }}", '{"temperature":20}'), "GAP");
  assert.equal(val("{{ value_json.soil_moisture | float }}", '{"temperature":20}'), "GAP");
  assert.equal(val("{{ value_json.soil_moisture | float(default=0) }}", '{"temperature":20}'), 0);
  assert.equal(val("{{ value_json.a | default(1) | float * 2 }}", "{}"), 2);
  // As in Jinja: a key of an undefined value fails, so the default after it cannot help.
  assert.equal(val("{{ value_json.a.b | default(1) }}", "{}"), "GAP");
  assert.equal(val("{{ value_json.list[5] }}", '{"list":[1]}'), "GAP");
  assert.equal(val("{{ value_json.x }}", "not json"), "GAP", "value_json of a non-JSON payload is undefined");
  assert.equal(val("{{ value_json.x }}", '{"x":null}'), "GAP", "None renders as a gap");
  assert.equal(val("{{ value_json.x }}", '{"x":{"y":1}}'), "GAP", "a container is no value");
  assert.equal(val("{{ value_json.x }}", '{"x":""}'), "GAP");
});

test("arithmetic needs numbers: text, division by zero and non-finite results are gaps", () => {
  assert.equal(val("{{ value * 10 }}", "12"), "GAP", "Python would repeat the string; never a number");
  assert.equal(val("{{ value_json.x * 10 }}", '{"x":"12"}'), "GAP");
  assert.equal(val("{{ value | float / 0 }}", "12"), "GAP");
  assert.equal(val("{{ value | float * 1e308 * 10 }}", "12"), "GAP");
  assert.equal(val("{{ value_json.on }}", '{"on":true}'), "True", "booleans render as Python does");
});

test("prototype keys are refused when compiling; inherited properties are never read", () => {
  for (const t of ["{{ value_json.__proto__ }}", "{{ value_json['constructor'] }}", "{{ value_json.a.prototype }}"]) {
    assert.throws(() => compileTemplate(t), TemplateError, t);
  }
  assert.equal(val("{{ value_json.toString }}", "{}"), "GAP", "own properties only");
  assert.equal(val("{{ value_json.length }}", "[1,2]"), "GAP", "an array has indexes, not keys");
  assert.equal(val("{{ value_json.hasOwnProperty }}", '{"a":1}'), "GAP");
});

test("anything outside the subset is refused (problem template), never evaluated", () => {
  const refused = [
    "{{ value_json.a if value_json.a is defined else 0 }}",
    "{{ states('sensor.x') }}",
    "{{ is_state('a', 'b') }}",
    "{{ value ~ '%' }}",
    "{{ value | float + 1 }}",
    "{{ value | multiply(2) }}",
    "{{ value | round(1, 'floor') }}",
    "{% if value %}1{% endif %}",
    "{{ value }} %",
    "{{ value_json.a.b.c.d.e }}",
    `{{ value_json['${"k".repeat(65)}'] }}`,
    "{{ value_json['a\\'b'] }}",
    "{{ value_json[-1] }}",
    "{{ value | default }}",
    "{{ value | float(default=abc) }}",
    "{{ (value_json).a }}",
    "{{ value",
    "value",
    "{{ " + "1 * ".repeat(200) + "1 }}",
  ];
  for (const t of refused) assert.equal(tryCompile(t), null, t);
});

test("JSON paths: a.b, a[0], ['key'], depth 4, the same refusals", () => {
  const p = (path: string, payload: string) => {
    const r = compilePath(path).run(payload);
    return r.type === "value" ? r.value : "GAP";
  };
  assert.equal(p("AM2301.Temperature", '{"AM2301":{"Temperature":19.3}}'), 19.3);
  assert.equal(p("a[0]", '{"a":[5]}'), 5);
  assert.equal(p("['temperature:0'].tC", '{"temperature:0":{"tC":7}}'), 7);
  assert.equal(p("a.b.c.d", '{"a":{"b":{"c":{"d":1}}}}'), 1);
  assert.equal(p("a.missing", '{"a":{}}'), "GAP");
  assert.ok(compilePath("a").json);
  for (const bad of ["a.b.c.d.e", "__proto__.x", "a.constructor", "a | float", "a * 2", "", "1a", "a.", "value_json.a b"]) {
    assert.throws(() => compilePath(bad), TemplateError, bad);
  }
});

test("value_json is parsed once and only when the template needs it", () => {
  assert.equal(compileTemplate("{{ value | float }}").json, false);
  assert.equal(compileTemplate("{{ value_json.a }}").json, true);
  let parses = 0;
  const prog = compileTemplate("{{ value_json.a * value_json.b }}");
  const r = prog.run('{"a":2,"b":3}', () => {
    parses++;
    return { a: 2, b: 3 };
  });
  assert.deepEqual(r, { type: "value", value: 6 });
  assert.equal(parses, 1);
});

test("number parsing is linear: a 4 KB digit run with junk costs no more than a short payload (no ReDoS)", () => {
  const junk = ["1".repeat(4090) + "x", "1.".repeat(2045) + "x", "1e".repeat(2045), "-".repeat(4090) + "1x", "1_".repeat(2045) + "x", " ".repeat(4090) + "x"];
  const programs = ["{{ value | float(0) }}", "{{ value | int(0) }}", "{{ value_json.v | float(0) }}"].map((t) => compileTemplate(t));
  const t0 = performance.now();
  for (let i = 0; i < 50; i++) {
    for (const s of junk) {
      assert.deepEqual(programs[0].run(s), { type: "value", value: 0 });
      assert.deepEqual(programs[1].run(s), { type: "value", value: 0 });
      assert.deepEqual(programs[2].run(JSON.stringify({ v: s })), { type: "value", value: 0 });
      assert.equal(parseState("temperature", "gauge", "°C", s).type, "invalid");
    }
  }
  // 50 × 6 × 4 parses of 4 KB; quadratic backtracking took ~15 ms each (minutes in total).
  assert.ok(performance.now() - t0 < 1500, `took ${Math.round(performance.now() - t0)} ms`);
  // Ordinary numbers still parse, the cap leaves room for long decimals.
  assert.equal(val("{{ value | float(0) }}", "  -12.5e1 "), -125);
  assert.equal(val("{{ value | float(0) }}", "1_000.5"), 1000.5);
  assert.equal(parseNumberText("0." + "1".repeat(60)), Number("0." + "1".repeat(60)));
  assert.equal(parseNumberText("1".repeat(65)), null);
});
