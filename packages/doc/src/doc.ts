import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { DocError, openEngine } from "./engine.js";
import type { DocOptions } from "./engine.js";
import { check, fields, kitId, mutationDiff, resolvedAst, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, Mutation, MutationDiff, ResolvedAst, Snapshot } from "./types.js";

export const docWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_doc.wasm", import.meta.url); } catch { return undefined; }
})();
export type DocInfo = EngineInfo & { kit: "mayotray.doc"; schema: 1 };

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Comparison = { before: Snapshot; after: Snapshot };

const capabilities = [
  "apply", "diffRevisions", "fork", "init", "renderMarkdown", "renderResolvedAst", "transition", "validate",
] as const;

export function createDoc(options: DocOptions) {
  const { info, call } = openEngine(options, kitId, capabilities, DocError);

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  return {
    info,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    renderMarkdown(input: StateInput): string {
      const value = call("renderMarkdown", input);
      check(typeof value === "string");
      return value;
    },
    renderResolvedAst(input: StateInput): ResolvedAst {
      const value = call("renderResolvedAst", input);
      check(resolvedAst(value) && value.tx === input.state.tx);
      return value;
    },
    diffRevisions(input: Comparison): MutationDiff {
      const value = call("diffRevisions", input);
      check(mutationDiff(value) && value.baseTx === input.before.tx && value.tx === input.after.tx);
      return value;
    },
  };
}

export type DocClient = ReturnType<typeof createDoc>;
