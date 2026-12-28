import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { check, fields, findings, impact, inspection, kitId, mutation, preview, snapshot, strings, tx } from "./protocol.js";
import type {
  Blueprint, Edit, EmulateOptions, EmulateRef, Mutation, Response, Scalar, Seed, Selector, Snapshot,
} from "./types.js";

export const emulateWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_emulate.wasm", import.meta.url); } catch { return undefined; }
})();
const capabilities = ["apply", "audit", "fork", "impact", "init", "inspect", "preview", "trace", "transition", "validate"] as const;
const refusals = [
  "InvalidRequest", "InvalidContext", "InvalidSnapshot", "InvalidBlueprint", "InvalidSeed", "InvalidEdit",
  "UnsupportedVersion", "EngineMismatch", "LimitExceeded", "UnknownTarget",
] as const;
export type EmulateErrorCode = typeof refusals[number] | "Conflict" | "NoChange";
export type EmulateErrorDetails = { headTx?: Tx; response?: Response };
export type TraceInput = { target: string } | { ctx: Ctx; edit: Edit };
type Operation = typeof capabilities[number];
type StateInput = { state: Snapshot };
type InitInput = { ctx: Ctx; blueprint?: Blueprint; seed?: Seed };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };

export class EmulateError extends HostError {
  constructor(override readonly code: EmulateErrorCode, override readonly details: EmulateErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "EmulateError";
  }
}

const selectors = {
  field: /^([\w-]{1,64})\.([\w-]{1,64})\/([\w-]{1,64})#([\w-]{1,64})$/,
  input: /^([\w-]{1,64})\/([\w-]{1,64})$/,
  event: /^([\w-]{1,64})\/([\w-]{1,64})$/,
  delivery: /^([\w-]{1,64})\/([\w-]{1,128})$/,
} satisfies Record<Selector, RegExp>;

function selector(kind: string, key: string) {
  const match = typeof key === "string" && typeof kind === "string" && Object.hasOwn(selectors, kind) &&
    selectors[kind as Selector].exec(key);
  if (!match) throw new EmulateError("InvalidRequest");
  return match;
}

export function emulateRef(kind: Selector, key: string): EmulateRef {
  selector(kind, key);
  return { named: { namespace: kitId, key: `${kind}/${key}` } };
}

export function selectEmulate({ world }: Snapshot, { named }: EmulateRef): Scalar {
  if (named.namespace !== kitId || typeof named.key !== "string") throw new EmulateError("InvalidRequest");
  const slash = named.key.indexOf("/");
  const kind = named.key.slice(0, slash);
  const [, service, key, id, field] = selector(kind, named.key.slice(slash + 1));
  const blank = { kind: "blank" } as const;
  if (kind === "input") return world.inputs.find(item => item.service === service && item.name === key)?.value ?? blank;
  if (kind === "field") {
    const row = world.collections.find(item => item.service === service && item.collection === key && item.key === id);
    return row?.fields.find(item => item.key === field)?.value ?? blank;
  }
  if (kind === "event" || kind === "delivery") {
    const value = kind === "event"
      ? world.outbox.find(item => item.service === service && item.id === key)?.type
      : world.deliveries.find(item => item.service === service && item.id === key)?.state;
    return value === undefined ? blank : { kind: "text", value };
  }
  throw new EmulateError("InvalidRequest");
}

function frame(op: Operation, input: object) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new EmulateError("InvalidRequest");
  const header = op === "init" ? { v: 1, op, blueprint: { services: [] }, seed: {} } : { v: 1, op };
  return Object.defineProperties(header, Object.getOwnPropertyDescriptors(input));
}

function checkResult(result: Mutation, state: Snapshot, baseTx: Tx) {
  const { diff } = result;
  check(state.tx === baseTx && diff.baseTx === baseTx && diff.tx === result.state.tx);
  if (diff.tx === baseTx) {
    check(!diff.changedInputs.length && !diff.recomputedDependents.length && !result.events.length &&
      canonical(state) === canonical(result.state));
  } else {
    check(BigInt(diff.tx) === BigInt(baseTx) + 1n);
  }
}

export function createEmulate({ wasm }: EmulateOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: Operation, input: object): unknown {
    let reply;
    try {
      reply = engine.run(frame(op, input));
    } catch (cause) {
      if (cause instanceof TypeError) throw new EmulateError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (reply.ok) return reply.value;
    const { code, details } = reply;
    if (code === "Conflict") {
      check(fields(details, "headTx") && tx(details.headTx));
      throw new EmulateError(code, { headTx: details.headTx });
    }
    const known = refusals.find(candidate => candidate === code);
    check(known !== undefined && fields(details));
    throw new EmulateError(known);
  }

  function genesis(op: "init" | "fork", input: InitInput | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput) {
    const value = call(op, input);
    check(mutation(value));
    checkResult(value, input.state, input.baseTx);
    if (op === "transition") check(value.diff.tx !== input.baseTx);
    return value;
  }

  return {
    info: () => info as EngineInfo & { kit: typeof kitId; schema: 1 },
    init: (input: InitInput) => genesis("init", input),
    fork: (input: StateInput) => genesis("fork", input),
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      if (!snapshot(input.state)) throw new EmulateError("InvalidSnapshot");
      return { tx: value.tx };
    },
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    inspect(input: StateInput) {
      const value = call("inspect", input);
      check(inspection(value) && value.tx === input.state.tx);
      return value;
    },
    audit(input: StateInput) {
      const value = call("audit", input);
      check(findings(value));
      return value;
    },
    trace(input: StateInput & TraceInput) {
      const value = call("trace", input);
      check(strings(value));
      return value;
    },
    impact(input: StateInput & { target: string }) {
      const value = call("impact", input);
      check(impact(value));
      return value;
    },
    preview(input: StateInput & { ctx: Ctx; edits: readonly Edit[] }) {
      const value = call("preview", input);
      check(preview(value));
      checkResult(value, input.state, input.state.tx);
      return value;
    },
  };
}

export type EmulateClient = ReturnType<typeof createEmulate>;
export type EmulateInfo = ReturnType<EmulateClient["info"]>;
