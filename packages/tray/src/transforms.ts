import type { Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { asI64Decimal, floatFromBits, formatNumber, i64Range } from "./values.js";

export type TransformKind = "identity" | "text" | "i64Decimal";

export type ParsedTransform =
  | { name: "identity"; kind: "identity" }
  | { name: "number"; kind: "text"; digits: number }
  | { name: "currency"; kind: "text"; code: string }
  | { name: "i64"; kind: "i64Decimal" }
  | { name: "minor"; kind: "i64Decimal"; scale: number };

function asNumber(scalar: Scalar): number | undefined {
  if (scalar.kind === "floatBits") return floatFromBits(scalar.value);
  if (scalar.kind === "i64Decimal") return Number(scalar.value);
  if (scalar.kind === "bool") return scalar.value ? 1 : 0;
  return undefined;
}

function textOf(scalar: Scalar, digits: number, prefix = ""): Scalar {
  if (scalar.kind === "text") return prefix ? { kind: "text", value: `${prefix}${scalar.value}` } : scalar;
  if (scalar.kind === "blank") return scalar;
  const number = asNumber(scalar);
  if (number === undefined) throw new TrayError("InvalidTransform", { scalar, digits, prefix });
  if (!Number.isFinite(number)) return { kind: "errorCode", value: "#NUM!" };
  return { kind: "text", value: `${prefix}${formatNumber(number, digits)}` };
}

export function parseTransform(transform: string): ParsedTransform {
  if (transform === "" || transform === "identity") return { name: "identity", kind: "identity" };
  const [name, arg, extra] = transform.split(":");
  if (extra !== undefined) throw new TrayError("InvalidTransform", { transform });
  if (name === "number") {
    const digits = arg === undefined || arg === "" ? 2 : Number(arg);
    if (!Number.isInteger(digits) || digits < 0 || digits > 10) throw new TrayError("InvalidTransform", { transform });
    return { name: "number", kind: "text", digits };
  }
  if (name === "currency") {
    const code = arg ?? "USD";
    if (!/^[A-Z]{3}$/.test(code)) throw new TrayError("InvalidTransform", { transform });
    return { name: "currency", kind: "text", code };
  }
  if (name === "i64") {
    if (arg !== undefined && arg !== "") throw new TrayError("InvalidTransform", { transform });
    return { name: "i64", kind: "i64Decimal" };
  }
  if (name === "minor") {
    const scale = arg === undefined || arg === "" ? 2 : Number(arg);
    if (!Number.isInteger(scale) || scale < 0 || scale > 10) throw new TrayError("InvalidTransform", { transform });
    return { name: "minor", kind: "i64Decimal", scale };
  }
  throw new TrayError("InvalidTransform", { transform });
}

export function transformKind(transform: string): TransformKind {
  return parseTransform(transform).kind;
}

export function applyTransform(transform: string, scalar: Scalar): Scalar {
  if (scalar.kind === "errorCode") return scalar;
  const parsed = parseTransform(transform);
  if (parsed.name === "identity") return scalar;
  if (parsed.name === "number") return textOf(scalar, parsed.digits);
  if (parsed.name === "currency") return textOf(scalar, 2, `${parsed.code} `);
  if (parsed.name === "i64") {
    const converted = asI64Decimal(scalar, 0);
    if (!converted) throw new TrayError("InvalidTransform", { transform, scalar });
    return converted;
  }
  const converted = asI64Decimal(scalar, parsed.scale);
  if (!converted) throw new TrayError("InvalidTransform", { transform, scalar });
  return converted;
}

export { i64Range };
