import { HostError } from "@mayotray/host";

export type N8nOptions = { partial?: boolean };
export type N8nLoss = { code: string; location: string; detail: string };
export class N8nError extends HostError {
  declare readonly code: "InvalidRequest" | "Unsupported" | "LimitExceeded";

  constructor(
    code: N8nError["code"],
    readonly location = "",
    readonly detail: string = code,
  ) {
    super(code, { location, detail });
    this.name = "N8nError";
    this.message = `${code} at ${location || "/"}: ${detail}`;
  }
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new N8nError("InvalidRequest");
}

export function limit(condition: unknown): asserts condition {
  if (!condition) throw new N8nError("LimitExceeded");
}

export function support(condition: unknown, detail = "Unsupported properties"): asserts condition {
  if (!condition) throw new N8nError("Unsupported", "", detail);
}

export type ObjectData = Record<string, unknown>;

export function object(value: unknown): ObjectData {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as ObjectData;
}

export function list(value: unknown, max: number): unknown[] {
  check(Array.isArray(value));
  limit(value.length <= max);
  return value;
}

export function only(value: unknown, ...fields: string[]): ObjectData {
  const data = object(value);
  support(Object.keys(data).every(key => fields.includes(key)));
  return data;
}

export function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

export function id(value: unknown): string {
  check(typeof value === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(value));
  return value;
}

const encoder = new TextEncoder();

export function text(value: unknown, max = 4096): string {
  check(typeof value === "string");
  limit(encoder.encode(value).length <= max);
  support(!/^\s*=|\{\{|\}\}/.test(value), "Expressions are unsupported");
  support(!/:\/\/[^/\s]*@|\b(?:bearer|basic)\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]/i.test(value),
    "Credential-like text is unsupported");
  return value;
}

export function field(value: unknown): string {
  const key = port(value);
  support(!/(?:authorization|password|credential|secret|token|api[_.-]?key|cookie)/i.test(key),
    "Credential fields are unsupported");
  support(/^[A-Za-z0-9_.-]+$/.test(key), "Unsupported field name");
  return key;
}

export function port(value: unknown): string {
  const label = text(value, 96);
  check(label.length > 0);
  return label;
}

export function json(input: unknown): ObjectData {
  let entries = 50_000;
  let chars = 1_048_576;
  function string(value: string) {
    chars -= value.length;
    limit(chars >= 0);
    check(value.isWellFormed());
  }
  function copy(value: unknown, depth: number): unknown {
    limit(--entries >= 0 && depth <= 24);
    if (typeof value === "string") string(value);
    else if (value !== null && typeof value === "object") {
      const array = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      check(array ? proto === Array.prototype : proto === null || proto === Object.prototype);
      if (array) limit(value.length <= 512);
      const keys = Reflect.ownKeys(value);
      limit(keys.length <= 1024);
      if (array) check(keys.length === value.length + 1);
      const result: ObjectData | unknown[] = array ? [] : Object.create(null);
      for (const key of keys) {
        if (array && key === "length") continue;
        check(typeof key === "string");
        string(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        check(descriptor?.enumerable && "value" in descriptor);
        if (Array.isArray(result)) {
          check(key === String(result.length));
          result.push(copy(descriptor.value, depth + 1));
        } else result[key] = copy(descriptor.value, depth + 1);
      }
      return result;
    } else check(value === null || typeof value === "boolean" || Number.isFinite(value));
    return value;
  }
  return object(copy(input, 0));
}

export function policy(options?: N8nOptions) {
  const data = json(options === undefined ? {} : options);
  check(Object.keys(data).every(key => key === "partial") &&
    (data.partial === undefined || typeof data.partial === "boolean"));
  const losses: N8nLoss[] = [];
  function convert<T>(location: string, read: () => T, fallback: () => T): T {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof N8nError)) throw error;
      const { code, detail } = error;
      if (code !== "Unsupported" || data.partial !== true) throw new N8nError(code, location, detail);
      const change = location === "/" ? "Omitted workflow metadata" : "Replaced node with an opaque action";
      losses.push({ code, location, detail: `${change}: ${detail}` });
      return fallback();
    }
  }
  return { convert, losses, partial: data.partial === true };
}
