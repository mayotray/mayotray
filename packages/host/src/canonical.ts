function invalid(): never {
  throw new TypeError("Expected canonical JSON");
}

const ascii = new TextDecoder();
const nonAscii = /[^\x00-\x7f]/;
const maxChunk = 32 * 1024;
const maxDepth = 32;
const quoteMark = 34, backslash = 92, comma = 44, colon = 58;
const openArray = 91, closeArray = 93, openObject = 123, closeObject = 125;

function field(object: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
  return descriptor.value;
}

function literal(value: unknown): string {
  if (value === null || typeof value === "boolean" ||
      (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0))) return String(value);
  if (typeof value !== "string" || !value.isWellFormed()) invalid();
  return JSON.stringify(value);
}

export function canonical(root: unknown): string {
  if (root === null || typeof root !== "object") return literal(root);
  let buffer = new Uint8Array(256);
  let used = 0;
  let result = "";

  function flush() {
    if (used) result += ascii.decode(buffer.subarray(0, used));
    used = 0;
  }

  function reserveWithSeparator(size: number) {
    if (used + size >= buffer.length) {
      flush();
      if (buffer.length < maxChunk) buffer = new Uint8Array(Math.min(maxChunk, Math.max(size + 1, buffer.length * 4)));
    }
  }

  function escaped(text: string, key: boolean) {
    if (key && nonAscii.test(text)) invalid();
    flush();
    result += literal(text);
  }

  function quote(text: string, key: boolean) {
    if (text.length + 2 >= maxChunk) return escaped(text, key);
    reserveWithSeparator(text.length + 2);
    let pos = used;
    buffer[pos++] = quoteMark;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 32 || c > 127 || c === quoteMark || c === backslash) return escaped(text, key);
      buffer[pos++] = c;
    }
    buffer[pos++] = quoteMark;
    used = pos;
  }

  function write(value: unknown, depth: number) {
    if (typeof value === "string") return quote(value, false);
    if (value === null || typeof value !== "object") {
      const token = literal(value);
      reserveWithSeparator(token.length);
      for (let i = 0; i < token.length; i++) buffer[used++] = token.charCodeAt(i);
      return;
    }
    if (depth >= maxDepth) invalid();
    const keys = Object.getOwnPropertyNames(value);
    if (Object.getOwnPropertySymbols(value).length) invalid();
    reserveWithSeparator(1);
    if (Array.isArray(value)) {
      if (keys.length !== value.length + 1) invalid();
      buffer[used++] = openArray;
      for (let i = 0; i < value.length; i++) {
        if (i) buffer[used++] = comma;
        write(field(value, i), depth + 1);
      }
      reserveWithSeparator(1);
      buffer[used++] = closeArray;
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) invalid();
    for (let i = 1; i < keys.length; i++) {
      if (keys[i - 1]! > keys[i]!) {
        keys.sort();
        break;
      }
    }
    buffer[used++] = openObject;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (i) buffer[used++] = comma;
      quote(key, true);
      buffer[used++] = colon;
      write(field(value, key), depth + 1);
    }
    reserveWithSeparator(1);
    buffer[used++] = closeObject;
  }

  write(root, 0);
  flush();
  return result;
}

function exceedsBytes(text: string, maxBytes: number) {
  let bytes = text.length;
  if (bytes > maxBytes) return true;
  if (bytes * 3 <= maxBytes) return false;
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)!;
    if (point < 0x80) continue;
    bytes += point < 0x800 ? 1 : 2;
    if (bytes > maxBytes) return true;
    if (point > 0xffff) i++;
  }
  return false;
}

export function parseCanonical(text: string, maxBytes = 32 * 1024 * 1024): unknown {
  if (typeof text !== "string") invalid();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid maxBytes");
  if (exceedsBytes(text, maxBytes)) throw new RangeError("Canonical JSON exceeds maxBytes");
  const value: unknown = JSON.parse(text);
  if (!text.isWellFormed()) invalid();
  let at = 0;

  function stringToken(): string | undefined {
    const start = at - 1;
    let escaped = false;
    while (at < text.length) {
      const c = text.charCodeAt(at++);
      if (c === quoteMark) break;
      if (c === backslash) {
        escaped = true;
        at++;
      }
    }
    if (!escaped) return;
    const token = text.slice(start, at);
    const decoded: string = JSON.parse(token);
    if (literal(decoded) !== token) invalid();
    return decoded;
  }

  function scan(depth: number) {
    const c = text[at++]!;
    if (c === '"') {
      stringToken();
      return;
    }
    if (c === "[" || c === "{") {
      if (depth >= maxDepth) invalid();
      const end = c === "[" ? "]" : "}";
      if (text[at] === end) {
        at++;
        return;
      }
      let previous: string | undefined;
      do {
        if (c === "{") {
          if (text[at++] !== '"') invalid();
          const start = at;
          const name = stringToken() ?? text.slice(start, at - 1);
          if ((previous !== undefined && previous >= name) || nonAscii.test(name) || text[at++] !== ":") invalid();
          previous = name;
        }
        scan(depth + 1);
      } while (text[at++] === ",");
      if (text[at - 1] !== end) invalid();
      return;
    }
    if (c === "t" || c === "n" || c === "f") {
      at += c === "f" ? 4 : 3;
      return;
    }
    if (c !== "-" && (c < "0" || c > "9")) invalid();
    const start = at - 1;
    while (text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57) at++;
    if ((c === "-" && text[start + 1] === "0") ||
        (at - start >= 16 && !Number.isSafeInteger(Number(text.slice(start, at))))) invalid();
  }

  scan(0);
  if (at !== text.length) invalid();
  return value;
}
