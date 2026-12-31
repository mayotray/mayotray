import type { Scalar } from "@mayotray/link";
import type { Value } from "@mayotray/sheet";
import { TrayError } from "./error.js";

const errors = new Set([
  "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A", "#NUM!", "#ERROR!", "#N/IMPL!", "#SPILL!", "#CALC!", "#CIRC!", "#NULL!",
]);

export const i64Min = -9223372036854775808n;
export const i64Max = 9223372036854775807n;

export type SlotExpectation = "text" | "date" | "asset_uri" | "i64" | "percent_bps" | "currency_minor";
export type TargetHints = { expected?: SlotExpectation; format?: string };

export function fromSheetValue(value: Value): Scalar {
  switch (value[0]) {
    case "blank": return { kind: "blank" };
    case "boolean": return { kind: "bool", value: value[1] };
    case "text": return { kind: "text", value: value[1] };
    case "error": return { kind: "errorCode", value: value[1] };
    case "number": return { kind: "floatBits", value: value[1] };
    default: throw new TrayError("InvalidScalar", { value });
  }
}

export function floatFromBits(hex: string): number {
  if (!/^[0-9a-f]{16}$/.test(hex)) throw new TrayError("InvalidScalar", { hex });
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
}

export function bitsFromFloat(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
}

export function formatNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "";
  if (Object.is(value, -0)) return digits > 0 ? `0.${"0".repeat(digits)}` : "0";
  return value.toFixed(digits);
}

export function decimalText(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Object.is(value, -0)) return "0";
  return String(value);
}

export function i64Range(value: bigint) {
  return value >= i64Min && value <= i64Max && BigInt.asIntN(64, value) === value;
}

function parseI64(text: string): bigint | undefined {
  if (!/^-?[0-9]+$/.test(text) || text === "-0") return;
  try {
    const value = BigInt(text);
    return i64Range(value) && String(value) === text ? value : undefined;
  } catch {
    return;
  }
}

function scaledInt(value: number, scale: number): bigint | undefined {
  if (!Number.isFinite(value)) return;
  if (scale === 0) {
    if (!Number.isInteger(value)) return;
    try {
      const integer = BigInt(value);
      return i64Range(integer) ? integer : undefined;
    } catch {
      return;
    }
  }
  const factor = 10 ** scale;
  const scaled = value * factor;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return;
  if (Math.abs(scaled - rounded) > Math.max(1e-6, Math.abs(scaled) * 1e-9)) return;
  const integer = BigInt(rounded);
  return i64Range(integer) ? integer : undefined;
}

export function asI64Decimal(scalar: Scalar, scale = 0): Extract<Scalar, { kind: "i64Decimal" }> | undefined {
  if (scalar.kind === "i64Decimal") {
    if (scale === 0) return parseI64(scalar.value) !== undefined ? scalar : undefined;
    const base = parseI64(scalar.value);
    if (base === undefined) return;
    const factor = 10n ** BigInt(scale);
    const scaled = base * factor;
    return i64Range(scaled) ? { kind: "i64Decimal", value: String(scaled) } : undefined;
  }
  if (scalar.kind === "floatBits") {
    const integer = scaledInt(floatFromBits(scalar.value), scale);
    return integer === undefined ? undefined : { kind: "i64Decimal", value: String(integer) };
  }
  if (scalar.kind === "bool" && scale === 0) return { kind: "i64Decimal", value: scalar.value ? "1" : "0" };
  if (scalar.kind === "text") {
    const integer = parseI64(scalar.value);
    if (integer === undefined) return;
    if (scale === 0) return { kind: "i64Decimal", value: scalar.value };
    const scaled = integer * (10n ** BigInt(scale));
    return i64Range(scaled) ? { kind: "i64Decimal", value: String(scaled) } : undefined;
  }
}

function textOf(scalar: Scalar): Extract<Scalar, { kind: "text" }> | undefined {
  if (scalar.kind === "text") return scalar;
  if (scalar.kind === "bool") return { kind: "text", value: scalar.value ? "TRUE" : "FALSE" };
  if (scalar.kind === "i64Decimal") return { kind: "text", value: scalar.value };
  if (scalar.kind === "floatBits") {
    const number = floatFromBits(scalar.value);
    if (!Number.isFinite(number)) return;
    return { kind: "text", value: decimalText(number) };
  }
}

const date = /^\d{4}-\d{2}-\d{2}$/;
const asset = /^(?:[a-z][a-z0-9+.-]*:|@|\/)/i;

export function coerceForExpectation(scalar: Scalar, hints: TargetHints = {}): Scalar {
  if (scalar.kind === "errorCode" || hints.expected === undefined) return scalar;
  const expected = hints.expected;
  if (expected === "text") {
    if (scalar.kind === "blank") return scalar;
    return textOf(scalar) ?? scalar;
  }
  if (expected === "date") {
    if (scalar.kind === "text" && date.test(scalar.value)) return scalar;
    throw new TrayError("TypeMismatch", { expected, scalar });
  }
  if (expected === "asset_uri") {
    if (scalar.kind === "text" && asset.test(scalar.value)) return scalar;
    throw new TrayError("TypeMismatch", { expected, scalar });
  }
  // Explicit integer transforms already express the target's units.
  const scale = expected === "currency_minor" && scalar.kind !== "i64Decimal" ? 2 : 0;
  const converted = asI64Decimal(scalar, scale);
  if (converted) return converted;
  throw new TrayError("TypeMismatch", { expected, scalar });
}

export function compatibleTransform(kind: "identity" | "text" | "i64Decimal", expected?: SlotExpectation) {
  if (expected === undefined || kind === "identity") return true;
  if (kind === "text") return expected === "text" || expected === "date" || expected === "asset_uri";
  return expected === "i64" || expected === "percent_bps" || expected === "currency_minor" || expected === "text";
}

export function quoteSheetText(text: string): string {
  if (text.startsWith("=") || text.startsWith("'") || text.startsWith("#") ||
      /^(TRUE|FALSE)$/i.test(text) || /^-?\d/.test(text)) {
    return `'${text}`;
  }
  return text;
}

export function scalarToSheetInput(scalar: Scalar): string {
  switch (scalar.kind) {
    case "blank": return "";
    case "bool": return scalar.value ? "TRUE" : "FALSE";
    case "errorCode":
      if (!errors.has(scalar.value)) throw new TrayError("InvalidScalar", { scalar });
      return scalar.value;
    case "i64Decimal": return scalar.value;
    case "floatBits": {
      const number = floatFromBits(scalar.value);
      if (!Number.isFinite(number)) return "#NUM!";
      return Object.is(number, -0) ? "0" : String(number);
    }
    case "text": return quoteSheetText(scalar.value);
    default: throw new TrayError("InvalidScalar", { scalar });
  }
}
