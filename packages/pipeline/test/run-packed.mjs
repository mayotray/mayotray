import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createDurablePipeline, pipelineWasmUrl } from "@mayotray/pipeline";
import { createN8nCodec } from "@mayotray/pipeline/n8n";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function runPacked(bytes) {
  const codec = createN8nCodec();
  const imported = codec.import({
    name: "Manual run",
    nodes: [
      { id: "start", name: "Start", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
      { id: "done", name: "Done", type: "n8n-nodes-base.noOp", typeVersion: 1, position: [200, 0], parameters: {} },
    ],
    connections: { Start: { main: [[{ node: "Done", type: "main", index: 0 }]] } },
  });
  const exported = codec.export(imported.definition);
  const roundTrip = codec.import(exported.workflow);
  check(!imported.losses.length && !exported.losses.length && !roundTrip.losses.length &&
    roundTrip.definition.nodes.length === 2 && roundTrip.definition.edges.length === 1, "Lossy n8n round trip");

  const wasm = compileBuild(bytes.pipeline);
  const link = createLink(bytes.link);
  const storage = new MemoryStorage();
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const store = {
    storage, doc: "orders", actor: "dispatcher", requireBuild: true, brain: createWasmBrainPort(new WebAssembly.Module(bytes.brain)),
    authorize: () => true, sampleContext: () => ctx,
    sampleRecordedAtMs: () => ctx.clockMs,
  };
  const pipeline = createDurablePipeline({ wasm, store });
  await pipeline.create({ requestId: "init" });
  const start = await pipeline.pin();
  const definition = {
    name: "Dispatch", version: 1,
    nodes: [
      { id: "start", kind: "trigger" },
      { id: "pack", kind: "action", target: "warehouse", method: "POST" },
      { id: "done", kind: "sink" },
    ],
    edges: [{ from: "start", to: "pack" }, { from: "pack", to: "done" }],
  };
  const value = link.validateScalar({ kind: "i64Decimal", value: "9223372036854775807" });
  const payload = [{ key: "order", value }];
  const edits = [{ op: "setDefinition", definition }, { op: "startRun", runId: "job", atUtc: 123, payload }];
  const preview = await pipeline.preview({ ctx, edits });
  const [command] = preview.commands;
  check(preview.commands.length === 1 && command.commandId === "job/pack/1/action" &&
    canonical(command.payload) === canonical(payload), "Missing or altered host command");
  await pipeline.apply({ requestId: "start", baseTx: "0", edits });
  const waiting = await pipeline.snapshot();
  check(canonical(waiting.state) === canonical(preview.state), "Preview drift");
  const finish = {
    requestId: "finish", baseTx: "1", edits: [{
      op: "advance", runId: "job", result: { commandId: command.commandId, ok: true, output: payload, atUtc: 124 },
    }],
  };
  const receipt = await pipeline.apply(finish);
  check(receipt === await pipeline.apply(finish), "Receipt mismatch");
  const snapshot = await pipeline.snapshot();
  const trace = await pipeline.trace({ target: "run/job" });
  check(snapshot.state.runs[0].status === "completed" && trace.length > preview.trace.length, "Incomplete trace");
  const changes = (await pipeline.changesSince({ tx: "1" })).changes.flatMap(({ diff }) =>
    [...diff.changedInputs, ...diff.recomputedDependents]);
  check(changes.length, "No Link changes");
  const registry = link.add(link.init(), {
    id: "shipment", source: { doc: store.doc, element: changes[0].element },
    target: { doc: "shipping", element: { named: { namespace: "orders", key: "dispatch" } } },
    transform: "identity", enabled: true, mode: "push",
  });
  const plan = link.plan({ state: registry, sourceDoc: store.doc, sourceRev: snapshot.revision, changes });
  check(plan.deliveries.length === 1, "Expected one Link delivery");
  const end = await pipeline.pin();
  const slice = await pipeline.slice(start.tx, end.tx, end);
  const detached = createDurablePipeline({ wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false } });
  const replay = await detached.reexecute(slice, { start, end });
  check(canonical(replay) === canonical({ grade: "re-execute", ...snapshot }), "Detached replay mismatch");
  return canonical({
    imported, exported, roundTrip, preview, receipt, snapshot, trace, plan, slice, replay,
    storage: new TextDecoder().decode(storage.exportBytes()),
  });
}

if (import.meta.main) {
  const { default: assert } = await import("node:assert/strict");
  const { readFileSync } = await import("node:fs");
  const { loadLinkWasm } = await import("@mayotray/link/node");
  const { loadPipelineWasm } = await import("@mayotray/pipeline/node");
  const pipeline = loadPipelineWasm();
  assert.equal(import.meta.resolve("@mayotray/pipeline/wasm/mayotray_pipeline.wasm"), pipelineWasmUrl.href);
  assert.deepEqual(pipeline, readFileSync(pipelineWasmUrl));
  const module = new WebAssembly.Module(pipeline);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  process.stdout.write(await runPacked({ pipeline, link: loadLinkWasm(), brain: readFileSync("brain.wasm") }));
}
