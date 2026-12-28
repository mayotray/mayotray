import type { Ctx, Tx } from "@mayotray/host";
import { openEngine } from "./engine.js";
import { check, fields, findings, impact, mutationDiff, scalar, snapshot, summary, symbol, trace, tx } from "./protocol.js";
import type { ConfigOptions, Edit, Mutation, MutationDiff, Preview, Scalar, Snapshot } from "./types.js";

export const configWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_config.wasm", import.meta.url); } catch { return undefined; }
})();
type Read = { state: Snapshot };
type Write = Read & { baseTx: Tx; ctx: Ctx };
type Proposal = Read & { edits: readonly Edit[] };

export function createConfig(options: ConfigOptions) {
  const { info, call } = openEngine(options);
  function genesis(op: "init" | "fork", input: { ctx: Ctx } | Read) {
    const result = call(op, input);
    check(fields(result, "state") && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }
  function mutate(op: "apply" | "transition", input: Write): Mutation {
    const result = call(op, input);
    check(fields(result, "state", "diff") && snapshot(result.state) && mutationDiff(result.diff) &&
      result.state.tx === result.diff.tx && result.diff.baseTx === input.baseTx && input.state.tx === input.baseTx &&
      BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
  }
  return {
    info,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    fork: (input: Read) => genesis("fork", input),
    validate(input: Read) {
      const result = call("validate", input);
      check(fields(result, "tx") && tx(result.tx) && result.tx === input.state.tx);
      return { tx: result.tx };
    },
    apply: (input: Write & Proposal) => mutate("apply", input),
    transition: (input: Write & { target: Snapshot }) => mutate("transition", input),
    diffRevisions(input: { before: Snapshot; after: Snapshot }): MutationDiff {
      const diff = call("diffRevisions", input);
      check(mutationDiff(diff) && diff.baseTx === input.before.tx && diff.tx === input.after.tx);
      return diff;
    },
    inspect(input: Read) {
      const result = call("inspect", input);
      check(summary(result) && result.tx === input.state.tx);
      return result;
    },
    audit(input: Read) {
      const result = call("audit", input);
      check(findings(result));
      return result;
    },
    trace(input: Read & { key: string }) {
      const result = call("trace", input);
      check(trace(result) && result.key === input.key);
      return result;
    },
    impact(input: Proposal) {
      const result = call("impact", input);
      check(impact(result));
      return result;
    },
    preview(input: Proposal & { ctx: Ctx }): Preview {
      const result = call("preview", input);
      check(fields(result, "diff", "audit") && findings(result.audit) && mutationDiff(result.diff) &&
        result.diff.baseTx === input.state.tx && BigInt(result.diff.tx) === BigInt(input.state.tx) + 1n);
      return { diff: result.diff, audit: result.audit };
    },
    resolveEnumMember(input: Read & { enumId: string; member: string }) {
      const result = call("resolveEnumMember", input);
      check(symbol(result) && result.enumId === input.enumId && result.member === input.member);
      return result;
    },
    exportValue(input: Read & { selector: string; fallback?: Scalar }): Scalar {
      const result = call("exportValue", input);
      check(scalar(result));
      return result;
    },
  };
}

export type ConfigClient = ReturnType<typeof createConfig>;
export type ConfigInfo = ReturnType<ConfigClient["info"]>;
