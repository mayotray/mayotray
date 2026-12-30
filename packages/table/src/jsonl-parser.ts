import { HostError } from "@mayotray/host";

export type TableInterchangeErrorCode =
  | "InvalidRequest" | "InvalidUtf8" | "InvalidJson" | "InvalidRow" | "InvalidColumn"
  | "DuplicateKey" | "UnsafeKey" | "InvalidValue" | "UnsupportedFeature" | "InvalidSource" | "LimitExceeded";

export class TableInterchangeError extends HostError {
  declare readonly code: TableInterchangeErrorCode;

  constructor(code: TableInterchangeErrorCode, details: Record<string, unknown> = {}) {
    super(code, details);
    this.name = "TableInterchangeError";
  }
}

export const maxRows = 10_000;
export const maxColumns = 256;
export const maxSnapshotBytes = 2 * 1024 * 1024;
export const defaultBytes = 8 * 1024 * 1024;
export const hardBytes = 32 * 1024 * 1024;
export const hardLines = 100_000;
export const encoder = new TextEncoder();

export function refuse(code: TableInterchangeErrorCode, details?: Record<string, unknown>): never {
  throw new TableInterchangeError(code, details);
}

export function unsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export class NumberToken {
  constructor(readonly text: string) {}
}

export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = null | boolean | string | NumberToken | JsonValue[] | JsonObject;

export function isNested(value: JsonValue): value is JsonObject | JsonValue[] {
  return value !== null && typeof value === "object" && !(value instanceof NumberToken);
}

const maxDepth = 32;
const maxNodes = 500_000;
const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '"') return i + 1;
    if (text[i] === "\\") i++;
  }
  return -1;
}

function guardDepth(text: string, line: number) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const end = stringEnd(text, i);
      if (end < 0) refuse("InvalidJson", { line, offset: i + 1 });
      i = end - 1;
    } else if (c === "{" || c === "[") {
      if (++depth > maxDepth) refuse("LimitExceeded", { line, limit: "maxDepth", max: maxDepth });
    } else if (c === "}" || c === "]") {
      if (--depth < 0) refuse("InvalidJson", { line, offset: i + 1 });
    }
  }
}

export function readRecords(text: string, maxLines: number, read: (record: JsonObject, line: number) => void) {
  let nodes = 0;
  function parse(text: string, line: number): JsonObject {
    guardDepth(text, line);
    let pos = 0;
    const invalid = () => refuse("InvalidJson", { line, offset: pos + 1 });
    function space() {
      while (text[pos] === " " || text[pos] === "\t") pos++;
    }
    function string(): string {
      const end = stringEnd(text, pos);
      if (end < 0) return invalid();
      let decoded: string;
      try { decoded = JSON.parse(text.slice(pos, end)) as string; } catch { return invalid(); }
      if (!decoded.isWellFormed()) refuse("InvalidUtf8", { line, offset: pos + 1 });
      pos = end;
      return decoded;
    }
    function value(): JsonValue {
      if (++nodes > maxNodes) refuse("LimitExceeded", { line, limit: "maxNodes", max: maxNodes });
      space();
      const c = text[pos];
      if (c === '"') return string();
      if (c === "{" || c === "[") {
        const object = c === "{" ? Object.create(null) as JsonObject : undefined;
        const array: JsonValue[] = [];
        const close = object ? "}" : "]";
        pos++;
        space();
        if (text[pos] !== close) {
          for (;;) {
            if (object) {
              if (text[pos] !== '"') return invalid();
              const key = string();
              if (unsafeKey(key)) refuse("UnsafeKey", { line, key });
              if (Object.hasOwn(object, key)) refuse("DuplicateKey", { line, key: key.slice(0, 64) });
              space();
              if (text[pos++] !== ":") return invalid();
              object[key] = value();
            } else {
              array.push(value());
            }
            space();
            if (text[pos] === close) break;
            if (text[pos++] !== ",") return invalid();
            space();
          }
        }
        pos++;
        return object ?? array;
      }
      for (const [token, literal] of [["true", true], ["false", false], ["null", null]] as const) {
        if (text.startsWith(token, pos)) {
          pos += token.length;
          return literal;
        }
      }
      number.lastIndex = pos;
      const token = number.exec(text)?.[0];
      if (token === undefined) return invalid();
      pos += token.length;
      return new NumberToken(token);
    }
    space();
    if (text[pos] !== "{") refuse("InvalidRow", { line, detail: "Expected one JSON object per line" });
    const record = value() as JsonObject;
    space();
    if (pos !== text.length) return invalid();
    return record;
  }

  for (let start = text.startsWith("\ufeff") ? 1 : 0, line = 1; start < text.length; line++) {
    if (line > maxLines) refuse("LimitExceeded", { line, limit: "maxLines", max: maxLines });
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const content = text.slice(start, newline >= 0 && text[end - 1] === "\r" ? end - 1 : end);
    if (!/^[ \t]*$/.test(content)) read(parse(content, line), line);
    start = end + 1;
  }
}

export function compact(value: JsonValue): string {
  if (value instanceof NumberToken) return value.text;
  if (Array.isArray(value)) return `[${value.map(compact).join(",")}]`;
  if (isNested(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${compact(value[key]!)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
