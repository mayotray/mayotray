import { wide, zeroWidth } from "./widths.js";

const utf8 = new TextEncoder();

export function label(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    (/^[ -~]+$/.test(value) ||
      !/[\p{Cc}\p{Cs}\u2028\u2029\ufffe\uffff]/u.test(value) && utf8.encode(value).length <= 128);
}

export function labelWidth(value: string): number {
  let cells = 0;
  for (const c of value) {
    cells += c.charCodeAt(0) < 128 ? 1 : zeroWidth.test(c) ? 0 : wide.test(c) ? 2 : 1;
  }
  return cells * 8;
}
