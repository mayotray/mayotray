import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { normalizeFindingsReport } from "@mayotray/host";
import { DocError, openEngine } from "./engine.js";
import type { DocOptions } from "./engine.js";
import { check, fields, kitId, mutationDiff, range, resolvedAst, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, Mutation, MutationDiff, RangeHandle, ResolvedAst, ReviewEdit, RevisionOp, Snapshot } from "./types.js";

export const docWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_doc.wasm", import.meta.url); } catch { return undefined; }
})();
export type DocInfo = EngineInfo & { kit: "mayotray.doc"; schema: 1 };

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Authored = MutationInput & { actor: string };
type Decision = Authored & { proposalId: string };
type Comparison = { before: Snapshot; after: Snapshot };

const capabilities = [
  "apply", "diffRevisions", "fork", "init", "renderMarkdown", "renderResolvedAst", "transition", "validate",
] as const;

export function createDoc(options: DocOptions) {
  const { info, call } = openEngine<typeof kitId, typeof capabilities[number] | "findings">(options, kitId, capabilities, DocError);

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput & ({ edits: readonly Edit[] } | { target: Snapshot })): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  function review({ state, ctx, baseTx }: MutationInput, edit: ReviewEdit) {
    return mutate("apply", { state, ctx, baseTx, edits: [edit] });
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
    range({ state, blockId, row, column, start, end = start, affinity = "after" }: StateInput &
      Pick<RangeHandle, "blockId" | "row" | "column" | "start"> & Partial<Pick<RangeHandle, "end" | "affinity">>): RangeHandle {
      return { blockId, ...(row === undefined ? {} : { row }), ...(column === undefined ? {} : { column }),
        start, end, affinity, baseRev: state.doc_review?.rev ?? state.tx };
    },
    remap(input: StateInput & { range: RangeHandle }): RangeHandle {
      const value = call("validate", input);
      check(fields(value, "range", "tx") && value.tx === input.state.tx && range(value.range) &&
        value.range.baseRev === (input.state.doc_review?.rev ?? input.state.tx));
      return value.range;
    },
    requireProposals: (input: Authored) => review(input, { op: "requireProposals", actor: input.actor }),
    direct: (input: Authored & { ops: readonly RevisionOp[] }) =>
      review(input, { op: "direct", actor: input.actor, ops: input.ops }),
    propose: (input: Decision & { ops: readonly RevisionOp[] }) =>
      review(input, { op: "propose", actor: input.actor, proposalId: input.proposalId, ops: input.ops }),
    acceptProposal: (input: Decision) =>
      review(input, { op: "acceptProposal", actor: input.actor, proposalId: input.proposalId }),
    rejectProposal: (input: Decision) =>
      review(input, { op: "rejectProposal", actor: input.actor, proposalId: input.proposalId }),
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
    findings(input: StateInput) {
      return normalizeFindingsReport(call("findings", input), kitId);
    },
  };
}

export type DocClient = ReturnType<typeof createDoc>;
