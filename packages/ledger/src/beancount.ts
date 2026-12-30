import {
  amount, bounded, check, date, decimal, editsFor, externalId, field, formatMinor, importedRate, limits, posting, prepare,
  rateText, scale,
} from "./interchange.js";
import type { CurrencyOptions } from "./interchange.js";
import type { Account, AccountKind, Edit, Entry, Snapshot } from "./types.js";

export { LedgerInterchangeError } from "./interchange.js";

const roots = { asset: "Assets", liability: "Liabilities", equity: "Equity", income: "Income", expense: "Expenses" };
const kinds = new Map(Object.entries(roots).map(([kind, name]) => [name, kind as AccountKind]));
const tag = /^[#^][A-Za-z0-9_./-]+$/;
const key = /^[a-z][a-zA-Z0-9_-]+$/;
const maxLine = 16384;
type Metadata = Record<string, string>;
type Directive = { date: string; metadata: Metadata } & (
  | { type: "open"; name: string; currency?: string }
  | { type: "close"; name: string }
  | { type: "transaction"; flag: "*" | "!"; payee?: string; narration: string; tags: string[]; links: string[];
      postings: { name: string; number?: string; currency?: string; metadata: Metadata }[] }
);
type Transaction = Extract<Directive, { type: "transaction" }>;
type Open = Extract<Directive, { type: "open" }>;

export type BeancountOptions = CurrencyOptions & { defaultCurrency?: string };
export type BeancountExportOptions = CurrencyOptions & {
  openDate?: string;
  transactions?: Readonly<Record<string, {
    flag?: "*" | "!"; payee?: string; narration?: string; tags?: readonly string[]; links?: readonly string[];
    metadata?: Readonly<Metadata>;
  }>>;
};

function accountName(id: string, kind: AccountKind, names: Map<string, string>, used: Set<string>): string {
  const dot = id.lastIndexOf(".");
  const parent = dot < 0 ? roots[kind] : names.get(id.slice(0, dot));
  check(parent, "InvalidAccount", "expected parents before children");
  const part = id.slice(dot + 1).replaceAll("_", "-");
  const label = part.startsWith("-") ? "X" + part : part[0]!.toUpperCase() + part.slice(1);
  const base = `${parent}:${label}`;
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
  used.add(name);
  names.set(id, name);
  return name;
}

const quote = (value: string) => JSON.stringify(field(value));

export function exportBeancount(state: Snapshot, options: BeancountExportOptions = {}): string {
  prepare(state);
  const rows: string[] = [];
  let length = 0;
  function write(row: string) {
    length += row.length + 1;
    check(row.length <= maxLine && length <= limits.bytes && rows.length < limits.rows - 1,
      "LimitExceeded", "Beancount output");
    rows.push(row);
  }
  let first = state.entries[0]?.date ?? "1970-01-01", last = first;
  for (const { date } of state.entries) {
    if (date < first) first = date;
    if (date > last) last = date;
  }
  const open = date(options.openDate ?? first);
  check(!state.entries.length || open <= first, "InvalidDate", "open date after first entry");
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const { id, kind, currency } of state.accounts) {
    const name = accountName(id, kind, names, used);
    write(`${open} open ${name} ${currency}`);
    write(`  mayotray-id: ${quote(id)}`);
    write(`  mayotray-scale: ${scale(currency, options)}`);
  }
  for (const { id, date, lines, rate, reverses } of state.entries) {
    const info = options.transactions && Object.hasOwn(options.transactions, id) ? options.transactions[id] : undefined;
    const flag = info?.flag ?? "*";
    check(flag === "*" || flag === "!", "Syntax", "transaction flag");
    const payee = info?.payee === undefined ? "" : `${quote(info.payee)} `;
    let header = `${date} ${flag} ${payee}${quote(info?.narration ?? id)}`;
    for (const [prefix, values] of [["#", info?.tags ?? []], ["^", info?.links ?? []]] as const) {
      check(Array.isArray(values) && values.length <= 64, "LimitExceeded", "tags or links");
      for (const value of values) {
        check(tag.test(prefix + field(value)), "Syntax", "invalid tag or link");
        header += ` ${prefix}${value}`;
      }
    }
    write("");
    write(header);
    write(`  mayotray-id: ${quote(id)}`);
    if (rate) write(`  mayotray-rate: ${quote(rateText(rate))}`);
    if (reverses) write(`  mayotray-reverses: ${quote(reverses)}`);
    const metadata = info?.metadata ?? {};
    const keys = Object.keys(metadata);
    check(keys.length <= 64, "LimitExceeded", "metadata count");
    for (const name of keys.sort()) {
      check(name.length <= 128 && key.test(name) && !name.startsWith("mayotray-") && name !== "filename" && name !== "lineno",
        "Syntax", "invalid or reserved metadata name");
      write(`  ${name}: ${quote(metadata[name]!)}`);
    }
    for (const line of lines) write(`  ${names.get(line.accountId)}  ${decimal(line, options)} ${line.currency}`);
  }
  for (const { id, archivedAt } of state.accounts) {
    if (archivedAt === undefined) continue;
    write(`${state.entries.length ? last : open} close ${names.get(id)}`);
    write(`  mayotray-position: ${archivedAt}`);
  }
  return bounded(rows.length ? rows.join("\n") + "\n" : "");
}

function tokens(row: string): string[] {
  const values: string[] = [];
  let i = 0;
  while (i < row.length) {
    if (row[i] === ";") break;
    if (row[i] === " " || row[i] === "\t") { i++; continue; }
    const start = i;
    if (row[i] === '"') {
      i++;
      while (i < row.length && row[i] !== '"') {
        if (row[i] === "\\") {
          i++;
          check(i < row.length && '"\\nrt'.includes(row[i]!), "Syntax", "unsupported string escape");
        } else check(row[i] !== "\t", "Syntax", "escape tabs in strings");
        i++;
      }
      check(row[i++] === '"' && (i === row.length || /[ \t;]/.test(row[i]!)), "Syntax", "invalid quoted string");
    } else {
      while (i < row.length && !/[ \t;"]/.test(row[i]!)) i++;
      check(row[i] !== '"', "Syntax", "missing whitespace before string");
    }
    check(values.length < 133, "LimitExceeded", "tokens per line");
    values.push(row.slice(start, i));
  }
  return values;
}

function string(token: string): string {
  check(token.startsWith('"'), "Syntax", "expected quoted string");
  return field(JSON.parse(token));
}

function account(token: string | undefined): string {
  check(token && token.length <= 256 && /^(?:Assets|Liabilities|Equity|Income|Expenses)(?::[\p{Lu}\p{Nd}][\p{L}\p{Nd}-]*)+$/u.test(token),
    "InvalidAccount", "expected account path under a standard root");
  return token;
}

function metadata(target: Metadata, parts: string[], allowed: string[]) {
  const name = parts[0]!.slice(0, -1);
  check(name.length <= 128 && key.test(name) && !Object.hasOwn(target, name) && name !== "filename" && name !== "lineno",
    "Syntax", "invalid or duplicate metadata key");
  check(!name.startsWith("mayotray-") || allowed.includes(name), "Unsupported", "reserved metadata");
  const token = parts[1] ?? "";
  if (name === "mayotray-id" || name === "mayotray-reverses" || name === "mayotray-rate" || token.startsWith('"')) {
    check(parts.length === 2, "Syntax", "trailing metadata");
    target[name] = string(token);
    return;
  }
  const value = parts.slice(1).join(" ");
  if (/^\d{4}-\d\d-\d\d$/.test(value)) date(value);
  else if (value.includes(":")) account(value);
  else check(/^(?:TRUE|FALSE|NULL|[A-Z]{3}|[+-]?\d+(?:\.\d+)?(?: [A-Z]{3})?)$/.test(value) || tag.test(value),
    "Syntax", "unsupported metadata value");
  target[name] = field(value);
}

function header(parts: string[]): Directive {
  const day = date(parts[0]!);
  const type = parts[1];
  if (type === "open" || type === "close") {
    const name = account(parts[2]);
    if (type === "close") {
      check(parts.length === 3, "Syntax", "trailing close fields");
      return { type, date: day, name, metadata: {} };
    }
    check(parts.length === 3 || (parts.length === 4 && /^[A-Z]{3}$/.test(parts[3]!)),
      "Unsupported", "open supports at most one currency");
    return { type, date: day, name, metadata: {}, ...(parts[3] && { currency: parts[3] }) };
  }
  check(type === "*" || type === "!", "Unsupported", "expected open, close, * or !");
  let i = 2;
  const first = parts[i]?.startsWith('"') ? string(parts[i++]!) : "";
  const second = parts[i]?.startsWith('"') ? string(parts[i++]!) : undefined;
  const tags: string[] = [], links: string[] = [];
  for (const value of parts.slice(i)) {
    check(tag.test(value), "Syntax", "invalid transaction tag or link");
    (value.startsWith("#") ? tags : links).push(value.slice(1));
  }
  return { type: "transaction", date: day, flag: type, ...(second !== undefined && { payee: first }),
    narration: second ?? first, tags, links, metadata: {}, postings: [] };
}

function parse(text: string): Directive[] {
  const rows = bounded(text).replace(/^\uFEFF/, "").split(/\r?\n/, limits.rows + 1);
  check(rows.length <= limits.rows, "LimitExceeded", "Beancount rows");
  const directives: Directive[] = [];
  for (const row of rows) {
    check(row.length <= maxLine, "LimitExceeded", "Beancount line length");
    check(!row.includes("\r"), "Syntax", "bare carriage return");
    const parts = tokens(row);
    if (!parts.length) continue;
    if (!/^[ \t]/.test(row)) {
      check(directives.length < limits.accounts * 2 + limits.entries, "LimitExceeded", "directive count");
      directives.push(header(parts));
      continue;
    }
    const current = directives.at(-1);
    check(current, "Syntax", "orphan indented line");
    if (parts[0]!.endsWith(":")) {
      const leg = current.type === "transaction" && current.postings.at(-1);
      if (leg) metadata(leg.metadata, parts, []);
      else metadata(current.metadata, parts, current.type === "open" ? ["mayotray-id", "mayotray-scale"] :
        current.type === "close" ? ["mayotray-position"] : ["mayotray-id", "mayotray-rate", "mayotray-reverses"]);
      continue;
    }
    check(current.type === "transaction", "Syntax", "unexpected posting");
    check(current.postings.length < limits.lines, "LimitExceeded", "posting count");
    const name = account(parts[0]);
    check(parts.length === 1 || (parts.length <= 3 && /^[A-Z]{3}$/.test(parts.at(-1)!)),
      "Unsupported", "expected an amount and currency or one balancing leg");
    current.postings.push({ name, metadata: {}, ...(parts.length === 3 && { number: parts[1]! }),
      ...(parts.length > 1 && { currency: parts.at(-1)! }) });
  }
  return directives;
}

function balance(txn: Transaction, options: CurrencyOptions): void {
  const net = new Map<string, bigint>();
  let elided: Transaction["postings"][number] | undefined;
  for (const leg of txn.postings) {
    if (leg.number === undefined) {
      check(!elided, "UnbalancedEntry", "multiple balancing legs");
      elided = leg;
    } else {
      const currency = leg.currency!;
      net.set(currency, (net.get(currency) ?? 0n) + amount(leg.number, scale(currency, options)));
    }
  }
  if (elided) {
    const residual = [...net].filter(([, n]) => n !== 0n);
    check(residual.length === 1 && (!elided.currency || elided.currency === residual[0]![0]),
      "UnbalancedEntry", "ambiguous or zero balancing amount");
    const [currency, value] = residual[0]!;
    elided.currency = currency;
    elided.number = formatMinor(-value, scale(currency, options));
  }
}

export function importBeancount(text: string, options: BeancountOptions = {}): { edits: Edit[]; directives: Directive[] } {
  const directives = parse(text);
  const opens = new Map<string, Open>();
  const closes = new Map<string, Extract<Directive, { type: "close" }>>();
  const transactions: Transaction[] = [];
  for (const item of directives) {
    if (item.type === "transaction") {
      balance(item, options);
      transactions.push(item);
    } else if (item.type === "open") {
      check(!opens.has(item.name), "InvalidAccount", "duplicate open");
      opens.set(item.name, item);
    } else {
      check(!closes.has(item.name), "InvalidAccount", "duplicate close");
      closes.set(item.name, item);
    }
  }
  for (const [name, close] of closes) {
    const open = opens.get(name);
    check(open && open.date <= close.date, "InvalidAccount", "missing open or close before open");
  }
  for (const txn of transactions) {
    for (const leg of txn.postings) {
      const open = opens.get(leg.name), close = closes.get(leg.name);
      check(open && open.date <= txn.date && (!close || txn.date <= close.date), "InvalidAccount", "posting outside open dates");
      open.currency ??= leg.currency!;
      check(open.currency === leg.currency, "InvalidAccount", "multiple currencies on one account");
    }
  }
  const accounts = new Map<string, Account>();
  for (const [name, open] of opens) {
    const currency = open.currency ?? options.defaultCurrency;
    check(currency, "InvalidAccount", "missing currency on unused account");
    scale(currency, options, open.metadata["mayotray-scale"]);
    const close = closes.get(name);
    const position = close?.metadata["mayotray-position"] ?? String(transactions.length);
    check(/^(?:0|[1-9]\d{0,3})$/.test(position), "InvalidAccount", "archive position");
    accounts.set(name, { id: open.metadata["mayotray-id"] ?? externalId(name),
      kind: kinds.get(name.split(":")[0]!)!, currency, ...(close && { archivedAt: Number(position) }) });
  }
  const entries: Entry[] = transactions.map((txn, i) => {
    const lines = txn.postings.map(leg => posting(accounts.get(leg.name)!, amount(leg.number!, scale(leg.currency!, options))));
    const reverses = txn.metadata["mayotray-reverses"];
    return { id: txn.metadata["mayotray-id"] ?? `beancount-${i + 1}`, date: txn.date, lines,
      ...importedRate(lines, txn.metadata["mayotray-rate"]), ...(reverses !== undefined && { reverses }) };
  });
  return { edits: editsFor([...accounts.values()], entries), directives };
}
