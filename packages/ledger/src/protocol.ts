import { EngineError } from "@mayotray/host";
import type {
  Account, Balance, Change, Entry, Explanation, MutationDiff, PeriodClose, Posting, Snapshot,
} from "./types.js";

export const engineId = "mayotray.ledger/1";
export const kitId = "mayotray.ledger";

export function check(value: unknown): asserts value {
  if (!value) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const tx = (value: unknown): value is string =>
  typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value);
const minor = (value: unknown): value is string =>
  typeof value === "string" && /^(0|-?[1-9][0-9]{0,18})$/.test(value);
const side = (value: unknown) => value === "debit" || value === "credit";
const kind = (value: unknown) =>
  value === "asset" || value === "expense" || value === "income" || value === "liability" || value === "equity";
const position = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 4096;

export function account(value: unknown): value is Account {
  return fields(value, ["id", "kind", "currency"], ["archivedAt"]) &&
    typeof value.id === "string" && kind(value.kind) && typeof value.currency === "string" &&
    (!Object.hasOwn(value, "archivedAt") || position(value.archivedAt));
}

export function close(value: unknown): value is PeriodClose {
  return fields(value, ["position", "through"]) && position(value.position) && typeof value.through === "string";
}

function line(value: unknown): boolean {
  return fields(value, ["accountId", "amount", "currency", "side"]) &&
    typeof value.accountId === "string" && minor(value.amount) && typeof value.currency === "string" && side(value.side);
}

function rate(value: unknown): boolean {
  return fields(value, ["base", "quote", "numerator", "denominator"]) &&
    typeof value.base === "string" && typeof value.quote === "string" && minor(value.numerator) && minor(value.denominator);
}

export function entry(value: unknown): value is Entry {
  return fields(value, ["date", "id", "lines"], ["rate", "reverses"]) &&
    typeof value.date === "string" && typeof value.id === "string" && Array.isArray(value.lines) && value.lines.every(line) &&
    (!Object.hasOwn(value, "rate") || rate(value.rate)) && (!Object.hasOwn(value, "reverses") || typeof value.reverses === "string");
}

export function metadata(value: unknown): value is Pick<Snapshot, "engine" | "schema" | "tx"> {
  return fields(value, ["engine", "schema", "tx"]) && value.engine === engineId && value.schema === 1 && tx(value.tx);
}

export function snapshot(value: unknown): value is Snapshot {
  return fields(value, ["engine", "schema", "tx", "accounts", "closes", "entries"]) &&
    value.engine === engineId && value.schema === 1 && tx(value.tx) &&
    Array.isArray(value.accounts) && value.accounts.every(account) &&
    Array.isArray(value.closes) && value.closes.every(close) &&
    Array.isArray(value.entries) && value.entries.every(entry);
}

function changes(value: unknown, key: RegExp): value is Change[] {
  return Array.isArray(value) && value.every(change =>
    fields(change, ["element"]) && fields(change.element, ["named"]) &&
    fields(change.element.named, ["namespace", "key"]) && change.element.named.namespace === kitId &&
    typeof change.element.named.key === "string" && key.test(change.element.named.key));
}

export function diff(value: unknown): value is MutationDiff {
  return fields(value, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) &&
    changes(value.changedInputs, /^(?:closedThrough|(?:account|entry)\/[A-Za-z0-9_.-]+)$/) &&
    changes(value.recomputedDependents, /^(?:trialBalance|balanceSheet|incomeStatement|(?:balance|reversedBy)\/[A-Za-z0-9_.-]+)$/);
}

export function balance(value: unknown): value is Balance {
  return fields(value, ["accountId", "balance", "credits", "currency", "debits", "kind", "normal"]) &&
    typeof value.accountId === "string" && typeof value.currency === "string" && kind(value.kind) && side(value.normal) &&
    minor(value.balance) && minor(value.credits) && minor(value.debits);
}

export function totals(value: unknown, amounts: readonly string[]): boolean {
  return fields(value, ["currency", ...amounts]) && typeof value.currency === "string" &&
    amounts.every(key => minor(value[key]));
}

export function posting(value: unknown): value is Posting {
  return fields(value, ["balance", "delta", "entry"], ["reversedBy"]) &&
    minor(value.balance) && minor(value.delta) && entry(value.entry) &&
    (!Object.hasOwn(value, "reversedBy") || typeof value.reversedBy === "string");
}

export function explanation(value: unknown): value is Explanation {
  return fields(value, ["account", "balance", "normal", "postings", "tx"]) &&
    account(value.account) && minor(value.balance) && side(value.normal) && tx(value.tx) &&
    Array.isArray(value.postings) && value.postings.every(posting);
}
