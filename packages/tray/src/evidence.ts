import { canonical, isFinding, type Finding } from "@mayotray/host";
import { TrayError } from "./error.js";

const maxDepth = 32;
const nonAscii = /[^\x00-\x7f]/;
const encoder = new TextEncoder();
/** Canonical byte length of every value `own` has copied. Those values are deeply frozen, so a length never changes. */
const sizes = new WeakMap<object, number>();
const findings = new WeakSet<object>();

const isObject = (value: unknown): value is object => value !== null && typeof value === "object";

function invalid(): never {
  throw new TypeError("Expected canonical JSON");
}

function byteLength(value: unknown): number {
  if (isObject(value)) return sizes.get(value)!;
  const text = canonical(value);
  return nonAscii.test(text) ? encoder.encode(text).length : text.length;
}

/** Copies a canonical value into frozen storage. Parts that are already owned are shared, not copied again. */
export function own<T>(value: T): T {
  const copies = new Map<object, object>();
  function copy(item: unknown, depth: number): unknown {
    if (!isObject(item) || sizes.has(item)) return item;
    const prior = copies.get(item);
    if (prior) return prior;
    if (depth >= maxDepth) invalid();
    let result: object;
    let bytes = 2;
    if (Array.isArray(item)) {
      const list = Array.from(item, entry => copy(entry, depth + 1));
      for (const entry of list) bytes += byteLength(entry);
      bytes += Math.max(list.length - 1, 0);
      result = list;
    } else {
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== null && prototype !== Object.prototype) invalid();
      const entries = Object.entries(item).map(([key, entry]) => [key, copy(entry, depth + 1)] as const);
      for (const [key, entry] of entries) {
        if (nonAscii.test(key)) invalid();
        bytes += byteLength(key) + 1 + byteLength(entry);
      }
      bytes += Math.max(entries.length - 1, 0);
      result = Object.fromEntries(entries);
    }
    Object.freeze(result);
    sizes.set(result, bytes);
    copies.set(item, result);
    return result;
  }
  return copy(value, 0) as T;
}

/** The UTF-8 length of `canonical(value)`. Owned parts are counted without encoding them again. */
export function wireBytes(value: unknown): number {
  return byteLength(own(value));
}

/** Structural equality of JSON values. Shared parts compare by identity. */
export function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isObject(left) || !isObject(right) || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}

/** `isFinding`, checked once for each owned finding. */
export function validFinding(value: unknown): value is Finding {
  if (isObject(value) && findings.has(value)) return true;
  if (!isFinding(value)) return false;
  if (sizes.has(value)) findings.add(value);
  return true;
}

function pool(encode: (row: unknown) => unknown = row => row) {
  const rows: unknown[] = [];
  const positions = new Map<unknown, number>();
  function add(row: unknown): number {
    let position = positions.get(row);
    if (position === undefined) {
      position = rows.push(encode(row)) - 1;
      positions.set(row, position);
    }
    return position;
  }
  return { rows, add };
}

function mapFindings(value: unknown, list: (items: unknown[]) => unknown[]): unknown {
  if (!isObject(value) || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, key === "findings" && Array.isArray(item) ? list(item) : mapFindings(item, list)]));
}

function mapVia(finding: unknown, hop: (item: unknown) => unknown): unknown {
  return isObject(finding) && "via" in finding && Array.isArray(finding.via) ? { ...finding, via: finding.via.map(hop) } : finding;
}

/** Stores each finding and provenance hop of a row once. Lists of them become positions. */
export function pack(value: unknown) {
  const hops = pool();
  const items = pool(finding => mapVia(finding, hops.add));
  const body = mapFindings(value, list => list.map(items.add));
  return { findings: items.rows, hops: hops.rows, value: body };
}

/** Restores the value given to `pack`, sharing its findings and hops. Other values are returned as they are. */
export function unpack(row: unknown): unknown {
  if (!isObject(row) || Object.keys(row).length !== 3 || !("findings" in row) || !("hops" in row) || !("value" in row)) {
    return own(row);
  }
  function lookup(rows: unknown) {
    return (position: unknown): unknown => {
      if (!Array.isArray(rows) || typeof position !== "number" || !Object.hasOwn(rows, position)) {
        throw new TrayError("CorruptCoordinator");
      }
      return rows[position];
    };
  }
  if (!Array.isArray(row.findings)) throw new TrayError("CorruptCoordinator");
  const hop = lookup(own(row.hops));
  const finding = lookup(own(row.findings.map(item => mapVia(item, hop))));
  return own(mapFindings(row.value, list => list.map(finding)));
}
