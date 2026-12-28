import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, defineTool, Harness, MemoryStorage, ToolTask } from "@earendil-works/pi-durable";
import type { TaskGraph, TaskId } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { Approval } from "./approval.js";
import { DecoupledJudge } from "./decoupled-judge.js";
import type { VerifiedBoard } from "./decoupled-judge.js";
import { EnvelopeAndInspection } from "./envelope-and-inspection.js";
import { assistantText, createInspectionSink } from "./inspection.js";
import { openInstruments } from "./instruments.js";
import { MayotrayInstruments } from "./mayotray-instruments.js";
import { boardProvider } from "./mock-provider.js";
import type { BoardScript } from "./mock-provider.js";

const boardFormat = defineTool({
  name: "board_format", description: "Look up the board's filing format (local example utility).",
  parameters: obj({}), replay: "safe",
  execute: async () => ({ output: [{ type: "text", text: "Use Markdown." }] }),
});

export async function runScenario(allow = true) {
  const result = await runBoard(allow);
  assert.equal(Boolean(result.report.release), allow);
  return result;
}

export async function runBoard(allow: boolean, script?: BoardScript) {
  const store = await openInstruments();
  const sink = createInspectionSink();
  let accepted: VerifiedBoard | undefined;
  let released: VerifiedBoard | undefined;
  const registry = createRegistry();
  registry.install(MayotrayInstruments(store));
  registry.install(EnvelopeAndInspection(store, sink, () => {
    released = accepted;
    accepted = undefined;
    return released !== undefined;
  }, boardFormat));
  registry.install(DecoupledJudge(store, sink, verified => { accepted = verified; }));

  const { models, model, requests, remaining } = boardProvider(script);
  const errors: unknown[] = [];
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, now: () => 1796083200000,
    settings: { toolExecution: "sequential" },
    onReport: error => { errors.push(error); },
  }, context);
  const timer = new AbortController();
  try {
    const root = await harness.root(context, {
      agent: { model: { provider: model.provider, modelId: model.id }, maxTurns: 6 },
    });
    const parked = Promise.withResolvers<{ task: TaskId; key: string }>();
    const observe = ({ tasks }: TaskGraph) => {
      for (const task of Object.values(tasks)) {
        if (task.kind !== ToolTask.definition.name || task.state.status !== "sleeping") continue;
        const signal = task.state.signals?.find(key => key.signal === Approval.name);
        if (signal) parked.resolve({ task: task.id, key: signal.key });
      }
    };
    const graph = await harness.observeTaskGraph({
      advance: call => { if (call.kind === "value") observe(call.value); },
      end: end => parked.reject(new Error(`Task graph ended: ${end.kind}`)),
    }, context);
    observe(graph.value);
    try {
      const submitted = await root.submit({
        type: "input", requestId: "board-close", content: "Prepare the board's two-period close and request board release.",
      }, context);
      const finished = submitted.wait(context);
      const timeout = delay(10_000, undefined, { signal: timer.signal }).then(() => {
        throw new Error("Timed out waiting for the board proof");
      });
      const approval = await Promise.race([parked.promise, finished, timeout]);
      assert("task" in approval, `Run ended before approval: ${JSON.stringify({ approval, errors, ...sink.snapshot() })}`);
      const uses = await store.useCount();
      assert.equal(uses, 0);
      assert(!Boolean(released));
      sink.fact("control.sleeping", { key: approval.key, uses });
      sink.fact("control.decision", { key: approval.key, allow });
      const result = await harness.signal(approval.task, Approval, approval.key, { allow }, context);
      assert.equal(result, "delivered");
      const settled = await Promise.race([finished, timeout]);
      assert(settled.type === "input" && settled.status === "done", JSON.stringify(settled));
      const answer = await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context);
      const message = answer?.model?.[0];
      assert(message?.role === "assistant");
      assert.equal(remaining(), 0);
      assert.deepEqual(errors, []);
      const inspection = sink.snapshot();
      const report = {
        scenario: "mayotray.pi-durable-inspection/1",
        modelResponses: requests.length,
        finalNarrative: assistantText(message),
        release: released ? {
          cut: released.cut.name, proofDigest: released.cut.manifest.proofDigest,
          useId: released.publication.id, sheet: released.slice.end, replay: released.replay.grade,
        } : null,
      };
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      const artifacts = {
        "instrument-infra.json": json(inspection.groundTruth),
        "model-narrative.json": json(inspection.narrative),
        ...(released ? {
          "board.md": released.markdown,
          "cut.json": json(released.cut),
          "sheet-slice.json": json(released.slice),
          "use.json": json(released.publication),
        } : {}),
      };
      return { report, artifacts, inspection, requests, uses: await store.useCount() };
    } finally {
      graph.detach();
    }
  } finally {
    timer.abort();
    await harness.close(context);
  }
}
