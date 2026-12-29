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

Review import `losses` even in strict mode. Use `definition` in a `setDefinition`
edit and audit it before starting a run.
Keep native snapshots, not workflow JSON, for Brain history and replay.

## Exchange profile

Import resolves connections by unique **name** or **id**, including a name
or hyphenated lowercase name followed by the matching UUID. A UUID embedded
in arbitrary text is not a match. Ambiguous labels and multiple source keys
for one node fail. Export uses names; the native DAG uses ids. The outer
`main` array selects the output; each target's `index` selects its input.
`versionCounter` defaults to 1. Layout defaults to `[0, 0]`, unnamed native
nodes use their id, and editor-only assignment/condition ids are regenerated.
An export without a workflow title or node ids gets `GeneratedIdentity`
losses. The importer assigns `Imported workflow` and collision-free local
ids in node order. A node without an id can only be referenced by its
original name; a generated id never repairs a broken connection.
Round trips preserve the supported model, not source JSON bytes or editor state.

`id`, `description`, `notes`, `active`, `settings`, `meta`, `pinData`,
`versionId`, `tags`, `staticData` and `triggerCount` describe the external
workflow, not its native execution. The importer reports discarded metadata
by location without copying the values. It never activates a workflow,
loads pinned records or restores external state. Supported settings include
`executionOrder: "v1"` and host-managed timezone, retention, concurrency,
timeout and retry settings. Unknown settings and configured error workflows
are unsupported.

| n8n node (export version) | Native interpretation |
| --- | --- |
| `manualTrigger` 1, `webhook` 2.1 | Trigger; static webhook `path` and `httpMethod` (default GET). No listener is registered. |
| `respondToWebhook` (import only) | Terminal response capture becomes a sink. The host owns status, timing and transmission. No custom response body. |
| `set` 3.4 | Manual `assignments.assignments` plus `includeOtherFields`. String, boolean and safe integer literals map to Link `text`, `bool` and `i64Decimal`. A direct selector in a string assignment copies a string field. |
| `if` 2.2 | One strict condition, outputs `true` and `default`. |
| `switch` 3.2 | Ordered `rules.values`, one strict condition per rule. First match wins. `outputKey` or the zero-based index labels each port; `options.fallbackOutput: "extra"` supplies `default`. |
| `noOp` 1 | Fan-out if connected downstream; otherwise a sink. |
| `merge` 3.2 | Append inputs map to a wait-all join with indexed incoming edges. |
| `wait` 1.1 | Time interval in seconds, minutes, hours or days, exactly representable as 0–31,536,000,000 whole milliseconds. |
| `httpRequest` 4.2 | Action with static HTTP(S) URL and method. No URL credentials, query, fragment, headers or body configuration. Credential references are handled separately below. |
| `executeWorkflow` 1.2 | Synchronous call to a stored workflow accepting all data. A literal id or ID locator becomes action `workflow:<id>` / `execute`; no embedded workflow or dynamic lookup. |
| `mayotray.connector` 1 | Optional host-defined node with a named `target` and `method`. This is not a built-in n8n node. |

The only expression syntax is a direct `={{ $json.field }}` selector. No
expression is evaluated. Predicates compare it to a typed literal using
`equals`, `notEquals`, or numeric `lt`, `lte`, `gt`, `gte`. Fields must be
simple identifiers. Retry policies, templates, filters and Link values without
an exact literal representation cannot be exported in this profile.

On import, `retryOnFail` on an action or delay maps `maxTries` (2–5,
default 3) and `waitBetweenTries` (0–5000 ms, default 1000) to native
attempts and backoff. `RetryTiming` warns when native linear backoff differs
from a fixed interval. `onError: "continueErrorOutput"` routes `main[1]`
to `error` after exhaustion; `main[0]` remains `main`. The error path receives
the original input, not an external error object. `stopWorkflow` is the
default. `continueRegularOutput`, legacy `continueOnFail`, `alwaysOutputData`
and `executeOnce` report host obligations instead of adding invented records
or suppressing failures. Disabled nodes cannot be silently re-enabled.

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
positions and connections survive; raw unsupported parameters do not.

Some UUID-keyed workflows reference generated error handlers absent from
their node list. Strict import rejects these. For inspection only, an
otherwise unresolved `error-handler-<source UUID>` (optionally followed by
`-` and eight lowercase hex digits), alone on its output and targeting
input 0, gets an `UnresolvedErrorHandler` loss and an unbound endpoint.
Its source also becomes opaque. This preserves the recorded reference, not
a recovered execution path or a self-loop. These endpoints count toward
the node budget. Other broken references, ambiguous identities, malformed
topology, non-main connections and budget violations still fail.
Never dispatch an opaque command.

Supply plain JSON data: at most 128 nodes, 512 edges, 32 rules or assignments
per node, 24 levels of nesting, 50,000 values, and 1,048,576 UTF-16 code units
across keys and strings. Node ids match `[A-Za-z0-9_.-]{1,96}`. The host must
bound external bytes before parsing.

## Trust Boundary

The adapter does not execute JavaScript, poll, resolve credentials, call
workflows or send requests. Credential slots may contain an `{ id, name }`
reference or `{ kind: "secret_ref", key, scope }`. Neither form is copied to
native data or exported. A `CredentialRequired` loss identifies the node;
bind an authorized host handle before dispatch. Generic and predefined HTTP
authentication selectors must match a supplied slot. Inline credential
material, code, polling and unknown node settings fail closed. Diagnostics
never quote credential values. Treat names,
ids, literal fields and target paths as public data; arbitrary secrets placed
in ordinary literals cannot be recognized reliably. Keep credentials outside
the workflow and enforce a host-side allowlist for destinations and methods.
