import type { Scalar } from "@mayotray/link";
import type { Value } from "@mayotray/sheet";
import { TrayError } from "./error.js";

const errors = new Set([
  "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A", "#NUM!", "#ERROR!", "#N/IMPL!", "#SPILL!", "#CALC!", "#CIRC!", "#NULL!",
]);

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

export function formatNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "";
  if (Object.is(value, -0)) return digits > 0 ? `0.${"0".repeat(digits)}` : "0";
  return value.toFixed(digits);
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
