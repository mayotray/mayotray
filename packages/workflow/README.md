# @mayotray/workflow

Headless finite-state machines, approval quorums and UTC service deadlines. One document owns an immutable blueprint and a set of individually keyed instances. The same pure Blood engine runs in a browser, Node or Bun. The only runtime package dependency is `@mayotray/host`.

**Role:** Workflow is a primitive (`kind: "primitive"` in the MIT npm package manifest) for deterministic transitions over a supplied approval and timing policy.

## Install

```sh
pnpm add @mayotray/workflow
# or
npm install @mayotray/workflow
```

## Approve a purchase

```ts
import { createWorkflow, selectWorkflow, workflowRef, WorkflowError, type Blueprint } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";

const kit = createWorkflow({ wasm: loadWorkflowWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const blueprint: Blueprint = {
  id: "purchases",
  states: [
    { id: "review", kind: "initial", sla: {
      durationMs: 7_200_000, warningMs: 3_600_000, escalationTargets: ["ops"],
      window: { weekdays: ["mo", "tu", "we", "th", "fr"], startMinute: 540, endMinute: 1020 },
    } },
    { id: "released", kind: "terminal" },
    { id: "void", kind: "cancelled" },
  ],
  transitions: [
    { id: "release", from: "review", to: "released", required: ["invoice"],
      guards: [{ field: "cents", op: "gte", value: { kind: "integer", value: 100_000 } }],
      quorum: { k: 2, actors: ["director"], roles: ["finance", "legal"], distinctFromRequester: true } },
    { id: "cancel", from: "review", to: "void" },
  ],
};
const friday = Date.parse("2026-03-06T16:00:00Z");
const monday = Date.parse("2026-03-09T10:00:00Z");
const id = "PO-17";
const initial = kit.init({ ctx, blueprint });
const { state } = kit.apply({ ...initial, baseTx: "0", ctx, edits: [
  { op: "start", id, requester: "buyer", atUtc: friday },
] });
console.log(kit.checkSlas({ state, atUtc: monday })); // breached: Fri 16–17 + Mon 09–10 UTC
const event = {
  actor: "buyer", atUtc: friday, key: "release-17", cause: "Invoice received", transition: "release",
  fields: [
    { name: "invoice", value: { kind: "string", value: "INV-17" } },
    { name: "cents", value: { kind: "integer", value: 125_000 } },
  ],
} as const;
try {
  kit.apply({ state, ctx, baseTx: "1", edits: [{ op: "advance", id, event: {
    ...event, approvals: [{ actor: "buyer", role: "finance", atUtc: friday }],
  } }] });
} catch (error) {
  if (!(error instanceof WorkflowError) || error.code !== "SelfApproval") throw error;
  console.log(error.details.actor); // buyer; no changes
}
const paid = kit.apply({ state, ctx, baseTx: "1", edits: [{ op: "advance", id, event: {
  ...event, approvals: [{ actor: "cfo", role: "finance", atUtc: friday }, { actor: "director", atUtc: monday }],
} }] });
console.log(selectWorkflow(paid.state, workflowRef("approval", id))); // { kind: "text", value: "approved" }
```

In a browser, import `workflowWasmUrl` from the root and pass `await (await fetch(workflowWasmUrl)).arrayBuffer()` or a compiled module. Bundlers can also resolve `@mayotray/workflow/wasm/workflow.wasm` directly. Only `/node` uses the filesystem.

## Exchange a blueprint with SCXML

`@mayotray/workflow/scxml` converts a flat [W3C SCXML 1.0](https://www.w3.org/TR/scxml/) chart to and from a `Blueprint`. The codec is synchronous, browser-safe and adds no dependencies. It does not execute scripts or import instance logs. Use the native workflow engine to run the chart:

```js
import { createWorkflow } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import { importScxml, exportScxml } from "@mayotray/workflow/scxml";

const { blueprint } = importScxml(`
  <scxml xmlns="http://www.w3.org/2005/07/scxml" version="1.0"
         name="orders" initial="open" datamodel="ecmascript">
    <state id="open">
      <transition event="ship" cond="_event.data.units &gt;= 1" target="shipped"/>
    </state>
    <final id="shipped"/>
  </scxml>`);
const kit = createWorkflow({ wasm: loadWorkflowWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const initial = kit.init({ ctx, blueprint });
const { state } = kit.apply({ ...initial, baseTx: "0", ctx, edits: [
  { op: "start", id: "order-1", requester: "buyer", atUtc: 0 },
  { op: "advance", id: "order-1", event: {
    key: "dispatch-1", transition: "ship", actor: "warehouse", cause: "Packed", atUtc: 1,
    fields: [{ name: "units", value: { kind: "integer", value: 3 } }],
  } },
] });
console.log(state.instances[0].state); // shipped
const { text, losses } = exportScxml(state.blueprint);
console.log(text, losses); // SCXML and []
```

- `name` maps to the blueprint ID (default `workflow`); `initial` defaults to the first state. Each `state` or `final` needs a workflow ID starting with a letter or `_`. Export groups transitions by source state, preserving order within each state. A `final` becomes `terminal`.
- Use a closed set of event names: send exactly the declared `event` strings. Each becomes a globally unique transition ID. Overlapping token prefixes (e.g. `pay` and `pay.now`), wildcards, multiple targets, eventless transitions, nested states and parallel execution are refused.
- `cond` supports `&&` over `_event.data.field` or `_event.data["field"]` comparisons: `===` with a string, boolean or safe integer, and `<`, `<=`, `>`, `>=` with safe integers. `!== undefined` maps to `required`. Without a declared data model the codec also accepts bare field names and `==` as typed equality. Export uses the ECMAScript model, quotes field keys and checks numeric types. Supply event data as an own-field record of unboxed scalars without inherited fields. No expression evaluator is used.
- Both directions throw `WorkflowInterchangeError` (a `HostError` with `code` and `details`) rather than silently discard policy. With `{ partial: true }`, import can omit `datamodel`, `onentry`, `onexit` and final `donedata` content. Export can omit SLAs and quorums and map cancellation to a plain final. **Review every `{ code, location, detail }` in `losses` before using a projection:** it may no longer require approval. Malformed inputs, unsupported conditions and invalid graphs still fail.
- XML is capped at 8 MiB of UTF-8, 32 levels, 16,384 elements and 32 attributes per element. DTDs, custom entities and foreign namespaces are refused. `@mayotray/workflow/scxml/tools.json` describes the host-facing text and blueprint handles with paged loss reports.

## Policy and evidence

- Exactly one `initial` state; all states must be reachable and have a path to `terminal` or `cancelled`. Those two kinds have no outgoing transitions or clocks. `intermediate` states and loops with exits are allowed. Reachability is structural, not a satisfiability proof for guard predicates.
- IDs use 1–96 letters (ASCII), digits, dots, underscores or hyphens. `required` tests presence, including `false` and zero. All guards must pass. `eq` compares exact typed values; `lt`, `lte`, `gt`, `gte` compare integers. Use safe integers, e.g. cents, never floats.
- A quorum seat is either an exact actor ID (omit `role` on that vote) or a role. Each seat and voter counts once. `distinctFromRequester` excludes both the original requester and the proposing actor. `QuorumMissing` includes `needed`, `missingActors` and `missingRoles` (remaining alternatives). **Authenticate actors and attest roles, times and evidence before submitting edits.** The engine enforces supplied policy; it does not resolve identities, verify credentials or send notifications.
- To collect votes over multiple transactions, set `staged: true` on the event, omit approvals, then submit `{ op: "approve", id, key: event.key, approval: { actor, role, atUtc } }` per vote. The proposal freezes guard evidence and blocks other edges until quorum. The last required vote changes state. An atomic `advance` without `staged` must satisfy the entire policy immediately.
- Each instance log retains the transition ID (resolves `from`/`to` in the immutable blueprint), actor, cause, fields, proposal time, votes and key. Reusing an identical key and payload on the current head is a domain no-op with an empty diff; changing the payload raises `KeyMismatch`. The host still advances a new transaction. Reuse a durable `requestId` for a byte-identical receipt instead. `validate` replays all logs, including pending votes.
- `workflowRef("state", id)` and `workflowRef("approval", id)` are Link named elements. `selectWorkflow` returns a text scalar for the state ID or last event's `pending`, `approved` or `not_required` status. Use `diff.recomputedDependents` for changed selectors; `diff.changedInputs` tracks per-instance logs. Link chooses deliveries; the caller maps scalars into doc, ledger, table or facts edits.

## Time and history

`atUtc` is a nonnegative integer Unix millisecond timestamp through year 9999. Events and votes must be chronological within an instance. `checkSlas` examines current states, not past projections; read an earlier revision for historical checks. It returns elapsed working milliseconds, absolute `deadlineUtc`, configured targets and `on_track`, `warning` or `breached` at inclusive thresholds. `warningMs` is elapsed time, not time remaining. Without a window every millisecond counts. A window repeats on the selected **UTC** weekdays, start inclusive and end exclusive (minutes 0–1440), without local DST or holidays. Duration is 1 ms through 366 days of counted time.

```ts
import { compileBuild, createDurableWorkflow, type WorkflowStoreOptions } from "@mayotray/workflow";

async function record(store: WorkflowStoreOptions) {
  const workflow = createDurableWorkflow({
    wasm: compileBuild(loadWorkflowWasm()), blueprint, store: { ...store, requireBuild: true },
  });
  await workflow.create({ requestId: "create" });
  const start = await workflow.pin();
  await workflow.apply({ requestId: "open", baseTx: "0", edits: [
    { op: "start", id, requester: "buyer", atUtc: friday },
  ] });
  await workflow.checkSlas(monday);
  await workflow.revertTo({ requestId: "undo", baseTx: "1", tx: "0" });
  const end = await workflow.pin();
  const slice = await workflow.slice("0", end.tx, end);
  return workflow.reexecute(slice, { start, end });
}
```

Supply a Brain port, storage adapter, document, actor, authorization and explicit context sampler in `store`. The wrapper forwards `archive`, `resolveKit` and `requireBuild`; use `compileBuild` for measured modules. `snapshot({ at })`, `changesSince`, `fork`, `revertTo`, `pin` and detached `reexecute` use the host's standard history semantics. Reverting creates a new revision; old evidence remains in retained history.

Limits: 256 states, 1,024 edges, instances, events per instance or edits per batch, 64 fields, guards or seats per transition, 2 MiB snapshot. MIT licensed.

## Tool descriptors

Load `@mayotray/workflow/tools.json` for standalone JSON Schemas without executing
the SDK, loading WebAssembly, or installing a transport dependency. A host
supplies the snapshot or resolves the document, revision/Cut/Tag and proof
reference under its history policy. A resolved revision is independent of the
explicit `atUtc` used for SLA checks.

Use `validate` for structure and join validated instance logs to blueprint
transitions for trace evidence. Use `workflowRef` and `selectWorkflow` for state
and approval evidence, and `checkSlas` for deadlines, warnings and breaches.
`impact` matches current instances (a transition selector matches its source
state, not its guards), optionally comparing a candidate from detached `apply`.
`preview` returns that candidate's native `diff` and an `audit` of the resulting
state at the requested time. The audit checks all instances before paging; a
breach makes it unclean even if omitted from the page.

## Install the Blood library

From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_workflow --name mayotray.workflow github:mayotray/mayotray@v0.0.28-rev.1
blood pkg fetch && blood check
```

## Trust Boundary

Workflow checks guards, quorum, event order and SLA calculations against the supplied policy, identities and times. It does not authenticate voters, attest their roles or deliver escalations. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.
