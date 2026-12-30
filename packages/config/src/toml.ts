import {
  Cursor, Output, dataProperty, dict, exportLayer, i64, importLayer, limits, refusal, scalarUnicode, tableKeys,
} from "./interchange.js";
import type { ConfigLayerEdit, ConfigLayerOptions, InterchangeErrorCode } from "./interchange.js";
import type { Assignment } from "./types.js";

export { ConfigInterchangeError, type ConfigLayerEdit, type ConfigLayerOptions, type InterchangeErrorCode } from "./interchange.js";

export type TomlValue = string | boolean | bigint | TomlFloat | readonly TomlValue[] | TomlTable;
export type TomlTable = { readonly [key: string]: TomlValue };

const fail = refusal("toml");
const numberLimit = 256;
const decimal = /^([+-]?)(0|[1-9](?:_?[0-9])*)(?:\.([0-9](?:_?[0-9])*))?(?:[eE]([+-]?[0-9](?:_?[0-9])*))?$/;
const special = /^[+-]?(?:inf|nan)$/;
const integer = /^(?:[+-]?(?:0|[1-9](?:_?[0-9])*)|0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const bare = /^[A-Za-z0-9_-]+$/;
const bareChar = /[A-Za-z0-9_-]/;
const valueEnd = /[ \t\n#,\]}]/;
const escaped = new Map([
  ['"', '"'], ["\\", "\\"], ["b", "\b"], ["t", "\t"], ["n", "\n"], ["f", "\f"], ["r", "\r"],
]);

function floatParts(text: string) {
  const match = decimal.exec(text);
  return match && (match[3] !== undefined || match[4] !== undefined) ? match : null;
}

function canonicalFloat(text: string): string {
  if (typeof text !== "string") return fail("InvalidValue", "Expected a TOML float literal");
  if (text.length > numberLimit) fail("LimitExceeded", "Numeric literal is too long");
  if (special.test(text)) return text.replace(/^\+/, "");
  const match = floatParts(text);
  if (!match) return fail("InvalidValue", "Expected a TOML float literal");
  const sign = match[1] === "-" ? "-" : "";
  const whole = match[2]!.replaceAll("_", "");
  const fraction = (match[3] ?? "").replaceAll("_", "");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return `${sign}0.0`;
  const exponent = BigInt((match[4] ?? "0").replaceAll("_", "")) + BigInt(digits.length - fraction.length - 1);
  const significant = digits.replace(/0+$/, "");
  const mantissa = significant.length === 1 ? significant : `${significant[0]}.${significant.slice(1)}`;
  const canonical = `${sign}${mantissa}e${exponent}`;
  if (canonical.length > numberLimit) fail("LimitExceeded", "Canonical numeric literal is too long");
  return canonical;
}

export class TomlFloat {
  readonly text: string;

  constructor(text: string) {
    this.text = canonicalFloat(text);
    Object.freeze(this);
  }
}

function wholeBasisPoints(float: TomlFloat): string {
  if (float.text === "0.0" || float.text === "-0.0") return "0";
  const match = /^(-?)([0-9])(?:\.([0-9]+))?e(-?[0-9]+)$/.exec(float.text);
  if (!match) return fail("InvalidValue", "Basis points must be finite whole units");
  const exponent = BigInt(match[4]!);
  const fraction = match[3] ?? "";
  if (exponent < BigInt(fraction.length) || exponent > 18n) {
    return fail("InvalidValue", "Basis points must fit signed i64 without rounding");
  }
  const magnitude = BigInt(match[2]! + fraction) * 10n ** (exponent - BigInt(fraction.length));
  return i64(match[1] ? -magnitude : magnitude, fail);
}

type Branch = { kind: "implicit" | "header" | "dotted"; entries: Map<string, Entry> };
type Entry = Branch | { kind: "value"; value: TomlValue };
const branch = (kind: Branch["kind"]): Branch => ({ kind, entries: new Map() });

function materialize(table: Branch): TomlTable {
  const result = dict<TomlValue>();
  for (const [key, entry] of table.entries) result[key] = entry.kind === "value" ? entry.value : materialize(entry);
  return result;
}

class TomlReader extends Cursor {
  private string(multilineAllowed: boolean): string {
    const quote = this.take();
    const multiline = multilineAllowed && this.eat(quote + quote);
    if (multiline) this.eat("\n");
    const parts: string[] = [];
    while (this.peek()) {
      const ch = this.take();
      if (ch === quote) {
        if (!multiline) return parts.join("");
        let count = 1;
        while (count < 6 && this.eat(quote)) count++;
        if (count === 6) this.fail("InvalidSyntax", "Too many closing quotes");
        if (count >= 3) return parts.join("") + quote.repeat(count - 3);
        parts.push(quote.repeat(count));
      } else if (ch === "\n" && !multiline) this.fail("InvalidSyntax", "Unclosed single-line string");
      else if (ch === "\\" && quote === '"') {
        if (multiline && /[ \t\n]/.test(this.peek())) {
          this.spaces();
          if (!this.eat("\n")) this.fail("InvalidSyntax", "Expected a newline after continuation");
          while (/[ \t\n]/.test(this.peek())) this.pos++;
        } else {
          const escape = this.take();
          if (escape === "u" || escape === "U") {
            const count = escape === "u" ? 4 : 8;
            const hex = this.text.slice(this.pos, this.pos + count);
            if (hex.length !== count || !/^[0-9a-fA-F]+$/.test(hex)) this.fail("InvalidSyntax", "Invalid Unicode escape");
            this.pos += count;
            const point = Number.parseInt(hex, 16);
            if (point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) this.fail("InvalidSyntax", "Not a Unicode scalar");
            parts.push(String.fromCodePoint(point));
          } else {
            const char = escaped.get(escape);
            if (char === undefined) this.fail("InvalidSyntax", "Unknown string escape");
            parts.push(char);
          }
        }
      } else parts.push(ch);
    }
    return this.fail("InvalidSyntax", "Unclosed string");
  }

  private path(depth: number): string[] {
    const path: string[] = [];
    do {
      this.spaces();
      if (depth + path.length >= limits.depth) this.fail("LimitExceeded", "Key is nested too deeply");
      const ch = this.peek();
      let key: string;
      if (ch === "'" || ch === '"') key = this.string(false);
      else {
        const start = this.pos;
        while (bareChar.test(this.peek())) {
          if (this.pos - start >= limits.key) this.fail("LimitExceeded", "Key is too long");
          this.pos++;
        }
        if (start === this.pos) this.fail("InvalidSyntax", "Expected a key");
        key = this.text.slice(start, this.pos);
      }
      if (key.length > limits.key) this.fail("LimitExceeded", "Key is too long");
      path.push(key);
      this.spaces();
    } while (this.eat("."));
    return path;
  }

  private descend(start: Branch, path: string[], depth: number, kind: "implicit" | "dotted"): Branch {
    let current = start;
    for (const key of path) {
      depth++;
      let entry = current.entries.get(key);
      if (!entry) {
        this.node(depth);
        entry = branch(kind);
        current.entries.set(key, entry);
      }
      if (entry.kind === "value" || kind === "dotted" && entry.kind === "header") {
        this.fail("DuplicateKey", "Key is already defined");
      }
      if (kind === "dotted") entry.kind = "dotted";
      current = entry;
    }
    return current;
  }

  private assignment(table: Branch, depth: number) {
    const path = this.path(depth);
    if (!this.eat("=")) this.fail("InvalidSyntax", "Expected '=' after key");
    const key = path.pop()!;
    const parent = this.descend(table, path, depth, "dotted");
    if (parent.entries.has(key)) this.fail("DuplicateKey", "Key is already defined");
    this.spaces();
    parent.entries.set(key, { kind: "value", value: this.value(depth + path.length + 1) });
  }

  private arraySpace() {
    this.spaces();
    while (this.peek() === "#" || this.peek() === "\n") {
      this.lineEnd();
      this.spaces();
    }
  }

  private value(depth: number): TomlValue {
    this.node(depth);
    const ch = this.peek();
    if (ch === "'" || ch === '"') return this.string(true);
    if (this.eat("[")) {
      const items: TomlValue[] = [];
      this.arraySpace();
      while (!this.eat("]")) {
        items.push(this.value(depth + 1));
        this.arraySpace();
        if (this.eat("]")) break;
        if (!this.eat(",")) this.fail("InvalidSyntax", "Expected ',' or ']' in array");
        this.arraySpace();
      }
      return items;
    }
    if (this.eat("{")) {
      const table = branch("header");
      this.spaces();
      if (!this.eat("}")) {
        for (;;) {
          this.assignment(table, depth);
          this.spaces();
          if (this.eat("}")) break;
          if (!this.eat(",")) this.fail("InvalidSyntax", "Expected ',' or '}' in inline table");
          this.spaces();
        }
      }
      return materialize(table);
    }
    const start = this.pos;
    while (this.peek() && !valueEnd.test(this.peek())) this.pos++;
    const token = this.text.slice(start, this.pos);
    if (token === "true") return true;
    if (token === "false") return false;
    if (/^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}:[0-9]{2})/.test(token)) {
      this.fail("Unsupported", "Dates and times are not supported", start);
    }
    if (token.length > numberLimit) this.fail("LimitExceeded", "Numeric literal is too long", start);
    const reject = (code: InterchangeErrorCode, reason: string): never => this.fail(code, reason, start);
    if (integer.test(token)) {
      const value = BigInt(token.replaceAll("_", ""));
      i64(value, reject);
      return value;
    }
    if (special.test(token) || floatParts(token)) return new TomlFloat(token);
    return reject("InvalidSyntax", "Expected a TOML value");
  }

  parse(): TomlTable {
    const root = branch("header");
    this.node(0);
    let active = root;
    let depth = 0;
    while (this.peek()) {
      this.spaces();
      if (this.eat("[")) {
        if (this.eat("[")) this.fail("Unsupported", "Array-of-tables headers are not supported");
        const path = this.path(0);
        if (!this.eat("]")) this.fail("InvalidSyntax", "Expected ']' after header");
        depth = path.length;
        const key = path.pop()!;
        const parent = this.descend(root, path, 0, "implicit");
        const entry = parent.entries.get(key);
        if (entry && entry.kind !== "implicit") this.fail("DuplicateKey", "Table is already defined");
        if (!entry) this.node(depth);
        active = entry ?? branch("header");
        active.kind = "header";
        parent.entries.set(key, active);
      } else if (this.peek() && this.peek() !== "#" && this.peek() !== "\n") this.assignment(active, depth);
      this.lineEnd();
    }
    return materialize(root);
  }
}

const isTable = (value: unknown): value is TomlTable =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === null;

export function importToml(source: string): TomlTable;
export function importToml(source: string, options: ConfigLayerOptions): ConfigLayerEdit[];
export function importToml(source: string, options?: ConfigLayerOptions): TomlTable | ConfigLayerEdit[] {
  const table = new TomlReader(source, "toml").parse();
  if (options === undefined) return table;
  return importLayer(table, options, fail, isTable, (raw, schema) => {
    if (schema.type === "bool" && typeof raw === "boolean") return raw;
    if ((schema.type === "text" || schema.type === "enum_ref") && typeof raw === "string") return raw;
    if (schema.type === "i64" || schema.type === "decimal_bps") {
      if (typeof raw === "bigint") return raw.toString();
      if (schema.type === "decimal_bps" && raw instanceof TomlFloat) return wholeBasisPoints(raw);
    }
    return fail("InvalidValue", "TOML value cannot represent the declared config type");
  });
}

function quote(text: string): string {
  if (text.length > limits.document) fail("LimitExceeded", "String is too long");
  if (!scalarUnicode(text)) fail("InvalidValue", "Invalid Unicode in string");
  return JSON.stringify(text).replaceAll("\x7f", "\\u007f");
}

function writeToml(table: TomlTable): string {
  const output = new Output(fail);
  function writeTable(object: unknown, depth: number, inline: boolean) {
    const keys = tableKeys(object, fail);
    if (inline) output.add("{");
    keys.forEach((key, index) => {
      if (inline && index) output.add(", ");
      output.add(`${bare.test(key) ? key : quote(key)} = `);
      writeValue(dataProperty(object as object, key, fail), depth + 1);
      if (!inline) output.add("\n");
    });
    if (inline) output.add("}");
  }
  function writeValue(value: unknown, depth: number) {
    output.node(depth);
    if (typeof value === "string") output.add(quote(value));
    else if (typeof value === "boolean") output.add(String(value));
    else if (typeof value === "bigint") output.add(i64(value, fail));
    else if (value instanceof TomlFloat) {
      const text = dataProperty(value, "text", fail);
      if (typeof text !== "string") return fail("InvalidValue", "Invalid TOML float");
      output.add(canonicalFloat(text));
    } else if (Array.isArray(value)) {
      if (value.length >= limits.nodes) fail("LimitExceeded", "Too many array items");
      if (Reflect.ownKeys(value).length !== value.length + 1) fail("InvalidValue", "Expected a dense array without extra properties");
      output.add("[");
      for (let index = 0; index < value.length; index++) {
        if (index) output.add(", ");
        writeValue(dataProperty(value, String(index), fail), depth + 1);
      }
      output.add("]");
    } else writeTable(value, depth, true);
  }
  output.node(0);
  writeTable(table, 0, false);
  return output.finish();
}

export function exportToml(table: TomlTable): string;
export function exportToml(assignments: readonly Assignment[], options: ConfigLayerOptions): string;
export function exportToml(source: TomlTable | readonly Assignment[], options?: ConfigLayerOptions): string {
  return writeToml(options === undefined ? source as TomlTable : exportLayer(source as readonly Assignment[], options, fail,
    (kind, value) => kind === "i64" ? BigInt(value) : value));
}
