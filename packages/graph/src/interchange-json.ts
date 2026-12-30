import { exactInteger, limit, requireGraph, syntax } from "./interchange.js";

export function parseInterchangeJson(text: string): unknown {
  let offset = 0, values = 0;
  const white = /[ \r\n\t]*/y;
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const invalid = (message: string): never => syntax(message, offset);
  function skip() {
    white.lastIndex = offset;
    white.exec(text);
    offset = white.lastIndex;
  }
  function take(symbol: string): boolean {
    skip();
    if (text[offset] !== symbol) return false;
    offset++;
    return true;
  }
  function string(): string {
    if (text[offset] !== '"') invalid("Expected a JSON string");
    const start = offset++;
    while (offset < text.length) {
      const c = text[offset++];
      if (c === '"') {
        let value: string;
        try { value = JSON.parse(text.slice(start, offset)) as string; } catch { return invalid("Invalid JSON string"); }
        requireGraph(value.isWellFormed(), "JSON string contains invalid Unicode");
        return value;
      }
      if (c === "\\") offset++;
    }
    return invalid("Unclosed JSON string");
  }
  function value(depth: number): unknown {
    limit(depth <= 8, "JSON nesting");
    limit(++values <= 262144, "JSON value count");
    if (take("{")) {
      const object: Record<string, unknown> = Object.create(null);
      if (!take("}")) {
        do {
          skip();
          const key = string();
          if (Object.hasOwn(object, key)) invalid("Duplicate JSON key");
          if (!take(":")) invalid("Expected ':' after JSON key");
          object[key] = value(depth + 1);
        } while (take(","));
        if (!take("}")) invalid("Expected '}' after JSON members");
      }
      return object;
    }
    if (take("[")) {
      const array: unknown[] = [];
      if (!take("]")) {
        do { array.push(value(depth + 1)); } while (take(","));
        if (!take("]")) invalid("Expected ']' after JSON items");
      }
      return array;
    }
    if (text[offset] === '"') return string();
    if (text.startsWith("true", offset)) { offset += 4; return true; }
    if (text.startsWith("false", offset)) { offset += 5; return false; }
    if (text.startsWith("null", offset)) { offset += 4; return null; }
    number.lastIndex = offset;
    const token = number.exec(text);
    if (!token) return invalid("Expected a JSON value");
    offset = number.lastIndex;
    return exactInteger(token[0]);
  }
  const result = value(0);
  skip();
  if (offset !== text.length) invalid("Unexpected content after JSON value");
  return result;
}
