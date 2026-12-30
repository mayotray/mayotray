import {
  amount, bounded, check, date, decimal, editsFor, externalId, field, importedRate, limits, posting, prepare,
  rateText, scale, validId,
} from "./interchange.js";
import type { CurrencyOptions } from "./interchange.js";
import type { Account, AccountKind, Edit, Entry, Line, Snapshot } from "./types.js";

export { LedgerInterchangeError } from "./interchange.js";

export type IifOptions = CurrencyOptions & { defaultCurrency?: string };
export type IifExportOptions = CurrencyOptions & { memos?: Readonly<Record<string, string>> };

const types = { asset: "OCASSET", liability: "OCLIAB", equity: "EQUITY", income: "INC", expense: "EXP" };
const kinds: Record<string, AccountKind> = {
  BANK: "asset", AR: "asset", OCASSET: "asset", FIXASSET: "asset", OASSET: "asset",
  AP: "liability", CCARD: "liability", OCLIAB: "liability", LTLIAB: "liability",
  EQUITY: "equity", INC: "income", EXINC: "income", COGS: "expense", EXP: "expense", EXEXP: "expense",
};

function quote(value: string): string {
  return /[\t"\r\n]/.test(field(value)) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function exportIif(state: Snapshot, options: IifExportOptions = {}): string {
  prepare(state);
  const rows: string[] = [];
  let length = 0;
  function write(...cells: string[]) {
    const row = cells.map(quote).join("\t");
    length += row.length + 2;
    check(length <= limits.bytes, "LimitExceeded", "IIF output");
    rows.push(row);
  }
  write("!ACCNT", "NAME", "ACCNTTYPE", "DESC");
  const names = new Set<string>();
  for (const { id, currency, kind, archivedAt } of state.accounts) {
    const name = id.replaceAll(".", ":");
    check(!names.has(name.toUpperCase()), "InvalidAccount", "case-insensitive IIF name collision");
    names.add(name.toUpperCase());
    write("ACCNT", name, types[kind], `mayotray:${currency}:${scale(currency, options)}:${archivedAt ?? ""}`);
  }
  const columns = ["TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO"];
  write("!TRNS", ...columns);
  write("!SPL", ...columns);
  write("!ENDTRNS");
  for (const { id, date, lines, rate, reverses } of state.entries) {
    const day = `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`;
    const memo = options.memos && Object.hasOwn(options.memos, id) ? options.memos[id]! : "";
    const details = rate || reverses ? `mayotray:${rate ? rateText(rate) : ""}:${reverses ?? ""}` : "";
    lines.forEach((line, i) => write(i ? "SPL" : "TRNS", "GENERAL JOURNAL", day, line.accountId.replaceAll(".", ":"),
      decimal(line, options), id, i === 0 ? memo : i === 1 ? details : ""));
    write("ENDTRNS");
  }
  return bounded(rows.join("\r\n") + "\r\n");
}

function* records(input: string) {
  const text = bounded(input);
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  let count = 0;
  while (i < text.length) {
    check(++count <= limits.rows, "LimitExceeded", "IIF rows");
    const cells: string[] = [];
    while (true) {
      check(cells.length < 64, "LimitExceeded", "IIF columns");
      if (text[i] === '"') {
        const start = ++i;
        while (i < text.length) {
          if (text[i] !== '"') i++;
          else if (text[i + 1] === '"') i += 2;
          else break;
        }
        check(i < text.length, "Syntax", "unterminated quoted IIF field");
        cells.push(field(text.slice(start, i++).replaceAll('""', '"')));
      } else {
        const start = i;
        while (i < text.length && !/[\t\r\n"]/.test(text[i]!)) i++;
        cells.push(field(text.slice(start, i)));
      }
      if (text[i] !== "\t") break;
      i++;
    }
    if (i < text.length) {
      if (text[i] === "\r") i++;
      check(text[i++] === "\n", "Syntax", "unexpected quote, carriage return or trailing text");
    }
    while (cells.at(-1) === "") cells.pop();
    if (cells.length) yield cells;
  }
}

function iifDate(value: string): string {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  return date(match ? `${match[3]}-${match[1]!.padStart(2, "0")}-${match[2]!.padStart(2, "0")}` : value);
}

type Fields = Record<string, string>;
type Journal = { transaction: Fields; splits: Fields[] };

function readAccount(row: Fields, options: IifOptions): Account {
  const name = row.NAME!, type = row.ACCNTTYPE!;
  check(name.trim() && Object.hasOwn(kinds, type), "InvalidAccount", "unknown IIF account or type");
  check(!row.OBAMOUNT || /^[+-]?0+(?:\.0+)?$/.test(row.OBAMOUNT), "Unsupported", "nonzero opening balance");
  const desc = row.DESC ?? "";
  if (desc.startsWith("mayotray:")) {
    const parts = /^mayotray:([A-Z]{3}):(\d{1,2}):(|0|[1-9]\d{0,3})$/.exec(desc);
    check(parts && (!row.CURRENCY || row.CURRENCY === parts[1]), "InvalidAccount", "IIF account metadata");
    scale(parts[1]!, options, parts[2]);
    return { id: name.replaceAll(":", "."), kind: kinds[type]!, currency: parts[1]!,
      ...(parts[3] && { archivedAt: Number(parts[3]) }) };
  }
  const currency = row.CURRENCY || (options.defaultCurrency ?? "USD");
  scale(currency, options);
  return { id: externalId(name), kind: kinds[type]!, currency };
}

function readEntry({ transaction, splits }: Journal, chart: Map<string, Account>, index: number, options: IifOptions): Entry {
  const day = iifDate(transaction.DATE!);
  const doc = transaction.DOCNUM ?? "";
  const lines: Line[] = [];
  for (const row of [transaction, ...splits]) {
    check(row.TRNSTYPE === "GENERAL JOURNAL", "Unsupported", "only GENERAL JOURNAL transactions");
    check(iifDate(row.DATE!) === day && (!row.DOCNUM || row.DOCNUM === doc), "InvalidEntry", "split date or document");
    const account = chart.get(row.ACCNT!);
    check(account && (!row.CURRENCY || row.CURRENCY === account.currency), "InvalidAccount", "unknown or mismatched IIF account");
    lines.push(posting(account, amount(row.AMOUNT!, scale(account.currency, options))));
  }
  let rate: string | undefined, reverses: string | undefined;
  const details = splits[0]?.MEMO;
  if (details?.startsWith("mayotray:")) {
    const parts = details.split(":", 4);
    check(parts.length === 3 && (parts[1] || parts[2]), "Syntax", "invalid IIF split metadata");
    rate = parts[1] || undefined;
    reverses = parts[2] || undefined;
  }
  return { id: validId(doc) ? doc : `iif-${index + 1}`, date: day, lines, ...importedRate(lines, rate),
    ...(reverses && { reverses }) };
}

const common = ["TRNSTYPE", "DATE", "ACCNT", "AMOUNT"];
const columns = [...common, "DOCNUM", "MEMO", "NAME", "CLASS", "CLEAR", "CURRENCY"];
const permitted = new Map([
  ["ACCNT", ["NAME", "ACCNTTYPE", "DESC", "ACCNUM", "REFNUM", "TIMESTAMP", "CURRENCY", "OBAMOUNT", "EXTRA", "SCD"]],
  ["TRNS", [...columns, "TRNSID"]],
  ["SPL", [...columns, "SPLID"]],
  ["ENDTRNS", []],
]);

export function importIif(text: string, options: IifOptions = {}): {
  edits: Edit[]; accounts: Fields[]; journals: Journal[];
} {
  const headers = new Map<string, string[]>();
  const chart = new Map<string, Account>();
  const names = new Set<string>();
  const accounts: Fields[] = [], journals: Journal[] = [];
  let current: Journal | undefined;
  for (const [label, ...values] of records(text)) {
    if (label!.startsWith("!")) {
      const type = label!.slice(1);
      check(!current && permitted.has(type) && !headers.has(type), "Syntax", "unexpected IIF header");
      const required = type === "ACCNT" ? ["NAME", "ACCNTTYPE"] : type === "ENDTRNS" ? [] : common;
      check(values.length === new Set(values).size && required.every(name => values.includes(name)),
        "Syntax", "duplicate or missing IIF column");
      check(values.every(name => permitted.get(type)!.includes(name)), "Unsupported", "unsupported IIF column");
      headers.set(type, values);
      continue;
    }
    const namesForRow = headers.get(label!);
    check(namesForRow && values.length <= namesForRow.length, "Syntax", "missing header or excess columns");
    const row: Fields = Object.fromEntries(namesForRow.map((name, i) => [name, values[i] ?? ""]));
    switch (label) {
      case "ACCNT": {
        check(!current && !journals.length, "Syntax", "account after journal");
        check(accounts.length < limits.accounts, "LimitExceeded", "account count");
        const name = row.NAME!;
        check(!names.has(name.toUpperCase()), "InvalidAccount", "duplicate IIF name");
        names.add(name.toUpperCase());
        chart.set(name, readAccount(row, options));
        accounts.push(row);
        break;
      }
      case "TRNS":
        check(!current, "Syntax", "nested TRNS");
        check(journals.length < limits.entries, "LimitExceeded", "entry count");
        current = { transaction: row, splits: [] };
        break;
      case "SPL":
        check(current, "Syntax", "SPL outside transaction");
        check(current.splits.length < limits.lines - 1, "LimitExceeded", "split count");
        current.splits.push(row);
        break;
      case "ENDTRNS":
        check(current && current.splits.length, "Syntax", "expected TRNS and at least one SPL");
        journals.push(current);
        current = undefined;
    }
  }
  check(!current && headers.has("ACCNT") && (headers.size === 1 || headers.size === 4), "Syntax", "incomplete IIF");
  const entries = journals.map((journal, i) => readEntry(journal, chart, i, options));
  return { edits: editsFor([...chart.values()], entries), accounts, journals };
}
