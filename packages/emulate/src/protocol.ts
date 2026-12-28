import { EngineError } from "@mayotray/host";
import type { Ctx } from "@mayotray/host";
import type {
  AuthScheme, Binding, Blueprint, CachedResponse, Collection, Delivery, EmulateChange, Event, Field,
  Finding, Grant, Impact, Inspection, Instance, Mutation, MutationDiff, Preview, Response, Route, Row, Rule,
  Scalar, Sequence, Service, Signing, Snapshot, StateMachine, Step, Subscription, Term, Token, World,
} from "./types.js";

export const kitId = "mayotray.emulate";
export const engineId = "mayotray.emulate/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Guard<T> = (value: unknown) => value is T;

function shape<T>(guards: { [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  const keys = Object.keys(guards) as (keyof T & string)[];
  return (value): value is T => fields(value, ...keys) && keys.every(key => guards[key](value[key]));
}

function array<T>(item: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(item);
}

function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || guard(value);
}

function oneOf<const T extends string | number>(...choices: T[]): Guard<T> {
  return (value): value is T => choices.some(choice => choice === value);
}

const text = (value: unknown): value is string => typeof value === "string";
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const count = (value: unknown): value is number => integer(value) && value >= 0;
const id = (value: unknown): value is string => text(value) && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const version = (value: unknown): value is number => integer(value) && value > 0 && value <= 0xffffffff;
export const tx = (value: unknown): value is string => text(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
  BigInt(value) <= 0xffffffffffffffffn;

function i64(value: unknown): value is string {
  if (!text(value) || !/^(0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
  const n = BigInt(value);
  return BigInt.asIntN(64, n) === n;
}

const optionalTime = (value: unknown): value is string => value === "" || i64(value);

function scalar(value: unknown): value is Scalar {
  if (fields(value, "kind")) return value.kind === "blank";
  if (!fields(value, "kind", "value")) return false;
  if (value.kind === "bool") return bool(value.value);
  if (!text(value.value)) return false;
  switch (value.kind) {
    case "text":
    case "errorCode":
      return true;
    case "floatBits":
      return /^[a-f0-9]{16}$/.test(value.value);
    case "i64Decimal":
      return i64(value.value);
    default:
      return false;
  }
}

const context = shape<Ctx>({ clockMs: i64, seed: tx, timeZone: text, tzVersion: text });
const rule = shape<Rule>({ key: id, type: oneOf("text", "i64", "positive", "boolean", "id", "scalar"), optional: bool });
const term = shape<Term>({ key: id, source: text, prefix: text, value: nullable(scalar) });
const step = shape<Step>({
  op: oneOf("guard", "lookup", "list", "insert", "patch", "remove", "upsert", "increment", "transition", "emit", "respond"),
  collection: text, key: text, fields: array(term), sequence: text, machine: text, to: text, event: text,
  left: text, right: text, compare: oneOf("eq", "ne", "lt", "gt"), status: count, error: text,
  sort: text, filter: text, headers: array(term),
});
export const strings = array(text);
const route = shape<Route>({
  id, method: oneOf("GET", "POST", "PUT", "PATCH", "DELETE", "WEBHOOK"), path: text, auth: text,
  scopes: strings, idempotent: bool, body: array(rule), query: array(rule), headers: array(rule), steps: array(step),
});
const collection = shape<Collection>({ id, primaryKey: id, fields: array(rule) });
const machine = shape<StateMachine>({ id, initial: id, edges: array(shape({ from: id, to: id })) });
const auth = shape<AuthScheme>({ id, kind: oneOf("bearer", "attested") });
const signing = nullable(shape<Signing>({
  scheme: text, headerName: text, secretRef: shape({ kind: oneOf("secret_ref"), key: text, scope: text }),
  signingInputTemplate: text,
}));
const subscription = shape<Subscription>({ id, events: strings, target: text, signing });
const service = shape<Service>({
  id, version, collections: array(collection), routes: array(route), singletons: array(id), inputs: array(id),
  sequences: array(id), authSchemes: array(auth), stateMachines: array(machine), subscriptions: array(subscription),
  ttlMs: count, maxRows: count, maxEvents: count,
});
const blueprint = shape<Blueprint>({ services: array(service) });
const payload = array(shape<Field>({ key: id, value: scalar }));
const response = shape<Response>({
  status: count, headers: array(shape({ key: text, value: text })), body: payload, rows: array(payload),
  cursor: text, error: text,
});
const binding = shape<Binding>({ service: id, name: id, value: scalar });
const grant = { service: id, id, scopes: strings, expiresAtUtc: optionalTime };
const events = array(shape<Event>({ id, service: id, type: text, payload, createdAtUtc: i64, deliveries: strings }));
const world = shape<World>({
  collections: array(shape<Row>({ service: id, collection: id, key: text, fields: payload })),
  inputs: array(binding), singletons: array(binding),
  sequences: array(shape<Sequence>({ service: id, name: id, value: i64 })),
  grants: array(shape<Required<Grant>>(grant)),
  tokens: array(shape<Required<Token>>({ ...grant, opaqueValue: text, grantId: text })),
  outbox: events,
  deliveries: array(shape<Delivery>({
    service: id, id: text, eventId: text, subscriptionId: id, target: text, signing,
    state: oneOf("pending", "failed", "delivered"), attempts: count, lastStatus: count, lastAttemptAtUtc: optionalTime,
  })),
  stateMachines: array(shape<Instance>({ service: id, machine: id, id: text, state: id })),
  idempotency: array(shape<CachedResponse>({
    service: id, key: text, fingerprint: text, response, createdAtUtc: i64, expiresAtUtc: optionalTime,
  })),
});
export const snapshot = shape<Snapshot>({ engine: oneOf(engineId), schema: oneOf(1), tx, ctx: context, blueprint, world });
const change = shape<EmulateChange>({
  element: shape({ named: shape({ namespace: oneOf(kitId), key: (value): value is string => text(value) && value.length > 0 }) }),
});
export const mutationDiff = shape<MutationDiff>({
  v: oneOf(1), baseTx: tx, tx, changedInputs: array(change), recomputedDependents: array(change),
});
export const findings = array(shape<Finding>({ code: text, service: text, target: text }));
const result = { state: snapshot, diff: mutationDiff, response, events, trace: strings };
export const mutation = shape<Mutation>(result);
export const preview = shape<Preview>({ ...result, audit: findings });
export const inspection = shape<Inspection>({
  tx, services: count, collections: count, rows: count, activeTokens: count, pendingDeliveries: count, boundInputs: count,
});
export const impact = shape<Impact>({ routes: strings, collections: strings, subscriptions: strings, selectors: strings });
