# n8n workflow JSON

`@mayotray/pipeline/n8n` translates a bounded, single-record subset of n8n
workflow JSON to and from a `mayotray.pipeline` definition. It is an optional
browser-safe TypeScript adapter: no Wasm, n8n installation or network access
is needed for conversion.

```ts
import { createN8nCodec } from "@mayotray/pipeline/n8n";

const codec = createN8nCodec();
const { definition } = codec.import({
  name: "Submit order",
  nodes: [
    { id: "start", name: "Start", type: "n8n-nodes-base.manualTrigger",
      typeVersion: 1, position: [0, 0], parameters: {} },
    { id: "send", name: "Submit", type: "n8n-nodes-base.httpRequest",
      typeVersion: 4.2, position: [240, 0],
      parameters: { method: "POST", url: "https://example.invalid/orders" } },
  ],
  connections: { Start: { main: [[{ node: "Submit", type: "main", index: 0 }]] } },
});
const { workflow, losses } = codec.export(definition);
// workflow.connections.Start.main[0][0].node === "Submit"; losses.length === 0
```

Use `definition` in a `setDefinition` edit and audit it before starting a run.
Keep native snapshots, not workflow JSON, for Brain history and replay.

## Exchange profile

Connections use unique **names** in n8n, **ids** in the native DAG. The outer
`main` array selects the output; each target's `index` selects its input.
`versionCounter` defaults to 1. Layout defaults to `[0, 0]`, unnamed native
nodes use their id, and editor-only assignment/condition ids are regenerated.
Round trips preserve the supported model, not source JSON bytes or editor state.

| n8n node (export version) | Native interpretation |
| --- | --- |
| `manualTrigger` 1, `webhook` 2.1 | Trigger; static webhook `path` and `httpMethod` (default GET). No listener is registered. |
| `set` 3.4 | Manual `assignments.assignments` plus `includeOtherFields`. String, boolean and safe integer literals map to Link `text`, `bool` and `i64Decimal`. A direct selector in a string assignment copies a string field. |
| `if` 2.2 | One strict condition, outputs `true` and `default`. |
| `switch` 3.2 | Ordered `rules.values`, one strict condition per rule. First match wins. `outputKey` or the zero-based index labels each port; `options.fallbackOutput: "extra"` supplies `default`. |
| `noOp` 1 | Fan-out if connected downstream; otherwise a sink. |
| `merge` 3.2 | Append inputs map to a wait-all join with indexed incoming edges. |
| `wait` 1.1 | Time interval in seconds, minutes, hours or days, exactly representable as 0–31,536,000,000 whole milliseconds. |
| `httpRequest` 4.2 | Action with static HTTP(S) URL and method. No URL credentials, query, fragment, headers, body configuration or authentication. |
| `executeWorkflow` 1.2 | Synchronous call to a stored workflow accepting all data. A literal id or ID locator becomes action `workflow:<id>` / `execute`; no embedded workflow or dynamic lookup. |
| `mayotray.connector` 1 | Optional host-defined node with a named `target` and `method`. This is not a built-in n8n node. |

The only expression syntax is a direct `={{ $json.field }}` selector. No
expression is evaluated. Predicates compare it to a typed literal using
`equals`, `notEquals`, or numeric `lt`, `lte`, `gt`, `gte`. Fields must be
simple identifiers. Retry policies, templates, filters and Link values without
an exact literal representation cannot be exported in this profile.

**One run carries one logical record.** A join synchronizes incoming branches
and combines fields under the native pipeline rules; it does not append or
pair n8n item streams. This is a graph and command translation, not an n8n
execution emulator. Hosts supply trigger data, handle timers, and decide how
to authorize and implement every action.

## Refusals and partial conversion

Both directions are strict by default. `N8nError` reports `code`
(`InvalidRequest`, `Unsupported` or `LimitExceeded`), `location` and `detail`.
Pass `{ partial: true }` as the second argument **only for inspection**:
unsupported nodes become `action` stubs targeting `opaque` on import or
`mayotray.opaque` placeholders on export. `losses` reports `{ code, location,
detail }` per stub or discarded workflow metadata group. Node identities,
positions and connections survive; raw unsupported parameters do not. Broken
references, ambiguous identities, malformed topology, non-main connections
and budget violations still fail. Never dispatch an opaque command.

Supply plain JSON data: at most 128 nodes, 512 edges, 32 rules or assignments
per node, 24 levels of nesting, 50,000 values, and 1,048,576 UTF-16 code units
across keys and strings. Node ids match `[A-Za-z0-9_.-]{1,96}`. The host must
bound external bytes before parsing.

## Trust Boundary

The adapter does not execute JavaScript, poll, resolve credentials, call
workflows or send requests. Code, polling, credential configuration and unknown
node settings fail closed. Diagnostics never quote input values. Treat names,
ids, literal fields and target paths as public data; arbitrary secrets placed
in ordinary literals cannot be recognized reliably. Keep credentials outside
the workflow and enforce a host-side allowlist for destinations and methods.
