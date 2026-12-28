import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createDurablePipeline, createPipeline } from "@mayotray/pipeline";
import { createN8nCodec } from "@mayotray/pipeline/n8n";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const url = "https://example.invalid/tasks";
const definition = {
  name: "Dispatch", version: 1,
  nodes: [{ id: "start", kind: "trigger" }, { id: "send", kind: "action", method: "POST", target: url },
    { id: "done", kind: "sink" }],
  edges: [{ from: "start", to: "send" }, { from: "send", to: "done" }],
};
const startRun = { op: "startRun", runId: "order", atUtc: 1000, payload: [{ key: "label", value: { kind: "text", value: "Private" } }] };
const workflow = {
  name: "Dispatch",
  nodes: [
    { id: "start", name: "Start", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
    { id: "send", name: "Send", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [200, 0],
      parameters: { method: "POST", url } },
  ],
  connections: { Start: { main: [[{ node: "Send", type: "main", index: 0 }]] } },
};

export async function pipeline(run, save) {
  const wasm = compileBuild(loadPipelineWasm());
  const kit = createPipeline({ wasm });
  const host = createDurablePipeline({ wasm, store: {
    doc: "dispatch", actor: "cli", brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), requireBuild: true, sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "define", baseTx: "0", edits: [{ op: "setDefinition", definition }] });
  await host.apply({ requestId: "run", baseTx: "1", edits: [startRun] });
  const { state } = await host.snapshot();
  const start = await host.pin("0"), end = await host.pin();
  const file = save("dispatch.json", state);
  const proof = { members: [end], state: createLink(readFileSync(linkWasmUrl)).init() };
  const catalog = { branches: [], cuts: [{ name: "review", proof }], tags: [{ name: "approved", cut: "review" }] };
  const catalogDigest = createHash("sha256").update(canonical(catalog)).digest("hex");
  const history = save("dispatch.slice", { slice: await host.slice("0"), catalog });
  const pins = save("dispatch.pins", { start, end, catalogDigest });
  for (const verb of ["log", "verify", "replay"]) {
    run([verb, history, "--pins", pins], "");
  }
  run(["diff", history, `${start.tx}..${end.tx}`, "--pins", pins], "");
  const next = { ...startRun, runId: "second" };
  for (const [verb, ...flags] of [
    ["inspect", "--limit", "1"], ["audit"], ["trace", "--target", "run/order"],
    ["impact", "--target", "node/start"], ["preview", "--set", canonical(next)],
  ]) {
    const result = run([verb, file, ...flags], "");
    assert.equal(result.digest, end.stateDigest);
    for (const at of [end.tx, "cut:review", "tag:approved"]) {
      assert.deepEqual(run([verb, history, "--at", at, "--pins", pins, "--kind", "pipeline", ...flags], ""), result);
    }
    if (verb === "inspect") {
      assert.deepEqual(result.counts, { nodes: 3, edges: 2, runs: 1, activeRuns: 1, total: 3 });
      assert.equal(result.omitted, 2);
      assert.ok(!canonical(result).includes("Private") && !canonical(result).includes(url));
    } else if (verb === "preview") {
      const candidate = kit.preview({ state, ctx, edits: [next] });
      assert.equal(candidate.commands.length, 1);
      assert.deepEqual(result.items, [
        ...candidate.commands.map(command => ({ command })), ...candidate.trace.map(event => ({ event })),
      ]);
      assert.deepEqual(result.diff, candidate.diff);
      assert.deepEqual(result.audit.items, candidate.audit);
    } else if (verb === "trace") {
      assert.deepEqual(result.items, kit.trace({ state, target: "run/order" }));
    } else if (verb === "impact") {
      const { nodes, sinks, activeRuns } = kit.impact({ state, target: "node/start" });
      assert.deepEqual(result.items, [
        ...nodes.map(node => ({ node })), ...sinks.map(sink => ({ sink })), ...activeRuns.map(activeRun => ({ activeRun })),
      ]);
    }
  }
  assert.deepEqual(run(["trace", "-", "--target", "step/order/send"], state).items,
    kit.trace({ state, target: "step/order/send" }));
  const edits = [next, { op: "advance", runId: "second", result: { commandId: "second/send/1/action", ok: true, atUtc: 1500 } }];
  const batch = run(["preview", "-", "--set", canonical({ edits })], state);
  assert.equal(batch.items[0].command.commandId, "second/send/1/action");
  assert.equal(batch.items.at(-1).event.nodeId, "done");
  assert.equal(batch.digest, end.stateDigest);
  run(["preview", "-", "--set", '{"op":"unknown"}'], state, 2);
  run(["inspect", "-", "--partial"], state, 1);
  const cycle = { op: "setDefinition", definition: { ...definition, edges: [...definition.edges, { from: "send", to: "send" }] } };
  const initial = kit.init({ ctx }).state;
  const invalid = kit.preview({ state: initial, ctx, edits: [cycle] });
  assert.ok(invalid.audit.length > 0);
  assert.deepEqual(run(["preview", "-", "--set", canonical(cycle)], initial, 2).audit.items, invalid.audit);
  const skipped = run(["audit", "-", "--skip", "256"], invalid.state, 2);
  assert.equal(skipped.omitted, invalid.audit.length);
  const codec = createN8nCodec();
  const input = JSON.stringify(workflow);
  const json = save("dispatch.n8n.json", Buffer.from(input));
  const imported = kit.apply({ state: initial, ctx, baseTx: "0",
    edits: [{ op: "setDefinition", definition: codec.import(workflow).definition }] });
  const extra = { ...workflow, nodes: [workflow.nodes[0],
    { ...workflow.nodes[1], type: "n8n-nodes-base.code", typeVersion: 2, parameters: {} }] };
  const { losses } = codec.import(extra, { partial: true });
  assert.ok(losses.length > 0);
  for (const verb of ["inspect", "audit"]) {
    const expected = run([verb, "-"], imported.state);
    assert.deepEqual(run([verb, json], ""), expected);
    assert.deepEqual(run([verb, "-", "--kind", "n8n"], input), expected);
    run([verb, "-"], JSON.stringify(extra), 2);
    const result = run([verb, "-", "--partial"], JSON.stringify(extra), verb === "audit" ? 2 : 0);
    assert.equal(result.severity, verb === "audit" ? "error" : "warning");
    assert.deepEqual(result.losses, losses);
  }
  run(["inspect", "-", "--kind", "pipeline"], input, 1);
  run(["trace", "-", "--target", "run/order"], input, 1);
  run(["inspect", "-", "--partial"], { ...workflow, nodes: null }, 2);
  run(["inspect", "-"], input.replace('"nodes":', '"nodes":[],"nodes":'), 1);
}
