import { IOT_LIMITS } from "../limits.js";
import { NUMBER_TEXT_MAX, parseNumberText } from "./normalize.js";

/**
 * The `value_template` subset of Home Assistant MQTT discovery
 * (docs/design/iot.md §4.6): a tokenizer and a small precedence parser,
 * never a template engine. Nothing here is evaluated as Jinja.
 *
 *   template := "{{" expr "}}"
 *   expr     := filtered (("*" | "/") filtered)*
 *   filtered := unary ("|" filter)*            -- a filter binds tighter than * and /
 *   unary    := "-" unary | primary            -- Jinja: `-x | f` is `(-x) | f`
 *   primary  := ("value" | "value_json") access* | number | "(" expr ")"
 *   access   := "." ident | "[" (string | int) "]"
 *   filter   := float [ "(" num | "default=" num ")" ] | int [ ... ] | round [ "(" int ")" ] | default "(" num ")"
 *
 * Semantics follow Home Assistant's filters: `float` and `int` without a
 * default fail on a value they cannot read (a gap), `round(n)` reads its input
 * as a float, `default(x)` replaces only an undefined value. A missing key is
 * undefined; accessing a key of undefined fails (a gap even with a default
 * after it, as in Jinja). Arithmetic needs numbers: a string operand is a gap
 * (Python would repeat the string). `compilePath` reads the manual JSON path
 * syntax (`a.b`, `a[0]`, `['key']`) into the same program.
 */

export type TemplateResult = { type: "value"; value: string | number } | { type: "gap" };

/** A compiled template or path. `json`: it reads `value_json`, so the payload is parsed as JSON. */
export interface Program {
  readonly json: boolean;
  run(payload: string, json?: () => unknown): TemplateResult;
}

export class TemplateError extends Error {}

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_DEPTH = 4;
const MAX_KEY = 64;

// ---- tokens -------------------------------------------------------------------

type Tok =
  | { t: "open" } | { t: "close" }
  | { t: "ident"; v: string }
  | { t: "num"; v: number; int: boolean }
  | { t: "str"; v: string }
  | { t: "op"; v: "." | "[" | "]" | "(" | ")" | "|" | "*" | "/" | "-" | "," | "=" }
  | { t: "end" };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // Whitespace control markers ({{- and -}}) change nothing for a single expression.
    if (src.startsWith("{{-", i)) { out.push({ t: "open" }); i += 3; continue; }
    if (src.startsWith("{{", i)) { out.push({ t: "open" }); i += 2; continue; }
    if (src.startsWith("-}}", i)) { out.push({ t: "close" }); i += 3; continue; }
    if (src.startsWith("}}", i)) { out.push({ t: "close" }); i += 2; continue; }
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: "num", v: Number(num[0]), int: !num[1] && !num[2] });
      i += num[0].length;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (ident) {
      out.push({ t: "ident", v: ident[0] });
      i += ident[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new TemplateError("unterminated string");
      const v = src.slice(i + 1, end);
      if (v.includes("\\")) throw new TemplateError("escapes are not supported");
      out.push({ t: "str", v });
      i = end + 1;
      continue;
    }
    if (".[]()|*/-,=".includes(c)) {
      out.push({ t: "op", v: c as "." });
      i++;
      continue;
    }
    throw new TemplateError(`unsupported character ${JSON.stringify(c)}`);
  }
  out.push({ t: "end" });
  return out;
}

// ---- syntax tree --------------------------------------------------------------

type Access = { kind: "key"; key: string } | { kind: "index"; index: number };
type FilterName = "float" | "int" | "round" | "default";
type Node =
  | { n: "var"; name: "value" | "value_json"; path: Access[] }
  | { n: "num"; v: number }
  | { n: "neg"; of: Node }
  | { n: "bin"; op: "*" | "/"; l: Node; r: Node }
  | { n: "filter"; name: FilterName; of: Node; arg?: number };

class Parser {
  private i = 0;
  constructor(private readonly toks: Tok[]) {}

  private peek(): Tok {
    return this.toks[this.i];
  }
  private next(): Tok {
    return this.toks[this.i++];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === "op" && t.v === v;
  }
  private expectOp(v: string) {
    if (!this.isOp(v)) throw new TemplateError(`expected ${v}`);
    this.i++;
  }

  template(): Node {
    if (this.next().t !== "open") throw new TemplateError("expected {{");
    const node = this.expr();
    if (this.next().t !== "close") throw new TemplateError("expected }}");
    if (this.next().t !== "end") throw new TemplateError("text after }}");
    return node;
  }

  /** A JSON path: ident access* with the same access rules. */
  path(): Node {
    const first = this.next();
    let path: Access[];
    if (first.t === "ident") {
      path = [this.key(first.v)];
    } else if (first.t === "op" && first.v === "[") {
      this.i--;
      path = [];
    } else throw new TemplateError("a path starts with a key");
    path.push(...this.accesses(path.length));
    if (this.next().t !== "end") throw new TemplateError("unexpected text in the path");
    return { n: "var", name: "value_json", path };
  }

  private expr(): Node {
    let left = this.filtered();
    while (this.isOp("*") || this.isOp("/")) {
      const op = (this.next() as { v: "*" | "/" }).v;
      left = { n: "bin", op, l: left, r: this.filtered() };
    }
    return left;
  }

  private filtered(): Node {
    let node = this.unary();
    while (this.isOp("|")) {
      this.i++;
      node = this.filter(node);
    }
    return node;
  }

  private unary(): Node {
    if (this.isOp("-")) {
      this.i++;
      return { n: "neg", of: this.unary() };
    }
    return this.primary();
  }

  private primary(): Node {
    const t = this.next();
    if (t.t === "num") return { n: "num", v: t.v };
    if (t.t === "op" && t.v === "(") {
      const inner = this.expr();
      this.expectOp(")");
      return inner;
    }
    if (t.t === "ident" && (t.v === "value" || t.v === "value_json")) return { n: "var", name: t.v, path: this.accesses(0) };
    throw new TemplateError(t.t === "ident" ? `unsupported name ${t.v}` : "expected value, value_json, a number or (");
  }

  private key(k: string): Access {
    if (k.length > MAX_KEY) throw new TemplateError("key too long");
    if (FORBIDDEN_KEYS.has(k)) throw new TemplateError("key not allowed");
    return { kind: "key", key: k };
  }

  private accesses(depth: number): Access[] {
    const out: Access[] = [];
    for (;;) {
      if (this.isOp(".")) {
        this.i++;
        const t = this.next();
        if (t.t !== "ident") throw new TemplateError("expected a key after .");
        out.push(this.key(t.v));
      } else if (this.isOp("[")) {
        this.i++;
        const t = this.next();
        if (t.t === "str") out.push(this.key(t.v));
        else if (t.t === "num" && t.int) out.push({ kind: "index", index: t.v });
        else throw new TemplateError("expected a quoted key or an index in [ ]");
        this.expectOp("]");
      } else break;
      if (depth + out.length > MAX_DEPTH) throw new TemplateError("path too deep");
    }
    return out;
  }

  private literal(): number {
    let sign = 1;
    if (this.isOp("-")) {
      this.i++;
      sign = -1;
    }
    const t = this.next();
    if (t.t !== "num") throw new TemplateError("expected a number");
    return sign * t.v;
  }

  private filter(of: Node): Node {
    const t = this.next();
    if (t.t !== "ident") throw new TemplateError("expected a filter name");
    const name = t.v;
    if (name !== "float" && name !== "int" && name !== "round" && name !== "default") throw new TemplateError(`unsupported filter ${name}`);
    if (!this.isOp("(")) {
      if (name === "default") throw new TemplateError("default needs a value");
      return { n: "filter", name, of };
    }
    this.i++;
    let arg: number | undefined;
    if (this.isOp(")")) {
      if (name === "default") throw new TemplateError("default needs a value");
    } else if (name === "round") {
      const p = this.next();
      if (p.t !== "num" || !p.int || p.v > 10) throw new TemplateError("round takes a whole number of digits");
      arg = p.v;
    } else if (name === "default") {
      arg = this.literal();
    } else {
      // float(0), float(default=0), int(0), int(default=0)
      const p = this.peek();
      if (p.t === "ident") {
        if (p.v !== "default") throw new TemplateError(`unsupported argument ${p.v}`);
        this.i++;
        this.expectOp("=");
      }
      arg = this.literal();
    }
    this.expectOp(")");
    return { n: "filter", name, of, arg };
  }
}

// ---- evaluation ---------------------------------------------------------------

const UNDEFINED = Symbol("undefined");
type Val = unknown;
/** Thrown inside evaluation: Home Assistant would render an error; the reading is a gap. */
class Fail extends Error {}

const usesJson = (node: Node): boolean => {
  switch (node.n) {
    case "var": return node.name === "value_json";
    case "num": return false;
    case "neg": return usesJson(node.of);
    case "bin": return usesJson(node.l) || usesJson(node.r);
    case "filter": return usesJson(node.of);
  }
};

/** Python's float() on a template value. */
function toFloat(v: Val): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim();
    // Cap before any regex: a 4 KB payload must not cost more than a short one.
    if (t.length > NUMBER_TEXT_MAX * 2) return null;
    return parseNumberText(t.replace(/(\d)_(?=\d)/g, "$1"));
  }
  return null;
}

/** Python's round(x, n): the exact binary value decides, an exact tie goes to the even digit. */
export function pyRound(x: number, digits: number): number {
  // toFixed rounds the exact value too, but an exact tie away from zero.
  let r = Number(x.toFixed(digits));
  const [int, frac = ""] = Math.abs(x).toFixed(Math.min(100, digits + 60)).split(".");
  if (/^50*$/.test(frac.slice(digits))) {
    const kept = `${int}${frac.slice(0, digits)}`;
    if (Number(kept.at(-1)) % 2 === 0) r = Math.sign(x) * Number(`${int}.${frac.slice(0, digits) || "0"}`);
  }
  return r === 0 ? 0 : r;
}

function walk(base: Val, path: readonly Access[]): Val {
  let cur = base;
  for (const a of path) {
    if (cur === UNDEFINED) throw new Fail("access on undefined");
    if (a.kind === "index") {
      cur = Array.isArray(cur) && a.index < cur.length ? cur[a.index] : UNDEFINED;
    } else if (cur !== null && typeof cur === "object" && !Array.isArray(cur) && Object.hasOwn(cur, a.key)) {
      cur = (cur as Record<string, unknown>)[a.key];
    } else cur = UNDEFINED;
  }
  return cur;
}

function evaluate(node: Node, payload: string, json: () => Val): Val {
  switch (node.n) {
    case "num":
      return node.v;
    case "var":
      return walk(node.name === "value" ? payload : json(), node.path);
    case "neg": {
      const v = evaluate(node.of, payload, json);
      const n = typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : null;
      if (n === null) throw new Fail("negating a non-number");
      return -n;
    }
    case "bin": {
      const l = evaluate(node.l, payload, json);
      const r = evaluate(node.r, payload, json);
      const a = typeof l === "number" ? l : typeof l === "boolean" ? Number(l) : null;
      const b = typeof r === "number" ? r : typeof r === "boolean" ? Number(r) : null;
      if (a === null || b === null) throw new Fail("arithmetic on a non-number");
      if (node.op === "/" && b === 0) throw new Fail("division by zero");
      return node.op === "*" ? a * b : a / b;
    }
    case "filter": {
      const v = evaluate(node.of, payload, json);
      switch (node.name) {
        case "default":
          return v === UNDEFINED ? node.arg : v;
        case "float": {
          const f = v === UNDEFINED ? null : toFloat(v);
          if (f !== null) return f;
          if (node.arg === undefined) throw new Fail("float without a default");
          return node.arg;
        }
        case "int": {
          if (v !== UNDEFINED) {
            if (typeof v === "string" && v.length <= NUMBER_TEXT_MAX * 2 && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
            const f = toFloat(v);
            if (f !== null && Number.isFinite(f)) return Math.trunc(f);
          }
          if (node.arg === undefined) throw new Fail("int without a default");
          return Math.trunc(node.arg);
        }
        case "round": {
          const f = v === UNDEFINED ? null : toFloat(v);
          if (f === null || !Number.isFinite(f)) throw new Fail("round of a non-number");
          return pyRound(f, node.arg ?? 0);
        }
      }
    }
  }
}

/** How Home Assistant renders the result, as the state string the normalizer reads; undefined, None and containers are gaps. */
function render(v: Val): TemplateResult {
  if (typeof v === "number") return Number.isFinite(v) ? { type: "value", value: v } : { type: "gap" };
  if (typeof v === "string") return v.trim() === "" ? { type: "gap" } : { type: "value", value: v };
  if (typeof v === "boolean") return { type: "value", value: v ? "True" : "False" };
  return { type: "gap" };
}

function program(node: Node): Program {
  const json = usesJson(node);
  return {
    json,
    run(payload, parseJson) {
      let parsed: Val = UNDEFINED;
      let done = false;
      const getJson = () => {
        if (!done) {
          done = true;
          const v = parseJson ? parseJson() : safeJson(payload);
          parsed = v === undefined ? UNDEFINED : v;
        }
        return parsed;
      };
      try {
        return render(evaluate(node, payload, getJson));
      } catch (err) {
        if (err instanceof Fail) return { type: "gap" };
        throw err;
      }
    },
  };
}

/** JSON.parse that answers undefined for a payload that is not JSON (value_json is then undefined, as in Home Assistant). */
export function safeJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

/** Compiles a value_template of the subset; throws TemplateError for anything else (problem "template"). */
export function compileTemplate(template: string): Program {
  if (template.length > IOT_LIMITS.templateChars) throw new TemplateError("template too long");
  return program(new Parser(tokenize(template)).template());
}

/** Compiles a JSON path (`a.b`, `a[0]`, `['key']`, depth ≤ 4); throws TemplateError. */
export function compilePath(path: string): Program {
  if (!path.trim() || path.length > IOT_LIMITS.pathChars) throw new TemplateError("bad path length");
  return program(new Parser(tokenize(path)).path());
}

/** compileTemplate without throwing: null for a template outside the subset. */
export function tryCompile(template: string): Program | null {
  try {
    return compileTemplate(template);
  } catch (err) {
    if (err instanceof TemplateError) return null;
    throw err;
  }
}
