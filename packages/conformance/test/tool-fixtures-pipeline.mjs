import { createHash } from "node:crypto";
import { canonical } from "@mayotray/host";
import { createPipeline } from "@mayotray/pipeline";
import { createN8nCodec } from "@mayotray/pipeline/n8n";
import { loadPipelineWasm } from "@mayotray/pipeline/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const workflow = {
  name: "Dispatch",
  nodes: [
    { id: "start", name: "Start", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
    { id: "send", name: "Send", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [200, 0],
      parameters: { method: "POST", url: "https://example.invalid/tasks" } },
  ],
  connections: { Start: { main: [[{ node: "Send", type: "main", index: 0 }]] } },
};
export const unsupported = { ...workflow, nodes: [workflow.nodes[0],
  { ...workflow.nodes[1], type: "n8n-nodes-base.code", typeVersion: 2, parameters: {} }] };
const start = { op: "startRun", runId: "order", atUtc: 1000,
  payload: [{ key: "amount", value: { kind: "i64Decimal", value: "9223372036854775807" } }] };
const ref = (kind, data) => `${kind}:sha256:${createHash("sha256").update(data).digest("hex")}`;
const page = { limit: 1, skip: 0 };
const request = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, ...page, ...fields });
const measure = (items, { limit, skip }, key = "rows") => {
  const rows = items.slice(skip, skip + limit);
  return { [key]: rows, total: items.length, omitted: items.length - rows.length };
};
const audit = (tx, findings, input) => ({ tx, clean: !findings.length, ...measure(findings, input, "findings") });

let cached;
function setup() {
  if (cached) return cached;
  const sdk = createPipeline({ wasm: loadPipelineWasm() });
  const codec = createN8nCodec();
  const define = { op: "setDefinition", definition: codec.import(workflow).definition };
  const stub = { op: "setDefinition", definition: codec.import(unsupported, { partial: true }).definition };
  const apply = (state, edit) => sdk.apply({ state, baseTx: state.tx, ctx, edits: [edit] }).state;
  const initial = sdk.init({ ctx }).state;
  const defined = apply(initial, define);
  const pending = apply(defined, start);
  const advance = { op: "advance", runId: start.runId,
    result: { commandId: pending.runs[0].commands[0].commandId, atUtc: 2000, ok: true, output: start.payload } };
  return cached = { sdk, codec, initial, define, defined, stub, pending, advance, completed: apply(pending, advance) };
}

export const fixtures = {
  "mayotray.pipeline.inspect": () => {
    const { sdk, initial, pending, completed } = setup();
    return [initial, pending, completed].map(state => {
      const input = request(state);
      const rows = state.definition?.nodes.map(({ id, kind }) => ({ id, kind })) ?? [];
      return { input, output: { ...sdk.inspect({ state }), ...measure(rows, input) } };
    });
  },
  "mayotray.pipeline.audit": () => {
    const { sdk, pending, initial, stub } = setup();
    const invalid = sdk.apply({ state: initial, baseTx: initial.tx, ctx, edits: [stub] }).state;
    return [pending, invalid].map(state => {
      const input = request(state);
      return { input, output: audit(state.tx, sdk.audit({ state }), input) };
    });
  },
  "mayotray.pipeline.trace": () => {
    const { sdk, completed: state } = setup();
    return [`run/${start.runId}`, `step/${start.runId}/send`].map(target => {
      const input = request(state, { target });
      return { input, output: { tx: state.tx, target, ...measure(sdk.trace({ state, target }), input, "events") } };
    });
  },
  "mayotray.pipeline.impact": () => {
    const { sdk, pending: state } = setup();
    return ["node/start", "field/amount"].map(target => {
      const input = request(state, { target });
      const { nodes, sinks, activeRuns } = sdk.impact({ state, target });
      const rows = [
        ...nodes.map(node => ({ node })), ...sinks.map(sink => ({ sink })), ...activeRuns.map(activeRun => ({ activeRun })),
      ];
      return { input, output: { tx: state.tx, target, ...measure(rows, input) } };
    });
  },
  "mayotray.pipeline.preview": () => {
    const { sdk, initial, define, defined, stub, pending, advance } = setup();
    return [[initial, define], [initial, stub], [defined, start], [pending, advance]].map(([state, edit]) => {
      const input = request(state, { ctx, edits: [edit] });
      const { diff, commands, trace, audit: findings } = sdk.preview({ state, ctx, edits: input.edits });
      const rows = [...commands.map(command => ({ command })), ...trace.map(event => ({ event }))];
      return { input, output: { tx: diff.tx, diff, audit: audit(diff.tx, findings, input), ...measure(rows, input) } };
    });
  },
  "mayotray.pipeline.n8n.importN8n": () => {
    const { codec } = setup();
    return [[workflow, {}], [unsupported, { partial: true }]].map(([source, options]) => {
      const input = { workflowRef: ref("workflow", JSON.stringify(source)), ...options, ...page };
      const { definition, losses } = codec.import(source, options);
      return { input, output: { definitionRef: ref("definition", canonical(definition)), ...measure(losses, input, "losses") } };
    });
  },
  "mayotray.pipeline.n8n.exportN8n": () => {
    const { codec, define, stub } = setup();
    return [[define, {}], [stub, { partial: true }]].map(([{ definition }, options]) => {
      const input = { definitionRef: ref("definition", canonical(definition)), ...options, ...page };
      const { workflow, losses } = codec.export(definition, options);
      return { input, output: { workflowRef: ref("workflow", JSON.stringify(workflow)), ...measure(losses, input, "losses") } };
    });
  },
};
