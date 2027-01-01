import assert from "node:assert/strict";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurablePipeline } from "@mayotray/pipeline";
import type { Edit, HostCommand, StepResult } from "@mayotray/pipeline";
import { createN8nCodec } from "@mayotray/pipeline/n8n";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { cloudflare, piDurable, temporal } from "./adapters.js";
import type { Completion, Dispatch } from "./adapters.js";
import workflow from "./order.n8n.json" with { type: "json" };

const runId = "order-42";
const atUtc = Date.UTC(2026, 2, 1);
const ctx = { clockMs: String(atUtc), seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const startRun = {
  op: "startRun", runId, atUtc, payload: [{ key: "order", value: { kind: "text", value: "42" } }],
} satisfies Edit;
const advance = (result: StepResult): Edit => ({ op: "advance", runId, result });

function mockResult(command: HostCommand): StepResult {
  const { commandId, wakeAtUtc } = command;
  if (command.kind !== "action") return { commandId, ok: true, atUtc: wakeAtUtc };
  return { commandId, ok: true, atUtc: atUtc + 1_200, output: [{ key: "accepted", value: { kind: "bool", value: true } }] };
}

function mockDispatcher() {
  const effects: string[] = [];
  const send: Dispatch = async command => {
    effects.push(command.idempotencyKey);
    return mockResult(command);
  };
  return { effects, send };
}

export async function runScenario() {
  const { definition, losses } = createN8nCodec().import(workflow);
  assert.deepEqual(losses, []);
  const wasm = compileBuild(loadPipelineWasm());
  const brain = createBrain({ wasm: loadBrainWasm() });
  const doc = "orders";
  const open = (storage: MemoryStorage) => createDurablePipeline({
    wasm, store: {
      doc, actor: "operator", brain, storage, requireBuild: true, sampleContext: () => ctx,
      sampleRecordedAtMs: () => String(atUtc),
      authorize: request => request.doc === doc && request.actor === "operator",
    },
  });
  const storage = new MemoryStorage();
  const pipeline = open(storage);
  await pipeline.create({ requestId: "init" });
  const start = await pipeline.pin();
  await pipeline.apply({ requestId: "import", baseTx: start.tx, edits: [{ op: "setDefinition", definition }] });
  const { state } = await pipeline.read();
  const audit = pipeline.kit.audit({ state });
  assert.deepEqual(audit, []);
  const seed = storage.exportBytes();

  const edits: Edit[] = [startRun];
  for (const kind of ["delay", "action"]) {
    const preview = pipeline.kit.preview({ state, ctx, edits });
    const command = preview.commands.at(-1);
    assert.ok(command && command.kind === kind);
    edits.push(advance(mockResult(command)));
  }
  const preview = pipeline.kit.preview({ state, ctx, edits });
  assert.deepEqual(preview.audit, []);
  const plan = preview.commands;
  assert.deepEqual(plan.map(command => command.kind), ["delay", "action"]);
  const total = { key: "total", value: { kind: "errorCode", value: "#DIV/0!" } } as const;
  const blocked = pipeline.kit.preview({
    state, ctx, edits: [{ ...startRun, payload: [...startRun.payload, total] }],
  });
  assert.equal(blocked.state.runs[0]!.status, "blocked");
  assert.deepEqual(blocked.commands, []);
  assert.deepEqual(storage.exportBytes(), seed);
  const [delay, action] = plan;
  assert.ok(delay && action);
  assert.equal(delay.wakeAtUtc, atUtc + 1_000);
  assert.equal(action.target, "https://example.invalid/tasks");
  assert.equal(action.method, "POST");
  assert.deepEqual(action.payload, [...startRun.payload, { key: "tier", value: { kind: "text", value: "paid" } }]);

  async function execute(dispatch: Dispatch, redeliver = false) {
    let db = MemoryStorage.importBytes(seed);
    let host = open(db);
    await host.apply({ requestId: "start", baseTx: state.tx, edits: [startRun] });
    for (let index = 0; ; index++) {
      const { state: current } = await host.read();
      const pending = current.runs[0]!.commands;
      if (!pending.length) {
        assert.equal(index, plan.length);
        break;
      }
      assert.deepEqual(pending, [plan[index]]);
      let result = await dispatch(pending[0]!);
      if (redeliver) {
        db = MemoryStorage.importBytes(db.exportBytes());
        host = open(db);
        const outbox = (await host.read()).state.runs[0]!.commands;
        assert.deepEqual(outbox, pending);
        const recovered = await dispatch(outbox[0]!);
        assert.deepEqual(recovered, result);
        result = recovered;
      }
      await host.apply({ requestId: `advance-${current.tx}`, baseTx: current.tx, edits: [advance(result)] });
    }
    const final = await host.read();
    const run = final.state.runs[0]!;
    assert.equal(run.status, "completed");
    assert.deepEqual(run.commands, []);
    assert.deepEqual(run, preview.state.runs[0]);
    const end = await host.pin();
    const slice = await host.slice(start.tx, end.tx, end);
    const replay = await open(new MemoryStorage()).reexecute(slice, { start, end });
    assert.deepEqual(replay, { ...final, grade: "re-execute" });
    return { start, end, slice };
  }

  const steps = new Map<string, StepResult>();
  const sleeps = new Map<string, number>();
  const workflowEffects = mockDispatcher();
  const proof = await execute(cloudflare({
    async do(key, task) {
      if (!steps.has(key)) steps.set(key, await task());
      return steps.get(key)!;
    },
    async sleepUntil(key, when) {
      if (!sleeps.has(key)) sleeps.set(key, when.getTime());
      assert.equal(sleeps.get(key), when.getTime());
    },
  }, workflowEffects.send), true);
  assert.deepEqual([...sleeps], [[delay.idempotencyKey, delay.wakeAtUtc]]);
  assert.deepEqual([...steps.keys()], [action.idempotencyKey]);
  assert.deepEqual(workflowEffects.effects, [action.idempotencyKey]);

  const history: Completion[] = [];
  const timers: number[] = [];
  const activities = mockDispatcher();
  const worker = temporal(history, activities.send, async when => { timers.push(when); });
  assert.deepEqual(await execute(worker), proof);
  assert.deepEqual(timers, [delay.wakeAtUtc]);
  const unexpected = async () => assert.fail("Replay must not schedule Activities or timers");
  const restarted = temporal(structuredClone(history), unexpected, unexpected);
  assert.deepEqual(await execute(restarted), proof);
  assert.deepEqual(activities.effects, [action.idempotencyKey]);

  const receipts = new Map<string, Completion>();
  const outbox = mockDispatcher();
  const drain = piDurable(receipts, outbox.send);
  await assert.rejects(drain({ ...action, payload: [...action.payload, total] }),
    /Refused before dispatch: #DIV\/0!/);
  assert.equal(receipts.size, 0);
  assert.deepEqual(outbox.effects, []);
  assert.deepEqual(await execute(drain, true), proof);
  assert.deepEqual(outbox.effects, plan.map(command => command.idempotencyKey));

  const report = {
    scenario: "mayotray.pipeline-adapters/1", workflow: definition.name, losses, audit,
    preview: { plan, trace: preview.trace, audit: preview.audit, invalidInput: blocked.state.runs[0]!.status },
    cloudflare: { steps: [...steps.keys()], sleeps: [...sleeps] },
    temporal: { history, timers, restarted: true },
    piDurable: { refused: total.value, receipts: [...receipts.keys()] },
    replay: { grade: "re-execute", pin: proof.end },
  };
  return { report, proof };
}
