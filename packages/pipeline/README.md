# @mayotray/pipeline

A deterministic DAG step machine. Unlike `mayotray.workflow`, which tracks an entity's lifecycle and approval quorums, this primitive routes data between nodes. It never calls an endpoint, reads a clock or sleeps. A host supplies trigger data, chooses the order of completed commands and records that order for replay.

## Install

```sh
pnpm add @mayotray/pipeline
# or
npm install @mayotray/pipeline
```

## Run an order through a timer and a host action

```ts
import { createPipeline, type Definition, type Edit } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";

const kit = createPipeline({ wasm: loadPipelineWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const definition: Definition = {
  name: "Orders", version: 1,
  nodes: [
    { id: "start", kind: "trigger" },
    { id: "wait", kind: "delay", delayMs: 500 },
    { id: "notify", kind: "action", target: "orders", method: "notify",
      retry: { maxAttempts: 3, backoffMs: 1000 } },
    { id: "receipt", kind: "sink" },
  ],
  edges: [
    { from: "start", to: "wait" }, { from: "wait", to: "notify" },
    { from: "notify", to: "receipt" },
  ],
};
const { state } = kit.apply({
  ...kit.init({ ctx }), ctx, baseTx: "0", edits: [{ op: "setDefinition", definition }],
});
if (kit.audit({ state }).length) throw new Error("review the DAG");
const runId = "order-42";
const edits: Edit[] = [
  { op: "startRun", runId, atUtc: 1000, payload: [{ key: "order", value: { kind: "text", value: "42" } }] },
  { op: "advance", runId, result: { commandId: "order-42/wait/1/delay", atUtc: 1500, ok: true } },
  { op: "advance", runId, result: { commandId: "order-42/notify/1/action", atUtc: 1520, ok: true,
    output: [{ key: "accepted", value: { kind: "bool", value: true } }] } },
];
const plan = kit.preview({ state, ctx, edits });
console.log(plan.commands, plan.trace, plan.audit); // two commands, no findings; state is unchanged
const committed = kit.apply({ state, ctx, baseTx: state.tx, edits });
console.log(kit.trace({ state: committed.state, target: "step/order-42/notify" }));
```

In production use `startRun({ state, baseTx, ctx, runId, payload, atUtc })`, then `advance({ state, baseTx, ctx, runId, result })`. Each returns `{ state, diff, commands, runStatus }`. Dispatch **only newly issued commands**, after commit. The run retains its complete pending set in `commands`; trace events retain all issued commands. `preview` accepts an ordered list of edits including synthetic responses and never dispatches anything.

## Routing contract

- One definition per snapshot. Drafts can be replaced by a higher version before the first run. Once started, the definition is pinned; create a new document for a new version. Draft audit reports cycles (Tarjan components), disconnected nodes, missing ports, ambiguous fan-in, unbound actions and invalid retry bounds. Findings prevent execution. Run audit reports blocked paths, dead letters and stuck runs.
- A payload is a list of unique `{ key, value }` fields. Values preserve Link `blank`, `text`, `bool`, `floatBits`, `i64Decimal` and `errorCode` tags. Errors block the path, not just the offending field. Text `"#DIV/0!"` remains text. No coercion, float arithmetic or expression evaluation occurs.
- `transform` evaluates all filter `rules` against the input, then maps `source` or a literal `value` to each `key`. Missing fields are blank. Optional `prefix`/`suffix` require text. `keepInput` defaults to false. `branch` chooses the first matching rule's `port`, otherwise `default`. Rules use `{ field, op, value, port }`; `eq`/`ne` compare exact tags and values; `lt`/`lte`/`gt`/`gte` compare exact signed `i64Decimal`s. Ordinary edges use `main`.
- `fan_out` sends the same record to each successor. `join` mode `all` waits for all selected parents; higher edge `input` then later definition edge wins collisions. Mode `first` freezes the first available input; ties use ascending input then edge order. Other parallel commands still need completion. `sink` captures the record without I/O.
- `atUtc` and `wakeAtUtc` are nonnegative safe integer UTC milliseconds. Completions cannot go backwards or wake a timer early. `action` replaces its input with `result.output`; timers preserve it. For a failure send `ok: false` and a nonempty `error`. Each retry schedules an explicit timer at `atUtc + backoffMs × failedAttempt`. At exhaustion the original input follows `fallbackPort` if configured and the dead letter remains auditable.
- `inspect` returns counts. `trace` accepts `run/<id>` or `step/<run>/<node>`. `impact` accepts `node/<id>` or `field/<triggerKey>`; it follows downstream dependencies through projections and reports terminal nodes and affected active runs. A change to a predicate or an opaque host action can affect every output of that node. This is dependency analysis, not a prediction of external results.

The engine bounds definitions to 128 nodes and 512 edges; identifiers use `[A-Za-z0-9_.-]{1,96}`. Maximums: 64 runs, 64 fields and 16 KiB per payload, 32 rules or mappings per node, 8 attempts, 365 days per delay or backoff unit, 256 edits per request or results per run, 2 MiB canonical snapshot. Budget or validation failures leave the input untouched.

## History, tools and n8n

`createPipelineKit({ wasm })` provides sparse rows. `createDurablePipeline({ wasm, store })` accepts the public `@mayotray/host` storage, archive, resolver and verification options, including `requireBuild: true` with `compileBuild(bytes)` evidence. Use the host's journaled `apply` for edits and `reexecute(slice, bounds)` for detached replay. Bind the immutable revision first, then feed `diff.changedInputs` and `diff.recomputedDependents` to Link. Keep observation cursors, Cuts and publication Uses outside the snapshot.

Use `createN8nCodec().import(workflow)` or `.export(definition)` from `@mayotray/pipeline/n8n` at the boundary. Unsupported behavior fails closed. Review `losses` even on strict imports: metadata, retry timing and host responsibilities such as credential binding are reported separately from the native definition. `{ partial: true }` also allows opaque stubs for inspection, not runnable approximations. See the [supported subset](n8n/README.md). Journal only native data. Browser callers supply bytes or a compiled module; `/node` is optional. Static catalogs are `@mayotray/pipeline/tools.json` and `@mayotray/pipeline/n8n/tools.json`. The offline `@mayotray/cli` supports `inspect`, `audit`, `trace`, `impact`, `preview`, and `--at` for native history; use `mayotray audit orders.n8n.json --partial --json` to review external data.

Once `v0.1.0` is published, install the Blood source with:

```sh
blood pkg add --path blood/mayotray_pipeline --name mayotray.pipeline github:mayotray/mayotray@v0.1.0
```

## Trust Boundary

The zero-import guest checks graph structure, typed inputs, result ordering, timers and deterministic replay against the recorded facts. It cannot authenticate those facts or guarantee exactly-once effects. The host owns authorization, target allowlists, secrets, clock evidence, transport, durable storage, trusted build and commit pins, and outbox deduplication. Scope `idempotencyKey` to a trusted document and execution namespace and never dispatch speculative or replayed plans. A retry is a distinct attempt: use a stable business key as well when an external service may have completed a timed-out request.
