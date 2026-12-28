import { HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { check, events, fields, findings, impact, kitId, mutationDiff, snapshot, tx } from "./protocol.js";
import type {
  Advance, Edit, Event, Finding, Impact, Mutation, PipelineOptions, Run, Snapshot, StartRun,
} from "./types.js";

export const pipelineWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_pipeline.wasm", import.meta.url); } catch { return undefined; }
})();
const capabilities = ["apply", "audit", "fork", "impact", "init", "preview", "trace", "transition", "validate"] as const;
const refusals = [
  "InvalidRequest", "InvalidContext", "InvalidSnapshot", "InvalidDefinition", "InvalidResult",
  "UnsupportedVersion", "EngineMismatch", "LimitExceeded", "UnknownRun",
] as const;
export type PipelineErrorCode = typeof refusals[number] | "Conflict";
export type PipelineErrorDetails = { headTx?: Tx };
export type TraceTarget = `run/${string}` | `step/${string}/${string}`;
export type ImpactTarget = `node/${string}` | `field/${string}`;
type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };

export class PipelineError extends HostError {
  constructor(override readonly code: PipelineErrorCode, override readonly details: PipelineErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "PipelineError";
  }
}

function emitted(previous: Run | undefined, run: Run) {
  const pending = new Set(previous?.commands.map(command => command.commandId));
  return run.commands.filter(command => !pending.has(command.commandId));
}

export function createPipeline({ wasm }: PipelineOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: typeof capabilities[number], input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new PipelineError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new PipelineError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (reply.ok) return reply.value;
    const { code, details } = reply;
    if (code === "Conflict") {
      check(fields(details, "headTx") && tx(details.headTx));
      throw new PipelineError(code, { headTx: details.headTx });
    }
    const known = refusals.find(candidate => candidate === code);
    check(known !== undefined && fields(details));
    throw new PipelineError(known);
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    if (op === "init") check(value.state.definition === null && !value.state.runs.length);
    return { state: value.state };
  }

  function validate(input: StateInput) {
    const value = call("validate", input);
    check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
    if (!snapshot(input.state)) throw new PipelineError("InvalidSnapshot");
    return { tx: value.tx };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  function apply(input: MutationInput & { edits: readonly Edit[] }) {
    return mutate("apply", input);
  }

  function drive({ state, baseTx, ctx }: MutationInput, edit: Exclude<Edit, { op: "setDefinition" }>) {
    const next = apply({ state, baseTx, ctx, edits: [edit] });
    const run = next.state.runs.find(run => run.id === edit.runId);
    check(run);
    const previous = state.runs.find(run => run.id === edit.runId);
    return { ...next, commands: emitted(previous, run), runStatus: run.status };
  }

  function audit(input: StateInput): Finding[] {
    const value = call("audit", input);
    check(findings(value));
    return value;
  }

  return {
    info: () => info as EngineInfo & { kit: typeof kitId; schema: 1 },
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate,
    fork: (input: StateInput) => genesis("fork", input),
    apply,
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    startRun(input: MutationInput & StartRun) {
      if (!fields(input, "state", "baseTx", "ctx", "runId", "atUtc", "payload")) throw new PipelineError("InvalidRequest");
      const { runId, atUtc, payload } = input;
      return drive(input, { op: "startRun", runId, atUtc, payload });
    },
    advance(input: MutationInput & Advance) {
      if (!fields(input, "state", "baseTx", "ctx", "runId", "result")) throw new PipelineError("InvalidRequest");
      return drive(input, { op: "advance", runId: input.runId, result: input.result });
    },
    inspect(input: StateInput) {
      validate(input);
      const { tx, definition, runs } = input.state;
      return {
        tx, nodes: definition?.nodes.length ?? 0, edges: definition?.edges.length ?? 0,
        runs: runs.length, activeRuns: runs.filter(run => run.status === "running").length,
      };
    },
    audit,
    trace(input: StateInput & { target: TraceTarget }): Event[] {
      const value = call("trace", input);
      check(events(value));
      return value;
    },
    impact(input: StateInput & { target: ImpactTarget }): Impact {
      const value = call("impact", input);
      check(impact(value));
      return value;
    },
    preview(input: StateInput & { ctx: Ctx; edits: readonly Edit[] }) {
      if (!fields(input, "state", "ctx", "edits") || !input.state) throw new PipelineError("InvalidRequest");
      const value = call("preview", input);
      check(fields(value, "state", "diff", "trace", "audit") && snapshot(value.state) && mutationDiff(value.diff) &&
        events(value.trace) && findings(value.audit) && input.state.tx === value.diff.baseTx &&
        value.state.tx === value.diff.tx && BigInt(value.diff.tx) === BigInt(value.diff.baseTx) + 1n);
      const { state, diff, trace } = value;
      const commands = trace.flatMap(event => event.command ?? []);
      return { state, diff, commands, trace, audit: value.audit };
    },
  };
}

export type PipelineClient = ReturnType<typeof createPipeline>;
export type PipelineInfo = ReturnType<PipelineClient["info"]>;
