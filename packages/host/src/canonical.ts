function invalid(): never {
  throw new TypeError("Expected canonical JSON");
}

function field(object: object, key: string, depth: number): string {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
  return encode(descriptor.value, depth + 1);
}

function encode(value: unknown, depth: number): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (!value.isWellFormed()) invalid();
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) invalid();
    return String(value);
  }
  if (typeof value !== "object" || depth >= 32) invalid();

  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1) invalid();
    const items = [];
    for (let i = 0; i < value.length; i++) items.push(field(value, String(i), depth));
    return `[${items.join(",")}]`;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  const names = keys.map(key => {
    if (typeof key !== "string" || /[^\x00-\x7f]/.test(key)) invalid();
    return key;
  });
  const fields = names.sort().map(key => `${JSON.stringify(key)}:${field(value, key, depth)}`);
  return `{${fields.join(",")}}`;
}

export function canonical(value: unknown): string {
  return encode(value, 0);
}

export function parseCanonical(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (canonical(value) !== text) invalid();
  return value;
}
