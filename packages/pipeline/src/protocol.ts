import { EngineError } from "@mayotray/host";
import type {
  DeadLetter, Definition, Edge, Event, Field, Finding, HostCommand, Impact, Mapping, MutationDiff, Node,
  PipelineChange, Predicate, Retry, Run, Scalar, Snapshot, Step, StepResult,
} from "./types.js";

export const kitId = "mayotray.pipeline";
export const engineId = "mayotray.pipeline/1";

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

function array<T>(item: Guard<T>, limit = Infinity): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.length <= limit && value.every(item);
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
const id = (value: unknown): value is string => text(value) && /^[A-Za-z0-9_.-]{1,96}$/.test(value);
const version = (value: unknown): value is number => integer(value) && value > 0 && value <= 0xffffffff;
const encoder = new TextEncoder();
const key = (value: unknown): value is string => text(value) && value.length > 0 && encoder.encode(value).length <= 96;
export const tx = (value: unknown): value is string => text(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
  BigInt(value) <= 0xffffffffffffffffn;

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
    case "i64Decimal": {
      if (!/^(0|-?[1-9][0-9]{0,18})$/.test(value.value)) return false;
      const n = BigInt(value.value);
      return BigInt.asIntN(64, n) === n;
    }
    default:
      return false;
  }
}

const predicate = shape<Predicate>({
  field: key, op: oneOf("eq", "ne", "lt", "gt", "lte", "gte"), value: scalar, port: key,
});
const mapping = shape<Mapping>({ key, source: text, value: nullable(scalar), prefix: text, suffix: text });
const retry = shape<Retry>({
  maxAttempts: (value): value is number => count(value) && value <= 0xffffffff,
  backoffMs: integer, fallbackPort: text,
});
const node = shape<Node>({
  id, kind: oneOf("trigger", "transform", "branch", "fan_out", "join", "action", "delay", "sink"),
  name: text, position: (value): value is number[] => Array.isArray(value) &&
    (value.length === 0 || value.length === 2) && value.every(integer),
  target: text, method: text, delayMs: integer, mode: oneOf("all", "first"),
  rules: array(predicate, 32), mappings: array(mapping, 32), keepInput: bool, retry,
});
const edge = shape<Edge>({ from: id, to: id, port: key, input: (value): value is number => count(value) && value < 128 });
const definition = nullable(shape<Definition>({ name: text, version, nodes: array(node, 128), edges: array(edge, 512) }));
const payload = array(shape<Field>({ key, value: scalar }), 64);
const command = shape<HostCommand>({
  commandId: text, idempotencyKey: text, kind: oneOf("action", "delay", "retry"), nodeId: id,
  target: text, method: text, payload, wakeAtUtc: integer,
});
const result = shape<StepResult>({ commandId: text, atUtc: integer, ok: bool, output: payload, error: text });
const step = shape<Step>({
  nodeId: id, status: oneOf("pending", "waiting", "completed", "skipped", "dead", "blocked"),
  attempts: count, output: payload, port: text,
});
export const events = array(shape<Event>({
  nodeId: id, atUtc: integer, parents: array(text), input: payload, port: text, reason: text, error: text, attempt: count,
  command: nullable(command),
}));
const deadLetter = shape<DeadLetter>({ nodeId: id, error: text, atUtc: integer, attempts: count });
const runFields = {
  id, version, status: oneOf("running", "completed", "dead", "blocked", "stuck"),
  startedAtUtc: integer, payload, commands: array(command), deadLetters: array(deadLetter),
};
const runShape = shape<Run>({ ...runFields, results: array(result), steps: array(step, 128), trace: events });

function run(value: unknown): value is Run {
  if (!runShape(value)) return false;
  const valid = (cmd: HostCommand) => {
    const [runId, nodeId, attempt, kind, ...extra] = cmd.commandId.split("/");
    return runId === value.id && nodeId === cmd.nodeId && attempt !== undefined && /^[1-8]$/.test(attempt) &&
      kind === cmd.kind && !extra.length && cmd.commandId === cmd.idempotencyKey;
  };
  return value.commands.every(valid) && value.trace.every(event => !event.command ||
    (event.nodeId === event.command.nodeId && valid(event.command)));
}

const header = { engine: oneOf(engineId), schema: oneOf(1), tx };
export const snapshot = shape<Snapshot>({ ...header, definition, runs: array(run, 64) });
type Metadata = Pick<Snapshot, "engine" | "schema" | "tx"> & { runIds: string[] };
export const metadata = shape<Metadata>({ ...header, runIds: array(id, 64) });
type RunRow = Omit<Run, "results" | "steps" | "trace"> & { results: number; steps: number; trace: number };
export const runRow = shape<RunRow>({ ...runFields, results: count, steps: count, trace: count });

const change = shape<PipelineChange>({
  element: shape({ named: shape({ namespace: oneOf(kitId), key: (value): value is string => text(value) && value.length > 0 }) }),
});
export const mutationDiff = shape<MutationDiff>({
  v: oneOf(1), baseTx: tx, tx, runs: array(id), changedInputs: array(change), recomputedDependents: array(change),
});
export const findings = array(shape<Finding>({ code: text, nodeId: text, runId: text, witness: array(text) }));
export const impact = shape<Impact>({ nodes: array(id), sinks: array(id), activeRuns: array(id) });
