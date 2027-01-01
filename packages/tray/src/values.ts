import type { Doc, Revision } from "@mayotray/host";
import type { Scalar } from "@mayotray/link";
import type { Value } from "@mayotray/sheet";
import { TrayError } from "./error.js";

const errors = new Set([
  "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A", "#NUM!", "#ERROR!", "#N/IMPL!", "#SPILL!", "#CALC!", "#CIRC!", "#NULL!",
]);

export const i64Min = -9223372036854775808n;
export const i64Max = 9223372036854775807n;

export type SlotExpectation = "text" | "date" | "asset_uri" | "i64" | "percent_bps" | "currency_minor";
export type TargetHints = { expected?: SlotExpectation; format?: string; sourceDoc?: Doc; sourceRev?: Revision };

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

export function i64Range(value: bigint) {
  return value >= i64Min && value <= i64Max;
}

function parseI64(text: string): bigint | undefined {
  if (!/^(?:0|-?[1-9]\d{0,18})$/.test(text)) return;
  const value = BigInt(text);
  return i64Range(value) ? value : undefined;
}

type Decimal = { units: bigint; scale: number };

function decimalOf(scalar: Scalar): Decimal | undefined {
  if (scalar.kind === "i64Decimal") {
    const units = parseI64(scalar.value);
    return units === undefined ? undefined : { units, scale: 0 };
  }
  if (scalar.kind === "bool") return { units: scalar.value ? 1n : 0n, scale: 0 };
  let text: string;
  if (scalar.kind === "floatBits") {
    const value = floatFromBits(scalar.value);
    if (!Number.isFinite(value)) return;
    if (Number.isInteger(value)) return { units: BigInt(value), scale: 0 };
    text = String(value);
  } else if (scalar.kind === "text") {
    text = scalar.value;
    if (!/^-?(?:0|[1-9]\d{0,18})(?:\.\d{1,19})?$/.test(text)) return;
  } else {
    return;
  }
  const [mantissa, exponent = "0"] = text.split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const units = BigInt(whole! + fraction);
  if (units === 0n && text.startsWith("-")) return;
  return { units, scale: fraction.length - Number(exponent) };
}

function rescale({ units, scale }: Decimal, digits: number, rounding: "exact" | "halfAway"): bigint | undefined {
  if (scale <= digits) return units * 10n ** BigInt(digits - scale);
  const divisor = 10n ** BigInt(scale - digits);
  const remainder = units % divisor;
  if (remainder !== 0n && rounding === "exact") return;
  const adjustment = 2n * remainder >= divisor ? 1n : 2n * remainder <= -divisor ? -1n : 0n;
  return units / divisor + adjustment;
}

export function formatNumber(scalar: Scalar, digits?: number, sourceScale = 0): string | undefined {
  const decimal = decimalOf(scalar);
  if (!decimal) return;
  decimal.scale += sourceScale;
  const places = digits ?? decimal.scale;
  const units = rescale(decimal, places, "halfAway")!;
  if (places === 0) return String(units);
  const magnitude = (units < 0n ? -units : units).toString().padStart(places + 1, "0");
  return `${units < 0n ? "-" : ""}${magnitude.slice(0, -places)}.${magnitude.slice(-places)}`;
}

export function asI64Decimal(scalar: Scalar, scale = 0): Extract<Scalar, { kind: "i64Decimal" }> | undefined {
  if (!Number.isInteger(scale) || scale < 0 || scale > 10) return;
  if (scalar.kind === "bool" && scale !== 0) return;
  if (scalar.kind === "text" && scale === 0) {
    return parseI64(scalar.value) === undefined ? undefined : { kind: "i64Decimal", value: scalar.value };
  }
  const decimal = decimalOf(scalar);
  if (!decimal) return;
  const units = rescale(decimal, scale, "exact");
  if (units === undefined || !i64Range(units)) return;
  return { kind: "i64Decimal", value: String(units) };
}

function textOf(scalar: Scalar): Extract<Scalar, { kind: "text" }> | undefined {
  if (scalar.kind === "text") return scalar;
  if (scalar.kind === "bool") return { kind: "text", value: scalar.value ? "TRUE" : "FALSE" };
  if (scalar.kind === "i64Decimal") return { kind: "text", value: scalar.value };
  if (scalar.kind === "floatBits") {
    const value = formatNumber(scalar);
    if (value !== undefined) return { kind: "text", value };
  }
}

const date = /^\d{4}-\d{2}-\d{2}$/;
const asset = /^(?:[a-z][a-z0-9+.-]*:|@|\/)/i;

export function coerceForExpectation(scalar: Scalar, hints: TargetHints = {}, source: TargetHints = {}): Scalar {
  if (scalar.kind === "floatBits" && !Number.isFinite(floatFromBits(scalar.value))) {
    return { kind: "errorCode", value: "#NUM!" };
  }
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
  const scale = expected === "currency_minor" && source.expected !== "currency_minor" ? 2 : 0;
  const converted = asI64Decimal(scalar, scale);
  if (converted) return converted;
  throw new TrayError("TypeMismatch", { expected, scalar });
}

export function compatibleTransform(kind: "identity" | "text" | "i64Decimal", expected?: SlotExpectation) {
  if (expected === undefined || kind === "identity") return true;
  if (kind === "text") return expected === "text";
  return expected === "i64" || expected === "percent_bps" || expected === "currency_minor" || expected === "text";
}

export function quoteSheetText(text: string): string {
  return `'${text}`;
}

export function scalarToSheetInput(scalar: Scalar): string {
  switch (scalar.kind) {
    case "blank": return "";
    case "bool": return scalar.value ? "TRUE" : "FALSE";
    case "errorCode":
      if (!errors.has(scalar.value)) throw new TrayError("InvalidScalar", { scalar });
      return scalar.value;
    case "i64Decimal": {
      const integer = parseI64(scalar.value);
      if (integer === undefined) throw new TrayError("InvalidScalar", { scalar });
      if (BigInt(Number(integer)) !== integer) throw new TrayError("TypeMismatch", { expected: "floatBits" });
      return scalar.value;
    }
    case "floatBits": {
      const number = floatFromBits(scalar.value);
      if (!Number.isFinite(number)) return "#NUM!";
      return Object.is(number, -0) ? "-0" : String(number);
    }
    case "text": return quoteSheetText(scalar.value);
    default: throw new TrayError("InvalidScalar", { scalar });
  }
}
