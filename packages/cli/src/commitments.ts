import { commitmentsWasmUrl, createCommitments, type Edit, type StandingQuery, type Snapshot } from "@mayotray/commitments";
import { context, contextAt, digest, json, preview, wasm, type Options, type Report } from "./contract.js";

export function commitments(state: Snapshot, args: Options): Report {
  const kit = createCommitments({ wasm: wasm(commitmentsWasmUrl) });
  kit.validate({ state });
  const base = { summary: `commitments · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "preview") {
    const ctx = contextAt(args.time, { ...context, clockMs: state.events.at(-1)?.clockMs ?? context.clockMs });
    const { state: next, diff } = kit.preview({ state, baseTx: state.tx, ctx, edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => commitments(next, { ...args, verb: "audit" }), [...diff.recomputedDependents]);
  }
  if (args.verb === "trace" || args.verb === "impact") {
    const agreementId = args.target!;
    const { lines } = kit.positions({ state, agreementId });
    if (args.verb === "impact") return { ...base, items: [...lines] };
    return { ...base, items: state.events.filter(({ edit }) => edit.agreementId === agreementId) };
  }
  if (args.verb === "audit" && args.query) {
    const result = kit.standing({ ...json(args.query) as StandingQuery, state });
    return { ...base, summary: `${result.claimId} · ${result.unheldMinor} unheld`, items: [...result.legs],
      ...(!Object.values(result.compliance).every(Boolean) && { severity: "error" }) };
  }
  return { ...base, counts: { events: state.events.length },
    ...(args.verb === "inspect" && { items: [...kit.exposure({ state })] }) };
}
