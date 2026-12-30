import type { Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { floatFromBits, formatNumber } from "./values.js";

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

export function applyTransform(transform: string, scalar: Scalar): Scalar {
  if (scalar.kind === "errorCode" || transform === "" || transform === "identity") return scalar;
  const [name, arg, extra] = transform.split(":");
  if (extra !== undefined) throw new TrayError("InvalidTransform", { transform });
  if (name === "number") {
    const digits = arg === undefined || arg === "" ? 2 : Number(arg);
    if (!Number.isInteger(digits) || digits < 0 || digits > 10) throw new TrayError("InvalidTransform", { transform });
    return textOf(scalar, digits);
  }
  if (name === "currency") {
    const code = arg ?? "USD";
    if (!/^[A-Z]{3}$/.test(code)) throw new TrayError("InvalidTransform", { transform });
    return textOf(scalar, 2, `${code} `);
  }
  throw new TrayError("InvalidTransform", { transform });
}
