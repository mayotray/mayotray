import { EngineError } from "@mayotray/host";
import type {
  Attribute, Audit, Enum, Flip, Impact, Inspection, MutationDiff, Obligation, PolicyChange, PolicySelectorKey,
  Predicate, Preview, Rule, Snapshot, Step, Trace, Value,
} from "./types.js";

export const kitId = "mayotray.policy";
export const engineId = "mayotray.policy/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Guard<T> = (value: unknown) => value is T;

function shape<T>(guards: { [K in keyof T]: Guard<T[K]> }): Guard<T> {
  const keys = Object.keys(guards) as (keyof T & string)[];
  return (value): value is T => fields(value, ...keys) && keys.every(key => guards[key](value[key]));
}

function array<T>(item: Guard<T>): Guard<readonly T[]> {
  return (value): value is readonly T[] => Array.isArray(value) && value.every(item);
}

function ordered<T>(item: Guard<T>, key: (item: T) => string): Guard<readonly T[]> {
  const list = array(item);
  return (value): value is readonly T[] => list(value) &&
    value.every((entry, index) => index === 0 || key(value[index - 1]!) < key(entry));
}

function oneOf<const T extends string | number>(...choices: T[]): Guard<T> {
  return (value): value is T => choices.some(choice => choice === value);
}

const text = (value: unknown): value is string => typeof value === "string";
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown): value is string => text(value) && /^[A-Za-z0-9._-]{1,96}$/.test(value);
export const tx = (value: unknown): value is string => text(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
  BigInt(value) <= 0xffffffffffffffffn;

function tagged(value: unknown): value is Value {
  if (fields(value, "kind")) return value.kind === "blank";
  if (fields(value, "kind", "key", "scope")) return value.kind === "secret_ref" && id(value.key) && id(value.scope);
  if (!fields(value, "kind", "value")) return false;
  if (value.kind === "bool") return bool(value.value);
  if (!text(value.value)) return false;
  switch (value.kind) {
    case "text":
    case "errorCode":
    case "enum_ref":
      return true;
    case "floatBits":
      return /^[a-f0-9]{16}$/.test(value.value);
    case "i64Decimal": {
      if (!/^(0|-?[1-9][0-9]{0,18})$/.test(value.value)) return false;
      const n = BigInt(value.value);
      return BigInt.asIntN(64, n) === n;
    }
    default:
      return false;
  }
}

const members = ordered(id, name => name);
const enumeration = shape<Required<Enum>>({ name: id, members, deprecated: members });
const attribute = shape<Required<Attribute>>({
  name: id, type: oneOf("i64", "bool", "text", "enum_ref", "secret_ref"), enumName: text,
});
export const vocabulary = shape<Snapshot["vocabulary"]>({
  principal: text, action: text, resource: text,
  enums: ordered(enumeration, item => item.name), attributes: ordered(attribute, item => item.name),
});
const predicate = shape<Predicate>({
  attribute: id, op: oneOf("eq", "ne", "lt", "lte", "gt", "gte"), value: tagged,
});
const obligation = shape<Obligation>({
  kind: oneOf("approval"), role: text, quorum: (value): value is number => count(value) && value > 0 && value <= 65535,
});
export const rule = shape<Required<Rule>>({
  id, effect: oneOf("permit", "forbid", "require_approval"),
  priority: (value): value is number => typeof value === "number" && Number.isInteger(value) &&
    value >= -2147483648 && value <= 2147483647,
  principalMatch: text, actionMatch: text, resourceMatch: tagged, when: array(predicate), obligations: array(obligation),
});
const header = { engine: oneOf(engineId), schema: oneOf(1), tx };
export const metadata = shape<Pick<Snapshot, "engine" | "schema" | "tx">>(header);
export const snapshot = shape<Snapshot>({ ...header, vocabulary, rules: ordered(rule, item => item.id) });

function selector(value: unknown): value is PolicySelectorKey {
  return text(value) && (value === "vocabulary" || value === "decision" || /^rule\/[A-Za-z0-9._-]{1,96}$/.test(value));
}
const change = shape<PolicyChange>({ element: shape({ named: shape({ namespace: oneOf(kitId), key: selector }) }) });
export const mutationDiff = shape<MutationDiff>({
  v: oneOf(1), baseTx: tx, tx, changedInputs: array(change), recomputedDependents: array(change),
});
export const inspection = shape<Inspection>({
  tx, enums: array(shape({ name: id, members: count, deprecated: count })), attributes: array(attribute),
  permit: count, forbid: count, requireApproval: count,
});
const inputIssues = ["UnknownEnum", "UnknownEnumMember", "DeprecatedEnumMember", "UnknownAttribute", "TypeMismatch"] as const;
const finding = oneOf(...inputIssues, "InvalidVocabulary", "DuplicateRuleId", "MissingObligations", "InvalidObligation",
  "InvalidRule", "NonCanonical", "ContradictoryPredicate", "ShadowedPermit");
export const audit = shape<Audit>({ tx, findings: array(shape({ code: finding, location: text, detail: text })) });
const decision = oneOf("allow", "deny", "require_approval");
const reason = oneOf(...inputIssues, "DefaultDeny", "Permit", "Forbid", "RequireApproval", "ErroredInput");
const step = shape<Step>({
  id, principal: bool, action: bool, resource: bool, matched: bool,
  predicates: array(shape({ predicate, actual: tagged, matched: bool })),
});
export const trace = shape<Trace>({
  tx, decision, reason, matchedForbids: array(id), matchedApprovals: array(id), matchedPermits: array(id),
  obligations: array(obligation), steps: array(step), errors: array(shape({ name: text, value: tagged })),
});
const flips = array(shape<Flip>({ index: count, before: decision, after: decision }));
export const impact = shape<Impact>({ tx, flips });
export const preview = shape<Preview>({ diff: mutationDiff, audit, flips });
