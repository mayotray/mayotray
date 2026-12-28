import { EngineError } from "@mayotray/host";
import type {
  Assignment, ConfigChange, Delta, Edit, Effective, Finding, Impact, Key, Member, MutationDiff,
  ResolvedMember, Scalar, Snapshot, Step, Summary, Trace, Value, Vocabulary,
} from "./types.js";

export const kitId = "mayotray.config";
export const engineId = "mayotray.config/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Guard<T> = (value: unknown) => value is T;
function shape<T>(guards: { [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  const keys = Object.keys(guards) as (keyof T & string)[];
  return (v): v is T => record(v) && Object.keys(v).every(key => Object.hasOwn(guards, key)) &&
    keys.every(key => guards[key](Object.hasOwn(v, key) ? v[key] : undefined));
}
export function array<T>(guard: Guard<T>): Guard<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.every(guard);
}
function oneOf<const T extends string | number>(...choices: T[]): Guard<T> {
  return (v): v is T => choices.some(choice => choice === v);
}
function optional<T>(guard: Guard<T>): Guard<T | undefined> {
  return (v): v is T | undefined => v === undefined || guard(v);
}
function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (v): v is T | null => v === null || guard(v);
}
export const text = (v: unknown): v is string => typeof v === "string";
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const tx = (v: unknown): v is string => text(v) && /^(0|[1-9][0-9]{0,19})$/.test(v) && BigInt(v) <= 0xffffffffffffffffn;
const strings = array(text);
const status = oneOf("active", "deprecated");
export const symbol = shape<ResolvedMember>({ enumId: text, member: text, layer: text, status });
export const vocabulary = shape<Vocabulary>({ id: text, layer: text, members: array(shape<Member>({ name: text, status })) });
export const schema = shape<Key>({
  key: text, type: oneOf("bool", "i64", "decimal_bps", "text", "enum_ref", "secret_ref"),
  min: optional(text), max: optional(text), enumId: optional(text), allowedValues: optional(strings), flag: optional(bool),
});
function value(v: unknown): v is Value {
  if (!record(v)) return false;
  if (v.kind === "secret_ref") return fields(v, "kind", "key", "scope") && text(v.key) && text(v.scope);
  if (v.kind === "enum_ref") return fields(v, "kind", "enumId", "member") && text(v.enumId) && text(v.member);
  return fields(v, "kind", "value") && (v.kind === "bool" ? bool(v.value) :
    (v.kind === "text" || v.kind === "decimal_bps" || v.kind === "i64") && text(v.value));
}
export function scalar(v: unknown): v is Scalar {
  if (fields(v, "kind")) return v.kind === "blank";
  if (!fields(v, "kind", "value")) return false;
  if (v.kind === "bool") return bool(v.value);
  if (!text(v.value)) return false;
  if (v.kind === "floatBits") return /^[a-f0-9]{16}$/.test(v.value);
  if (v.kind === "i64Decimal") return /^(0|-?[1-9][0-9]{0,18})$/.test(v.value) &&
    BigInt.asIntN(64, BigInt(v.value)) === BigInt(v.value);
  return v.kind === "text" || v.kind === "errorCode";
}
export const assignment = shape<Assignment>({ key: text, layer: text, value, sealed: optional(bool) });
const header = { engine: oneOf(engineId), schema: oneOf(1), tx, layers: strings };
export const metadata = shape<Pick<Snapshot, "engine" | "schema" | "tx" | "layers">>(header);
export const snapshot = shape<Snapshot>({
  ...header, enums: array(vocabulary), keys: array(schema), assignments: array(assignment),
});
export function edit(v: unknown): v is Edit {
  if (!record(v)) return false;
  switch (v.op) {
    case "setLayers": return fields(v, "op", "layers") && strings(v.layers);
    case "setEnum": return fields(v, "op", "vocabulary") && vocabulary(v.vocabulary);
    case "removeEnum": return fields(v, "op", "id", "layer") && text(v.id) && text(v.layer);
    case "setKey": return fields(v, "op", "schema") && schema(v.schema);
    case "removeKey": return fields(v, "op", "key") && text(v.key);
    case "set": return fields(v, "op", "assignment") && assignment(v.assignment);
    case "unset": return fields(v, "op", "key", "layer") && text(v.key) && text(v.layer);
    default: return false;
  }
}
const effective = nullable(shape<Effective>({ value, winningLayer: text, overriddenLayers: strings, sealedBy: nullable(text) }));
const step = shape<Step>({
  layer: text, status: oneOf("absent", "overridden", "winning", "sealed", "invalid"), value: nullable(value),
});
export const trace = shape<Trace>({ key: text, steps: array(step), effective });
export const summary = shape<Summary>({ tx, enums: count, keys: count, flags: count, layers: count, secretRefs: count });
export const findings = array(shape<Finding>({ code: text, location: text, severity: oneOf("error", "warning") }));
export const impact = shape<Impact>({ keys: strings, selectors: strings, conflicts: findings });
const change = shape<ConfigChange>({ element: shape({ named: shape({ namespace: oneOf(kitId), key: text }) }) });
export const mutationDiff = shape<MutationDiff>({
  v: oneOf(1), baseTx: tx, tx, changedInputs: array(change), recomputedDependents: array(change),
  effective: array(shape<Delta>({ key: text, before: effective, after: effective })),
});
