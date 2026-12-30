import { HostError } from "@mayotray/host";
import { isSecretKey } from "./secret-key.js";
import type { Assignment, Key, Value } from "./types.js";

type Format = "toml" | "dotenv";
export type InterchangeErrorCode =
  | "InvalidSyntax" | "DuplicateKey" | "LimitExceeded" | "Unsupported" | "InvalidValue" | "UnsafeSecret";

export class ConfigInterchangeError extends HostError {
  declare readonly code: InterchangeErrorCode;

  constructor(readonly format: Format, code: InterchangeErrorCode, reason: string, readonly offset?: number) {
    super(code, offset === undefined ? { format, reason } : { format, reason, offset });
    this.name = "ConfigInterchangeError";
    this.message = `${format}: ${code}${offset === undefined ? "" : ` at offset ${offset}`}: ${reason}`;
  }
}

export type ConfigLayerOptions = { layer: string; keys: readonly Key[] };
export type ConfigLayerEdit = { op: "set"; assignment: Assignment };

type Fail = (code: InterchangeErrorCode, reason: string) => never;
export const refusal = (format: Format): Fail => (code, reason) => { throw new ConfigInterchangeError(format, code, reason); };
export const limits = { document: 1_048_576, nodes: 16_384, depth: 32, key: 256 } as const;
export const horizontal = (ch: string) => ch === " " || ch === "\t";
export const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const scalarUnicode = (text: string) => !/[\uD800-\uDFFF]/u.test(text);
export const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export class Cursor {
  text: string;
  pos = 0;
  private nodes = 0;

  constructor(text: string, readonly format: Format) {
    const fail = refusal(format);
    if (typeof text !== "string") fail("InvalidValue", "Expected text");
    if (text.length > limits.document) fail("LimitExceeded", "Document is too long");
    this.text = (format === "dotenv" ? text.replace(/^\uFEFF/, "") : text).replaceAll("\r\n", "\n");
    const bad = /[\x00-\x08\x0B-\x1F\x7F\uD800-\uDFFF]/u.exec(this.text);
    if (bad) this.fail("InvalidSyntax", "Invalid source character", bad.index);
  }

  fail(code: InterchangeErrorCode, reason: string, offset = this.pos): never {
    throw new ConfigInterchangeError(this.format, code, reason, offset);
  }

  node(depth: number) {
    if (depth > limits.depth || ++this.nodes > limits.nodes) this.fail("LimitExceeded", "Nesting or node budget exceeded");
  }

  peek() { return this.text[this.pos] ?? ""; }
  take() { return this.text[this.pos++] ?? ""; }
  eat(token: string) {
    if (!this.text.startsWith(token, this.pos)) return false;
    this.pos += token.length;
    return true;
  }

  spaces() {
    while (horizontal(this.peek())) this.pos++;
  }

  lineEnd() {
    this.spaces();
    if (this.eat("#")) {
      const end = this.text.indexOf("\n", this.pos);
      this.pos = end < 0 ? this.text.length : end;
    }
    if (this.peek() && !this.eat("\n")) this.fail("InvalidSyntax", "Expected end of line");
  }
}

export class Output {
  private parts: string[] = [];
  private length = 0;
  private nodes = 0;
  constructor(readonly fail: Fail) {}

  node(depth: number) {
    if (depth > limits.depth || ++this.nodes > limits.nodes) this.fail("LimitExceeded", "Nesting or node budget exceeded");
  }

  add(text: string) {
    if ((this.length += text.length) > limits.document) this.fail("LimitExceeded", "Document is too long");
    this.parts.push(text);
  }

  finish() { return this.parts.join(""); }
}

export function dataProperty(object: object, key: string, fail: Fail): unknown {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (!property || !("value" in property) || !property.enumerable) return fail("InvalidValue", "Expected an own data property");
  return property.value;
}

export function tableKeys(object: unknown, fail: Fail): string[] {
  if (object === null || typeof object !== "object") return fail("InvalidValue", "Expected a plain table");
  const proto: unknown = Object.getPrototypeOf(object);
  if (proto !== null && proto !== Object.prototype) fail("InvalidValue", "Expected a plain table");
  const keys = Reflect.ownKeys(object);
  if (keys.length > limits.nodes) fail("LimitExceeded", "Too many table entries");
  return keys.map(key => {
    if (typeof key !== "string" || !scalarUnicode(key)) return fail("InvalidValue", "Invalid table key");
    if (key.length > limits.key) fail("LimitExceeded", "Key is too long");
    return key;
  }).sort(ordered);
}

export function i64(value: bigint, fail: Fail): string {
  if (BigInt.asIntN(64, value) !== value) fail("InvalidValue", "Integer is outside signed i64");
  return value.toString();
}

export function readI64(value: string, fail: Fail): string {
  if (!/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) fail("InvalidValue", "Expected canonical signed i64 text");
  return i64(BigInt(value), fail);
}

const identifier = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/;
const singular = /^[A-Za-z][A-Za-z0-9_-]*$/;
const kinds = new Set(["bool", "text", "i64", "decimal_bps", "enum_ref", "secret_ref"]);
const maxRows = 512;
const utf8 = new TextEncoder();

class Layer {
  private keys = new Map<string, Key>();
  readonly name: string;

  constructor(options: ConfigLayerOptions, private fail: Fail) {
    if (!options || !validName(options.layer, singular) || !Array.isArray(options.keys)) {
      fail("InvalidValue", "Expected a layer name and config key declarations");
    }
    if (options.keys.length > maxRows) fail("LimitExceeded", "Too many config key declarations");
    this.name = options.layer;
    for (const declaration of options.keys) {
      if (!declaration || !validName(declaration.key, identifier) || !kinds.has(declaration.type)) {
        fail("InvalidValue", "Invalid config key declaration");
      }
      if (this.keys.has(declaration.key)) fail("DuplicateKey", "Duplicate config key declaration");
      this.keys.set(declaration.key, declaration);
    }
  }

  schema(key: string): Key {
    const schema = this.keys.get(key);
    if (!schema) return this.fail("InvalidValue", "No config declaration for key");
    if (schema.type === "secret_ref") this.fail("UnsafeSecret", "Secret references cannot be interchanged");
    return schema;
  }

  publicText(text: string, key: string): string {
    if (text.length > 4096 || utf8.encode(text).length > 4096) this.fail("LimitExceeded", "Config text exceeds 4096 bytes");
    if (!scalarUnicode(text)) this.fail("InvalidValue", "Invalid Unicode in config text");
    if (looksCredential(text) ||
      isSecretKey(key)) {
      this.fail("UnsafeSecret", "Expected public config text");
    }
    return text;
  }

  enumMember(text: string, schema: Key): { enumId: string; member: string } {
    if (!validName(schema.enumId, identifier) || !validName(text, singular)) {
      return this.fail("InvalidValue", "Invalid config enum ID or member");
    }
    return { enumId: schema.enumId, member: text };
  }
}

function looksCredential(value: string): boolean {
  const text = value.toLowerCase();
  return /(?:\bsk[_-]|rk_live_|gh[pousr]_|github_pat_|xox[baprs]-|(?:bearer|basic)\s|-----begin|(?:password|token|api_key)=)/.test(text) ||
    /(?:AKIA|ASIA)[A-Z0-9]{16}/.test(value) || text.includes("eyj") && text.includes(".") ||
    text.includes("://") && text.includes("@");
}

function validName(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.length <= 96 && pattern.test(value) && !looksCredential(value);
}

export function importLayer(
  table: object, options: ConfigLayerOptions, fail: Fail, isTable: (value: unknown) => value is object,
  convert: (raw: unknown, schema: Key) => boolean | string,
): ConfigLayerEdit[] {
  const layer = new Layer(options, fail);
  const edits: ConfigLayerEdit[] = [];
  function walk(object: object, prefix: string) {
    const keys = Object.keys(object).sort(ordered);
    if (prefix && !keys.length) fail("Unsupported", "Empty tables cannot become config assignments");
    for (const segment of keys) {
      if (!singular.test(segment)) fail("InvalidValue", "Table segment is not a config identifier");
      const key = prefix ? `${prefix}.${segment}` : segment;
      const raw = (object as Record<string, unknown>)[segment];
      if (isTable(raw)) {
        walk(raw, key);
        continue;
      }
      if (edits.length >= maxRows) fail("LimitExceeded", "Too many layer assignments");
      const schema = layer.schema(key);
      const value = convert(raw, schema);
      let config: Value;
      switch (schema.type) {
        case "bool": config = { kind: "bool", value: value as boolean }; break;
        case "text": config = { kind: "text", value: layer.publicText(value as string, key) }; break;
        case "enum_ref": config = { kind: "enum_ref", ...layer.enumMember(value as string, schema) }; break;
        case "decimal_bps":
        case "i64": config = { kind: schema.type, value: value as string }; break;
        default: return fail("Unsupported", "Unsupported config type");
      }
      edits.push({ op: "set", assignment: { key, layer: layer.name, value: config } });
    }
  }
  walk(table, "");
  return edits;
}

type LayerTable<T> = { [key: string]: T | LayerTable<T> };
export function exportLayer<T extends string | boolean | bigint>(
  rows: readonly Assignment[], options: ConfigLayerOptions, fail: Fail,
  convert: (kind: "bool" | "text" | "i64", value: boolean | string) => T,
): LayerTable<T> {
  const layer = new Layer(options, fail);
  if (!Array.isArray(rows)) fail("InvalidValue", "Expected config layer assignments");
  if (rows.length > maxRows) fail("LimitExceeded", "Too many layer assignments");
  const result: LayerTable<T> = dict();
  for (const row of rows) {
    if (!row || row.layer !== layer.name || !validName(row.key, identifier) || !row.value || typeof row.value !== "object" ||
      row.sealed !== undefined && row.sealed !== false && row.sealed !== true) fail("InvalidValue", "Invalid config assignment");
    if (row.sealed !== undefined) fail("Unsupported", "A layer file cannot preserve seal metadata");
    const { value, key } = row;
    if (value.kind === "secret_ref") fail("UnsafeSecret", "Secret references cannot be interchanged");
    const schema = layer.schema(key);
    if (schema.type !== value.kind) fail("InvalidValue", "Assignment does not match declared type");
    let raw: T;
    if (value.kind === "bool" && typeof value.value === "boolean") raw = convert("bool", value.value);
    else if (value.kind === "enum_ref" && value.enumId === schema.enumId) {
      raw = convert("text", layer.enumMember(value.member, schema).member);
    } else if (value.kind === "text" && typeof value.value === "string") {
      raw = convert("text", layer.publicText(value.value, key));
    } else if ((value.kind === "i64" || value.kind === "decimal_bps") && typeof value.value === "string") {
      raw = convert("i64", readI64(value.value, fail));
    } else return fail("InvalidValue", "Invalid config value");
    const path = key.split(".");
    let parent = result;
    for (const segment of path.slice(0, -1)) {
      const existing = parent[segment];
      if (existing === undefined) parent = parent[segment] = dict();
      else if (typeof existing === "object") parent = existing;
      else fail("DuplicateKey", "Config keys collide as a table and a value");
    }
    const leaf = path[path.length - 1]!;
    if (Object.hasOwn(parent, leaf)) fail("DuplicateKey", "Config keys collide");
    parent[leaf] = raw;
  }
  return result;
}
