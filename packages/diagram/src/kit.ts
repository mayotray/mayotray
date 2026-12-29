import { canonical, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Kit, Tx } from "@mayotray/host";
import { DiagramError, recordRefusals, simpleRefusals } from "./errors.js";
import type { DiagramErrorCode } from "./errors.js";
import { check, fields, mutationDiff, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { DiagramDiff, DiagramEdit, DiagramState, Mutation, WasmSource } from "./types.js";

export const diagramWasmUrl = (() => {
  try { return new URL("./wasm/diagram.wasm", import.meta.url); } catch { return undefined; }
})();
export type DiagramInfo = EngineInfo & { kit: "mayotray.diagram"; schema: 1 };
type State = { state: DiagramState };
type MutationInput = State & { baseTx: Tx; ctx: Ctx };
type ApplyInput = MutationInput & { edits: readonly DiagramEdit[] };

export interface DiagramKit extends Kit<DiagramState, DiagramEdit, DiagramDiff, never> {
  info(): DiagramInfo;
  init(input: { ctx: Ctx; names?: never[] }): State;
  apply(input: ApplyInput): Mutation;
  preview(input: ApplyInput): Mutation;
  validateDiff(diff: unknown, baseTx?: Tx, tx?: Tx): diff is DiagramDiff;
}

function refusal(code: string, details: Record<string, unknown>): DiagramError {
  if (code === "Conflict") check(fields(details, "headTx") && tx(details.headTx));
  else if (recordRefusals.some(candidate => candidate === code)) check(fields(details, "id") && typeof details.id === "string");
  else check(simpleRefusals.some(candidate => candidate === code) && fields(details));
  return new DiagramError(code as DiagramErrorCode, details);
}

export function createDiagram({ wasm }: { wasm: WasmSource }): DiagramKit {
  const engine = loadEngine(wasm, { kit: "mayotray.diagram" });
  const { info } = engine;
  check(["apply", "fork", "init", "preview", "transition", "validate"].every(op => info.capabilities.includes(op)));

  function call(op: string, input: object): unknown {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) throw new DiagramError("InvalidRequest");
    let reply;
    try {
      const request = Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input));
      reply = engine.run(request);
    } catch (error) {
      if (error instanceof TypeError) throw new DiagramError("InvalidRequest", {}, { cause: error });
      throw error;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | State): State {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0" &&
      canonical(value.state.ctx) === canonical("state" in input ? input.state.ctx : input.ctx));
    return { state: value.state };
  }

  function mutate(op: "apply" | "preview" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && input.state.tx === input.baseTx &&
      mutationDiff(value.diff, input.baseTx, value.state.tx) && canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info,
    init(input) {
      if (fields(input, "ctx", "names") && Array.isArray(input.names) && input.names.length === 0) {
        return genesis("init", { ctx: input.ctx });
      }
      if (!fields(input, "ctx")) throw new DiagramError("InvalidRequest");
      return genesis("init", input);
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    preview: input => mutate("preview", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input),
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}
