import { createPipeline, pipelineWasmUrl, type Edit, type Finding, type ImpactTarget, type Snapshot,
  type TraceTarget } from "@mayotray/pipeline";
import { createN8nCodec } from "@mayotray/pipeline/n8n";
import { context, digest, json, preview, requireInput, wasm, type Options, type Report } from "./contract.js";

export function n8n(workflow: unknown, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "audit", "n8n supports inspect and audit only");
  const { definition, losses } = createN8nCodec().import(workflow, { partial: !!args.partial });
  const kit = createPipeline({ wasm: wasm(pipelineWasmUrl) });
  const { state } = kit.apply({ ...kit.init({ ctx: context }), ctx: context, baseTx: "0",
    edits: [{ op: "setDefinition", definition }] });
  return { ...pipeline(state, args), losses: [...losses] };
}

function audit(state: Snapshot, findings: readonly Finding[]): Report {
  return { summary: `pipeline · tx ${state.tx}`, digest: digest(state), items: [...findings],
    counts: { findings: findings.length }, ...(findings.length && { severity: "error" }) };
}

export function pipeline(state: Snapshot, args: Options): Report {
  const kit = createPipeline({ wasm: wasm(pipelineWasmUrl) });
  if (args.verb === "inspect") {
    const { tx, nodes, edges, runs, activeRuns } = kit.inspect({ state });
    const items = state.definition?.nodes.map(({ id, kind }) => ({ id, kind })) ?? [];
    return { summary: `pipeline · tx ${tx}`, digest: digest(state), items, counts: { nodes, edges, runs, activeRuns } };
  }
  if (args.verb === "preview") {
    const input = json(args.set!);
    const edits = Object.keys(input).length === 1 && Array.isArray(input.edits) ? input.edits : [input as Edit];
    const candidate = kit.preview({ state, ctx: context, edits });
    const { commands, trace, diff } = candidate;
    return preview(state, diff, () => audit(candidate.state, candidate.audit), [
      ...commands.map(command => ({ command })), ...trace.map(event => ({ event })),
    ]);
  }
  if (args.verb === "audit") return audit(state, kit.audit({ state }));
  const target = args.target!;
  const base = { summary: `pipeline · ${args.verb} ${target}`, digest: digest(state) };
  if (args.verb === "trace") return { ...base, items: [...kit.trace({ state, target: target as TraceTarget })] };
  const { nodes, sinks, activeRuns } = kit.impact({ state, target: target as ImpactTarget });
  return { ...base, counts: { nodes: nodes.length, sinks: sinks.length, activeRuns: activeRuns.length }, items: [
    ...nodes.map(node => ({ node })), ...sinks.map(sink => ({ sink })), ...activeRuns.map(activeRun => ({ activeRun })),
  ] };
}
