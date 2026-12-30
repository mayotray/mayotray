import {
  Cursor, Output, dataProperty, dict, exportLayer, horizontal, importLayer, limits, ordered, readI64, refusal,
  scalarUnicode, tableKeys,
} from "./interchange.js";
import type { ConfigLayerEdit, ConfigLayerOptions } from "./interchange.js";
import type { Assignment } from "./types.js";

export { ConfigInterchangeError, type ConfigLayerEdit, type ConfigLayerOptions, type InterchangeErrorCode } from "./interchange.js";

export type DotenvOptions = { prefix?: string; delimiter?: string };
export type DotenvLayerOptions = DotenvOptions & ConfigLayerOptions;
export type DotenvTable = { readonly [key: string]: string | DotenvTable };

type MutableTable = { [key: string]: string | MutableTable };
const fail = refusal("dotenv");
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const nameChar = /[A-Za-z0-9_]/;
const escaped = new Map([["\\", "\\"], ['"', '"'], ["n", "\n"], ["r", "\r"], ["t", "\t"]]);

class NameMapping {
  private readonly prefix: string;
  private readonly delimiter: string | undefined;

  constructor(options: DotenvOptions) {
    if (options === null || typeof options !== "object") fail("InvalidValue", "Expected dotenv options");
    const { prefix = "", delimiter } = options;
    if (typeof prefix !== "string" || prefix.length > 64 || prefix && !envName.test(prefix) ||
      delimiter !== undefined && (typeof delimiter !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(delimiter))) {
      fail("InvalidValue", "Invalid environment prefix or delimiter");
    }
    this.prefix = prefix;
    this.delimiter = delimiter;
  }

  path(name: string): string[] {
    const rest = name.startsWith(this.prefix) ? name.slice(this.prefix.length) : "";
    return this.delimiter === undefined ? [rest] : rest.split(this.delimiter);
  }

  name(path: string[]): string {
    if (path.length !== 1 && this.delimiter === undefined) fail("Unsupported", "Nested dotenv keys need a delimiter");
    const name = this.prefix + path.join(this.delimiter ?? "");
    if (name.length > limits.key) fail("LimitExceeded", "Environment key is too long");
    if (!envName.test(name)) fail("InvalidValue", "Invalid environment key");
    const decoded = this.path(name);
    if (path.some((part, i) => !part || part !== decoded[i]) || decoded.length !== path.length) {
      fail("InvalidValue", "Delimiter makes the environment key ambiguous");
    }
    return name;
  }
}

class DotenvReader extends Cursor {
  private name(): string {
    const start = this.pos;
    while (nameChar.test(this.peek())) {
      if (this.pos - start >= limits.key) this.fail("LimitExceeded", "Environment key is too long");
      this.pos++;
    }
    const name = this.text.slice(start, this.pos);
    if (!envName.test(name)) this.fail("InvalidSyntax", "Expected an environment key", start);
    return name;
  }

  private value(): string {
    const quote = this.peek();
    if (quote === "'" || quote === '"') {
      this.pos++;
      const parts: string[] = [];
      while (this.peek()) {
        const ch = this.take();
        if (ch === quote) return parts.join("");
        if (quote === '"' && ch === "\\") {
          const decoded = escaped.get(this.take());
          if (decoded === undefined) this.fail("InvalidSyntax", "Unknown double-quoted escape");
          parts.push(decoded);
        } else parts.push(ch);
      }
      return this.fail("InvalidSyntax", "Unclosed quoted value");
    }
    const start = this.pos;
    let end = start;
    while (this.peek() && this.peek() !== "#" && this.peek() !== "\n") {
      const ch = this.take();
      if (ch === "'" || ch === '"') this.fail("InvalidSyntax", "Quote inside an unquoted value");
      if (!horizontal(ch)) end = this.pos;
    }
    return this.text.slice(start, end);
  }

  parse(mapping: NameMapping): DotenvTable {
    const table = dict<string | MutableTable>();
    this.node(0);
    while (this.peek()) {
      this.spaces();
      if (this.peek() && this.peek() !== "#" && this.peek() !== "\n") {
        const start = this.pos;
        let name = this.name();
        const spaced = horizontal(this.peek());
        this.spaces();
        if (name === "export" && spaced && this.peek() !== "=") {
          name = this.name();
          this.spaces();
        }
        if (!this.eat("=")) this.fail("InvalidSyntax", "Expected '=' after key");
        const path = mapping.path(name);
        if (path.length > limits.depth) this.fail("LimitExceeded", "Environment key is nested too deeply", start);
        if (path.some(part => !part)) this.fail("InvalidValue", "Missing prefix or empty key segment", start);
        let parent = table;
        for (let i = 0; i < path.length - 1; i++) {
          const segment = path[i]!;
          const existing = parent[segment];
          if (typeof existing === "string") this.fail("DuplicateKey", "Key is already defined as a value", start);
          if (existing === undefined) {
            this.node(i + 1);
            parent = parent[segment] = dict();
          } else parent = existing;
        }
        const leaf = path[path.length - 1]!;
        if (Object.hasOwn(parent, leaf)) this.fail("DuplicateKey", "Key is already defined", start);
        this.node(path.length);
        this.spaces();
        parent[leaf] = this.value();
      }
      this.lineEnd();
    }
    return table;
  }
}

const isTable = (value: unknown): value is DotenvTable => value !== null && typeof value === "object";
const layerOptions = (options: DotenvOptions): options is DotenvLayerOptions => "layer" in options || "keys" in options;

export function importDotenv(source: string, options: DotenvLayerOptions): ConfigLayerEdit[];
export function importDotenv(source: string, options?: DotenvOptions): DotenvTable;
export function importDotenv(source: string, options: DotenvOptions = {}): DotenvTable | ConfigLayerEdit[] {
  const table = new DotenvReader(source, "dotenv").parse(new NameMapping(options));
  if (!layerOptions(options)) return table;
  return importLayer(table, options, fail, isTable, (raw, schema) => {
    if (typeof raw !== "string") return fail("InvalidValue", "Expected an environment string");
    if (schema.type === "text" || schema.type === "enum_ref") return raw;
    if (schema.type === "i64" || schema.type === "decimal_bps") return readI64(raw, fail);
    if (schema.type === "bool" && (raw === "true" || raw === "false")) return raw === "true";
    return fail("InvalidValue", "Environment value cannot represent the declared config type");
  });
}

function quote(value: string): string {
  if (value.length > limits.document) fail("LimitExceeded", "String is too long");
  if (!scalarUnicode(value) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7f]/.test(value)) {
    fail("InvalidValue", "Unrepresentable environment string");
  }
  return JSON.stringify(value);
}

export function exportDotenv(assignments: readonly Assignment[], options: DotenvLayerOptions): string;
export function exportDotenv(table: DotenvTable, options?: DotenvOptions): string;
export function exportDotenv(source: DotenvTable | readonly Assignment[], options: DotenvOptions = {}): string {
  const mapping = new NameMapping(options);
  const table = layerOptions(options) ? exportLayer(source as readonly Assignment[], options, fail, (_kind, value) => String(value)) : source;
  const output = new Output(fail);
  const rows: { name: string; value: string }[] = [];
  let length = 0;
  function walk(object: unknown, path: string[]) {
    output.node(path.length);
    const keys = tableKeys(object, fail);
    if (!keys.length && path.length) fail("Unsupported", "An empty table has no environment representation");
    for (const segment of keys) {
      const child = [...path, segment];
      const value = dataProperty(object as object, segment, fail);
      if (typeof value === "string") {
        output.node(child.length);
        const name = mapping.name(child);
        const quoted = quote(value);
        length += name.length + quoted.length + 2;
        if (length > limits.document) fail("LimitExceeded", "Document is too long");
        rows.push({ name, value: quoted });
      } else walk(value, child);
    }
  }
  walk(table, []);
  for (const { name, value } of rows.sort((a, b) => ordered(a.name, b.name))) output.add(`${name}=${value}\n`);
  return output.finish();
}
