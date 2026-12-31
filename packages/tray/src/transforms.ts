import type { Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { asI64Decimal, coerceForExpectation, compatibleTransform, floatFromBits, formatNumber, type TargetHints } from "./values.js";

export type TransformKind = "identity" | "text" | "i64Decimal";

export type ParsedTransform =
  | { name: "identity"; kind: "identity" }
  | { name: "number"; kind: "text"; digits: number }
  | { name: "currency"; kind: "text"; code: string }
  | { name: "i64"; kind: "i64Decimal" }
  | { name: "minor"; kind: "i64Decimal"; scale: number };

export function parseTransform(transform: string): ParsedTransform {
  if (transform === "" || transform === "identity") return { name: "identity", kind: "identity" };
  if (transform === "i64") return { name: "i64", kind: "i64Decimal" };
  const [name, arg, extra] = transform.split(":");
  if (extra !== undefined) throw new TrayError("InvalidTransform", { transform });
  if (name === "number" || name === "minor") {
    if (arg !== undefined && !/^(?:\d|10)$/.test(arg)) throw new TrayError("InvalidTransform", { transform });
    const digits = arg === undefined ? 2 : Number(arg);
    return name === "number" ? { name, kind: "text", digits } : { name, kind: "i64Decimal", scale: digits };
  }
  if (name === "currency") {
    const code = arg ?? "USD";
    if (!/^[A-Z]{3}$/.test(code)) throw new TrayError("InvalidTransform", { transform });
    return { name: "currency", kind: "text", code };
  }
  throw new TrayError("InvalidTransform", { transform });
}

export function transformKind(transform: string): TransformKind {
  return parseTransform(transform).kind;
}

export function assertMapping(transform: string | undefined, source: TargetHints, target: TargetHints): ParsedTransform {
  const parsed = parseTransform(transform ?? "");
  const fromMinor = source.expected === "currency_minor";
  const toMinor = target.expected === "currency_minor";
  if (!compatibleTransform(parsed.kind, target.expected) ||
      (parsed.name === "minor" && (fromMinor || toMinor) && parsed.scale !== 2) ||
      (fromMinor && target.expected === "percent_bps") || (toMinor && source.expected === "percent_bps")) {
    throw new TrayError("IncompatibleLink", { transform, source: source.expected, expected: target.expected });
  }
  return parsed;
}

export function mapScalar(scalar: Scalar, transform: string | undefined, source: TargetHints, target: TargetHints): Scalar {
  const parsed = assertMapping(transform, source, target);
  if (parsed.name === "identity") return coerceForExpectation(scalar, target, source);
  if (scalar.kind === "errorCode") return scalar;
  if (scalar.kind === "floatBits" && !Number.isFinite(floatFromBits(scalar.value))) {
    return { kind: "errorCode", value: "#NUM!" };
  }
  const fromMinor = source.expected === "currency_minor";
  if (parsed.kind === "text") {
    if (scalar.kind === "blank") return scalar;
    const digits = parsed.name === "number" ? parsed.digits : 2;
    const text = formatNumber(scalar, digits, fromMinor ? 2 : 0);
    if (text === undefined) throw new TrayError("InvalidTransform", { transform });
    return { kind: "text", value: parsed.name === "currency" ? `${parsed.code} ${text}` : text };
  }
  const converted = asI64Decimal(scalar, parsed.name === "minor" && !fromMinor ? parsed.scale : 0);
  if (!converted) throw new TrayError("InvalidTransform", { transform });
  if (parsed.name === "minor" && target.expected === "currency_minor") return converted;
  return coerceForExpectation(converted, target, source);
}

export function applyTransform(transform: string, scalar: Scalar): Scalar {
  return mapScalar(scalar, transform, {}, {});
}

export { i64Range } from "./values.js";
