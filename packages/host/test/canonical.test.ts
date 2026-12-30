import { deepStrictEqual } from "node:assert/strict";
import { expect, it } from "vitest";
import { canonical, parseCanonical } from "../src/canonical.js";

function invalid(): never {
  throw new TypeError("Expected canonical JSON");
}

function reference(value: unknown, depth = 0): string {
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
  const field = (key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
    return reference(descriptor.value, depth + 1);
  };
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1) invalid();
    const items = [];
    for (let i = 0; i < value.length; i++) items.push(field(String(i)));
    return `[${items.join(",")}]`;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  const names = keys.map(key => {
    if (typeof key !== "string" || /[^\x00-\x7f]/.test(key)) invalid();
    return key;
  });
  return `{${names.sort().map(key => `${JSON.stringify(key)}:${field(key)}`).join(",")}}`;
}

function referenceParse(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (reference(value) !== text) invalid();
  return value;
}

function outcome<T>(call: () => T) {
  try {
    return { value: call() };
  } catch (error) {
    return { error: (error as Error).name };
  }
}

it("bounds UTF-8 bytes before parsing and accepts an 8 MiB canonical object", () => {
  const MiB = 1024 * 1024;
  const value = "x".repeat(8 * MiB - 8);
  expect(parseCanonical(`{"v":"${value}"}`)).toEqual({ v: value });
  expect(() => parseCanonical("!".repeat(32 * MiB + 1))).toThrow(RangeError);
  for (const text of ['"abc"', '"é"', '"中"', '"😀"', '"é😀中"']) {
    const size = new TextEncoder().encode(text).length;
    expect(parseCanonical(text, size)).toBe(JSON.parse(text));
    expect(() => parseCanonical(text, size - 1)).toThrow(RangeError);
  }
  for (const limit of [NaN, Infinity, -1, 0.5, 2 ** 53]) {
    expect(() => parseCanonical("0", limit)).toThrow(RangeError);
  }
});

it("matches reference bytes and refusals for 1,000 seeded trees and mutated wires", () => {
  let seed = 127;
  const random = (limit: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor(seed * limit / 2 ** 32);
  };
  const pick = <T>(values: T[]) => values[random(values.length)]!;
  const keys = ["", "__proto__", "constructor", "toString", "2", "10", "\x00", "\t", "\\", "\"", "a", "z", "\x7f"];
  const strings = [...keys, "é", "e\u0301", "🌍", "\u2028", "\ufeff", "中", "\b\f\n\r\t", "\x1f", "[]{}"];
  const invalidValues = [undefined, Symbol(), () => "", 1n, NaN, Infinity, -Infinity, -0, 0.1, 2 ** 53,
    "\ud800", "\udfff", { é: 1 }, { [Symbol()]: true }, new Date(0), new Array(1)];
  function tree(depth: number): unknown {
    switch (random(depth ? 6 : 3)) {
      case 0: return pick([null, false, true, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0]);
      case 1: return random(2 ** 32) - 2 ** 31;
      case 2: return Array.from({ length: random(8) }, () => pick(strings)).join("");
      case 3: return Array.from({ length: random(5) }, () => tree(depth - 1));
      default: return Object.fromEntries(Array.from({ length: random(5) }, () => [pick(keys), tree(depth - 1)]));
    }
  }
  for (let i = 0; i < 1000; i++) {
    const value = tree(6);
    const text = reference(value);
    expect(canonical(value)).toBe(text);
    deepStrictEqual(parseCanonical(text), referenceParse(text));
    const bad = [value, { a: pick(invalidValues) }];
    expect(outcome(() => canonical(bad))).toStrictEqual(outcome(() => reference(bad)));
    const at = random(text.length + 1);
    const changed = text.slice(0, at) + pick([" ", "0", ",", "1e0", "]", "\\u0061", "\n", ":", '"', "😀"]) +
      text.slice(at + random(2));
    deepStrictEqual(outcome(() => parseCanonical(changed)), outcome(() => referenceParse(changed)));
  }
});

it("preserves escapes, non-ASCII values and separators across output chunks", () => {
  for (const size of [256, 32768, 65536]) {
    for (let i = -8; i <= 8; i++) {
      const text = "x".repeat(size + i);
      const values = [text, [text, 0, true, null], { [text]: "🙃", a: "\t", b: text + "\n" }, Object.create(null)];
      expect(canonical(values)).toBe(reference(values));
      expect(canonical(parseCanonical(reference(values)))).toBe(reference(values));
    }
  }
});

it("never calls accessors or accepts hidden array/object properties", () => {
  let calls = 0;
  const getter = { enumerable: true, get: () => ++calls };
  for (const value of [
    Object.defineProperty({}, "field", getter), Object.defineProperty([], 0, getter),
    Object.defineProperty([1], "extra", { value: 0 }), Object.defineProperty({}, "a", { value: 1 }),
    Object.assign([], { [Symbol()]: 1 }), { toJSON: () => ++calls },
  ]) expect(() => canonical(value)).toThrow(TypeError);
  expect(calls).toBe(0);
  const text = '{"__proto__":{"injected":true},"constructor":0,"prototype":1}';
  const parsed = parseCanonical(text) as object;
  expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
  expect("injected" in parsed).toBe(false);
  expect(canonical(parsed)).toBe(text);
});

it("rejects alternative spellings, duplicates and unsorted decoded keys", () => {
  for (const text of [
    '{"":0,"":1}', '{"\\t":0,"\\t":1}', '{"a":0,"\\u0061":1}', '{"a":1,"\\n":2}', '{"\\u0000":1,"":2}',
    '{"2":1,"10":2}', '{"__proto__":1,"__proto__":2}', '{"é":0}', '"\\/"', '"\\u001F"', '"\\ud83d\\ude00"',
    "1.00000000000000001", "9e999", "[-0]", "[-9007199254740992]", "[9007199254740993]", "true ", " null",
    "[[] ,[]]", '{"a" :0}', '{"a": 0}', "[".repeat(33) + "]".repeat(33),
  ]) expect(() => parseCanonical(text)).toThrow();
});
