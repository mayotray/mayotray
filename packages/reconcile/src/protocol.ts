import { EngineError } from "@mayotray/host";
import type {
  Balance, Certificate, ClearingGroup, Event, Matches, MutationDiff, Posting, Snapshot, VarianceKind,
} from "./types.js";

export const engineId = "mayotray.reconcile/1";
export const kitId = "mayotray.reconcile";

export function check(value: unknown): asserts value {
  if (!value) throw new EngineError("EngineProtocol");
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return object(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const tx = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
const id = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(v);
const currency = (v: unknown) => typeof v === "string" && /^[A-Z]{3}$/.test(v);
const exact = (v: unknown): v is string => typeof v === "string" && /^(0|-?[1-9]\d{0,18})$/.test(v) &&
  BigInt.asIntN(64, BigInt(v)) === BigInt(v);
const kinds: VarianceKind[] = ["fee", "fx", "rounding", "write_off", "tax", "other"];
const kind = (v: unknown) => kinds.some(key => v === key);
const list = (v: unknown, predicate: (item: unknown) => boolean, max = 16384) =>
  Array.isArray(v) && v.length <= max && v.every(predicate);

export function balance(v: unknown): v is Balance {
  if (!fields(v, ["item", "openAmountMinor"]) || !exact(v.openAmountMinor)) return false;
  const { item } = v;
  return fields(item, ["id", "side", "currency", "dateMs", "amountMinor"], ["counterparty", "memo", "metadata", "ref"]) &&
    id(item.id) && currency(item.currency) && (item.side === "left" || item.side === "right") &&
    exact(item.dateMs) && exact(item.amountMinor) && item.amountMinor !== "0" &&
    ["counterparty", "memo", "ref"].every(k => !Object.hasOwn(item, k) || typeof item[k] === "string") &&
    (!Object.hasOwn(item, "metadata") || object(item.metadata) && Object.keys(item.metadata).length <= 16 &&
      Object.entries(item.metadata).every(([key, value]) => id(key) && typeof value === "string"));
}

const allocation = (v: unknown) => fields(v, ["itemId", "amountMinor"]) && id(v.itemId) && exact(v.amountMinor) && v.amountMinor !== "0";
function group(v: unknown): v is ClearingGroup {
  if (!fields(v, ["id", "leftAllocations", "rightAllocations", "variances"], ["ruleId", "sameSideCancellation"]) ||
      !id(v.id) || Object.hasOwn(v, "ruleId") && !id(v.ruleId) ||
      Object.hasOwn(v, "sameSideCancellation") && typeof v.sameSideCancellation !== "boolean") return false;
  const { leftAllocations: left, rightAllocations: right, variances } = v;
  if (!Array.isArray(left) || !Array.isArray(right) || !list(left, allocation, 256) || !list(right, allocation, 256)) return false;
  if (v.sameSideCancellation) {
    return Array.isArray(variances) && !variances.length &&
      (left.length >= 2 && !right.length || right.length >= 2 && !left.length);
  }
  return left.length > 0 && right.length > 0 && list(variances,
    x => fields(x, ["amountMinor", "reason", "kind"]) && exact(x.amountMinor) &&
    x.amountMinor !== "0" && typeof x.reason === "string" && kind(x.kind), 16);
}

const outstanding = (v: unknown) => fields(v, ["itemId", "openAmountMinor"]) && id(v.itemId) && exact(v.openAmountMinor);
export function certificate(v: unknown): v is Certificate {
  if (!fields(v, ["balanced", "clearedLeftMinor", "currency", "exceptions", "inTransit", "period", "varianceTotals"])) return false;
  const { period, varianceTotals } = v;
  return typeof v.balanced === "boolean" && exact(v.clearedLeftMinor) && currency(v.currency) &&
    list(v.exceptions, outstanding) && list(v.inTransit, outstanding) && fields(varianceTotals, kinds) &&
    Object.values(varianceTotals).every(exact) && fields(period, ["currency", "cutoffMs", "statementStartMinor", "statementEndMinor"]) &&
    period.currency === v.currency && exact(period.cutoffMs) && exact(period.statementStartMinor) && exact(period.statementEndMinor);
}

export function event(v: unknown): v is Event {
  return fields(v, ["action", "group"]) && v.action === "clear" && group(v.group) ||
    fields(v, ["action", "clearingId"]) && v.action === "unmatch" && id(v.clearingId) ||
    fields(v, ["action", "certificate"]) && v.action === "closePeriod" && certificate(v.certificate) && v.certificate.balanced;
}

export function metadata(v: unknown): v is Omit<Snapshot, "items" | "events"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "items", "events"])) return false;
  const { items, events, ...meta } = v;
  return metadata(meta) && list(items, balance) && list(events, event);
}

const ambiguity = (v: unknown) => fields(v, ["code", "competingIds", "ruleId"]) &&
  v.code === "AmbiguousCandidate" && list(v.competingIds, id) && id(v.ruleId);
export function matches(v: unknown): v is Matches {
  return fields(v, ["proposals", "exceptions"]) && list(v.proposals, group) && list(v.exceptions, ambiguity);
}

const line = (v: unknown) => fields(v, ["accountId", "amount", "currency", "side"]) && id(v.accountId) &&
  exact(v.amount) && BigInt(v.amount) > 0n && currency(v.currency) && (v.side === "debit" || v.side === "credit");
export function posting(v: unknown): v is Posting {
  if (!fields(v, ["clearingId", "kind", "lines", "reason"]) || !id(v.clearingId) ||
      !kind(v.kind) || typeof v.reason !== "string" || !Array.isArray(v.lines) || v.lines.length !== 2) return false;
  const [a, b] = v.lines;
  return line(a) && line(b) && a.amount === b.amount && a.side !== b.side && a.currency === b.currency;
}

function changes(v: unknown, key: RegExp) {
  return list(v, x => fields(x, ["element"]) && fields(x.element, ["named"]) &&
    fields(x.element.named, ["namespace", "key"]) && x.element.named.namespace === kitId &&
    typeof x.element.named.key === "string" && key.test(x.element.named.key), 49152);
}

export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents", "exceptions"]) &&
    v.v === 1 && tx(v.baseTx) && tx(v.tx) && list(v.exceptions, ambiguity) &&
    changes(v.changedInputs, /^(?:closedThrough\/[A-Z]{3}|(?:clearing|item)\/[A-Za-z0-9_.-]+)$/) &&
    changes(v.recomputedDependents, /^(?:certificate|ledgerPostings|proposals|open\/[A-Za-z0-9_.-]+)$/);
}
