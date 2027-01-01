import { HostError } from "@mayotray/host";
import type { Item, Period } from "./types.js";

export type StatementOptions = { exponent?: number };
export type StatementBalance = { amountMinor: string; dateMs: string };
export type StatementLoss = { location: string; field: string };
export type Statement = {
  currency: string;
  exponent: number;
  startMs: string;
  endMs: string;
  items: readonly Item[];
  period: Required<Period>;
  losses?: readonly StatementLoss[];
};

export type StatementErrorCode = "InvalidXml" | "InvalidStatement" | "InvalidAmount" | "InvalidDate" |
  "InvalidCurrency" | "DuplicateId" | "Unsupported" | "LimitExceeded";

export class StatementError extends HostError {
  declare readonly code: StatementErrorCode;

  constructor(code: StatementErrorCode, readonly field: string) {
    super(code, { field });
    this.name = "StatementError";
    this.message = `${code}: ${field}`;
  }
}

export function check(value: unknown, field: string, code: StatementErrorCode = "InvalidStatement"): asserts value {
  if (!value) throw new StatementError(code, field);
}

const exponents = new Map<string, number>();
for (const [scale, codes] of [
  [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
  [2, "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE " +
    "CHF CHW CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD " +
    "HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT " +
    "MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB " +
    "SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN " +
    "UYU UZS VED VES WST XAD XCD XCG YER ZAR ZMW ZWG"],
  [3, "BHD IQD JOD KWD LYD OMR TND"],
  [4, "CLF UYW"],
] as const) {
  for (const code of codes.split(" ")) exponents.set(code, scale);
}

export function scale(currency: string, options: StatementOptions): number {
  check(typeof currency === "string" && /^[A-Z]{3}$/.test(currency), "currency", "InvalidCurrency");
  check(options && typeof options === "object" && !Array.isArray(options), "options");
  const value = options.exponent === undefined ? exponents.get(currency) : options.exponent;
  check(value !== undefined && Number.isInteger(value) && value >= 0 && value <= 9, "exponent", "InvalidCurrency");
  return value;
}

export function minor(value: string): string {
  check(typeof value === "string" && /^(?:0|-?[1-9]\d{0,18})$/.test(value) &&
    BigInt.asIntN(64, BigInt(value)) === BigInt(value), "amountMinor", "InvalidAmount");
  return value;
}

export function parseAmount(value: string, exponent: number, direction?: string): string {
  check(value.length <= 64, "amount", "LimitExceeded");
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
  check(parts, "amount", "InvalidAmount");
  if (direction !== undefined) {
    check(!parts[1] && (direction === "CRDT" || direction === "DBIT"), "CdtDbtInd", "InvalidAmount");
  }
  const fraction = parts[3] ?? "";
  check(!/[1-9]/.test(fraction.slice(exponent)), "precision", "InvalidAmount");
  const digits = BigInt(parts[2] + fraction.slice(0, exponent).padEnd(exponent, "0"));
  return minor(String(direction === "DBIT" || parts[1] === "-" ? -digits : digits));
}

export function decimal(value: string, exponent: number): string {
  const negative = minor(value).startsWith("-");
  if (!exponent) return value;
  const digits = value.slice(negative ? 1 : 0).padStart(exponent + 1, "0");
  return (negative ? "-" : "") + digits.slice(0, -exponent) + "." + digits.slice(-exponent);
}

export function iso(ms: string): string {
  check(typeof ms === "string" && /^(?:0|-?[1-9]\d{0,14})$/.test(ms) &&
    Number(ms) >= -62135596800000 && Number(ms) < 253402300800000, "dateMs", "InvalidDate");
  return new Date(Number(ms)).toISOString();
}

export function epoch(date: string, time: string, milliseconds: string, offsetMinutes: number): string {
  const local = `${date}T${time}.${milliseconds.padEnd(3, "0")}Z`;
  const timestamp = Date.parse(local);
  check(Number.isSafeInteger(timestamp) && new Date(timestamp).toISOString() === local &&
    Number.isInteger(offsetMinutes) && Math.abs(offsetMinutes) <= 840, "timestamp", "InvalidDate");
  const result = String(timestamp - offsetMinutes * 60000);
  iso(result);
  return result;
}

const encoder = new TextEncoder();
export const byteLength = (value: string) => encoder.encode(value).length;
export const invalidXml = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
export const maxBytes = 8 * 1024 * 1024;

export function field(value: string, name: string, max = 512): string {
  check(typeof value === "string" && value, name);
  check(value.length <= 512 && byteLength(value) <= 512 && [...value].length <= max, name, "LimitExceeded");
  check(value === value.trim() && !invalidXml.test(value), name);
  return value;
}

export function itemId(prefix: string, ...parts: string[]): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(parts.join("\0"))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return `${prefix}.${hash.toString(16)}`;
}

export function validate(statement: Statement, metadata: string[]): void {
  check(statement && typeof statement === "object" && Array.isArray(statement.items), "statement");
  const { items, currency, exponent, startMs, endMs, period } = statement;
  check(items.length <= 16384, "items", "LimitExceeded");
  check(scale(currency, statement) === exponent, "exponent", "InvalidCurrency");
  check(iso(startMs) <= iso(endMs), "period", "InvalidDate");
  check(period && period.currency === currency && period.cutoffMs === endMs, "period");
  minor(period.statementStartMinor);
  minor(period.statementEndMinor);
  const ids = new Set<string>();
  for (const item of items) {
    check(item?.side === "left" && typeof item.id === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(item.id), "item");
    check(!ids.has(item.id), "item", "DuplicateId");
    ids.add(item.id);
    check(item.currency === currency, "item", "InvalidCurrency");
    check(minor(item.amountMinor) !== "0", "zero item", "InvalidAmount");
    iso(item.dateMs);
    check(BigInt(item.dateMs) >= BigInt(startMs) && BigInt(item.dateMs) <= BigInt(endMs), "item date", "InvalidDate");
    for (const key of ["ref", "counterparty", "memo"] as const) {
      if (item[key] !== undefined) field(item[key], key);
    }
    if (item.metadata !== undefined) {
      check(item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata), "metadata");
      for (const key in item.metadata) {
        check(metadata.includes(key), "metadata", "Unsupported");
        field(item.metadata[key]!, key);
      }
    }
  }
}
