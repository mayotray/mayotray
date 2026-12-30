import { HostError } from "@mayotray/host";
import type { Account, Edit, Entry, Line, Rate, Snapshot } from "./types.js";

type Code = "Syntax" | "Unsupported" | "LimitExceeded" | "InvalidDate" | "InvalidAccount" |
  "InvalidAmount" | "InvalidEntry" | "InvalidRate" | "UnbalancedEntry";

export class LedgerInterchangeError extends HostError {
  declare readonly code: Code;
  override name = "LedgerInterchangeError";

  constructor(code: Code, reason: string) {
    super(code, { reason });
    this.message = `${code}: ${reason}`;
  }
}

export function check(value: unknown, code: Code, reason: string): asserts value {
  if (!value) throw new LedgerInterchangeError(code, reason);
}

export const limits = { bytes: 4 * 1024 * 1024, rows: 65536, field: 4096, accounts: 1024, entries: 4096, lines: 64 };
const max = 9223372036854775807n;
const encoder = new TextEncoder();

export function bounded(text: string): string {
  check(typeof text === "string" && text.length <= limits.bytes, "LimitExceeded", "expected up to 4 MiB");
  check(text.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text), "Syntax", "invalid text");
  check(encoder.encode(text).length <= limits.bytes, "LimitExceeded", "expected up to 4 MiB UTF-8");
  return text;
}

export function field(value: string): string {
  check(typeof value === "string" && value.length <= limits.field, "LimitExceeded", "field length");
  return bounded(value);
}

export function date(value: string): string {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value), "InvalidDate", "expected YYYY-MM-DD");
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  check(year && day && day <= days[month]!, "InvalidDate", "invalid calendar day");
  return value;
}

export type CurrencyOptions = { scales?: Readonly<Record<string, number>> };

const exponents = new Map<string, number>();
for (const [scale, codes] of [
  [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
  [3, "BHD IQD JOD KWD LYD OMR TND"],
  [4, "CLF UYW"],
] as const) {
  for (const code of codes.split(" ")) exponents.set(code, scale);
}

export function scale(currency: string, options: CurrencyOptions, declared?: string): number {
  check(typeof currency === "string" && /^[A-Z]{3}$/.test(currency), "InvalidAccount", "currency code");
  const digits = options?.scales && Object.hasOwn(options.scales, currency) ? options.scales[currency]! :
    exponents.get(currency) ?? 2;
  check(Number.isInteger(digits) && digits >= 0 && digits <= 18, "InvalidAmount", "currency scale must be 0–18");
  check(declared === undefined || declared === String(digits), "InvalidAmount", "currency scale mismatch");
  return digits;
}

export function amount(text: string, digits: number): bigint {
  check(text.length <= 64 && /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?$/.test(text),
    "InvalidAmount", "expected a decimal");
  const [whole, fraction = ""] = text.replaceAll(",", "").split(".");
  check(!/[1-9]/.test(fraction.slice(digits)), "InvalidAmount", "fractional minor unit");
  const value = BigInt(whole + fraction.slice(0, digits).padEnd(digits, "0"));
  check(value !== 0n && value >= -max && value <= max, "InvalidAmount", "expected nonzero i64 magnitude");
  return value;
}

export function decimal(line: Line, options: CurrencyOptions): string {
  return formatMinor(BigInt(line.amount) * (line.side === "credit" ? -1n : 1n), scale(line.currency, options));
}

export function formatMinor(value: bigint, digits: number): string {
  const n = String(value < 0n ? -value : value).padStart(digits + 1, "0");
  return (value < 0n ? "-" : "") + (digits ? `${n.slice(0, -digits)}.${n.slice(-digits)}` : n);
}

export function posting(account: Account, value: bigint): Line {
  return { accountId: account.id, currency: account.currency, side: value < 0n ? "credit" : "debit",
    amount: String(value < 0n ? -value : value) };
}

export function validId(id: string): boolean {
  return typeof id === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(id) &&
    !id.startsWith(".") && !id.endsWith(".") && !id.includes("..");
}

export function externalId(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 64);
}

export function rateText(rate: Rate): string {
  return `${rate.base}/${rate.quote}/${rate.numerator}/${rate.denominator}`;
}

export function importedRate(lines: readonly Line[], text?: string): { rate?: Rate } {
  if (text !== undefined) {
    const parts = text.split("/", 5);
    check(parts.length === 4, "InvalidRate", "expected base/quote/numerator/denominator");
    return { rate: { base: parts[0]!, quote: parts[1]!, numerator: parts[2]!, denominator: parts[3]! } };
  }
  const debits = new Map<string, bigint>();
  for (const line of lines) {
    if (line.side === "debit") debits.set(line.currency, (debits.get(line.currency) ?? 0n) + BigInt(line.amount));
  }
  if (debits.size !== 2) return {};
  const [base, quote] = [...debits.keys()] as [string, string];
  return { rate: { base, quote, numerator: String(debits.get(quote)), denominator: String(debits.get(base)) } };
}

function positive(value: string): boolean {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= max;
}

function inverse(original: Entry, entry: Entry): boolean {
  return entry.date >= original.date && original.lines.length === entry.lines.length &&
    (original.rate && rateText(original.rate)) === (entry.rate && rateText(entry.rate)) &&
    original.lines.every((line, i) => {
      const other = entry.lines[i]!;
      return other.accountId === line.accountId && other.amount === line.amount && other.side !== line.side;
    });
}

function journalEdits(accounts: readonly Account[], entries: readonly Entry[]): Edit[] {
  check(Array.isArray(accounts) && accounts.length <= limits.accounts &&
    Array.isArray(entries) && entries.length <= limits.entries, "LimitExceeded", "chart or journal size");
  const edits: Edit[] = [];
  const chart = new Map<string, Account>();
  const archives = new Map<number, string[]>();
  for (const account of accounts) {
    check(account && validId(account.id) && !chart.has(account.id) &&
      ["asset", "liability", "equity", "income", "expense"].includes(account.kind), "InvalidAccount", "account id or kind");
    const { id, currency, archivedAt } = account;
    scale(currency, {});
    chart.set(id, account);
    if (archivedAt !== undefined) {
      check(Number.isInteger(archivedAt) && archivedAt >= 0 && archivedAt <= entries.length,
        "InvalidAccount", "archive position");
      const at = archives.get(archivedAt) ?? [];
      at.push(id);
      archives.set(archivedAt, at);
    }
  }
  for (const id of [...chart.keys()].sort()) {
    const { kind, currency } = chart.get(id)!;
    if (id.includes(".")) {
      const parent = chart.get(id.slice(0, id.lastIndexOf(".")));
      check(parent?.kind === kind && parent.currency === currency, "InvalidAccount", "missing or incompatible parent");
    }
    edits.push({ op: "createAccount", id, kind, currency });
  }

  const journal = new Map<string, Entry>();
  const reversed = new Set<string>();
  const turnover = new Map<string, bigint>();
  let count = 0;
  for (let i = 0; i <= entries.length; i++) {
    for (const accountId of archives.get(i) ?? []) edits.push({ op: "archiveAccount", accountId });
    if (i === entries.length) break;
    const entry = entries[i]!;
    check(entry && validId(entry.id) && !journal.has(entry.id), "InvalidEntry", "invalid or duplicate entry id");
    const { id, lines, rate, reverses } = entry;
    date(entry.date);
    check(Array.isArray(lines) && lines.length <= limits.lines, "LimitExceeded", "posting count");
    count += lines.length;
    check(count <= 32768, "LimitExceeded", "journal posting count");
    check(lines.length >= 2, "UnbalancedEntry", "need at least two postings");
    const totals = new Map<string, { debit: bigint; credit: bigint }>();
    for (const line of lines as readonly Line[]) {
      const account = line && chart.get(line.accountId);
      check(account && account.currency === line.currency &&
        (reverses !== undefined || account.archivedAt === undefined || i < account.archivedAt),
        "InvalidAccount", "unknown, archived or wrong currency");
      check(positive(line.amount) && (line.side === "debit" || line.side === "credit"),
        "InvalidAmount", "expected a side and positive i64 minor units");
      const sides = totals.get(line.currency) ?? { debit: 0n, credit: 0n };
      sides[line.side] += BigInt(line.amount);
      totals.set(line.currency, sides);
    }
    for (const [currency, { debit, credit }] of totals) {
      check(debit === credit, "UnbalancedEntry", `entry ${id} does not balance in ${currency}`);
      const sum = (turnover.get(currency) ?? 0n) + debit;
      check(sum <= max, "LimitExceeded", "currency turnover exceeds i64");
      turnover.set(currency, sum);
    }
    if (rate !== undefined) {
      check(rate && totals.size === 2 && rate.base !== rate.quote && totals.has(rate.base) && totals.has(rate.quote) &&
        positive(rate.numerator) && positive(rate.denominator) &&
        totals.get(rate.base)!.debit * BigInt(rate.numerator) === totals.get(rate.quote)!.debit * BigInt(rate.denominator),
        "InvalidRate", "inconsistent two-currency rate");
    } else check(totals.size === 1, "InvalidRate", "expected a single currency or explicit rate");
    if (reverses !== undefined) {
      const original = journal.get(reverses);
      check(original && !reversed.has(reverses) && inverse(original, entry), "InvalidEntry", "invalid reversal");
      reversed.add(reverses);
      edits.push({ op: "reverse", id, date: entry.date, entryId: reverses });
    } else {
      edits.push({ op: "post", id, date: entry.date, lines, ...(rate && { rate }) });
    }
    journal.set(id, entry);
  }
  return edits;
}

export function editsFor(accounts: Account[], entries: Entry[]): Edit[] {
  const edits = journalEdits(accounts, entries);
  const snapshot: Snapshot = { engine: "mayotray.ledger/1", schema: 1, tx: String(edits.length), accounts, entries, closes: [] };
  check(JSON.stringify(snapshot).length <= 2 * 1024 * 1024, "LimitExceeded", "native snapshot exceeds 2 MiB");
  return edits;
}

export function prepare(state: Snapshot): void {
  check(state?.engine === "mayotray.ledger/1" && state.schema === 1, "Syntax", "expected a ledger snapshot");
  check(Array.isArray(state.closes) && !state.closes.length, "Unsupported", "period locks require native history");
  journalEdits(state.accounts, state.entries);
}
