# @mayotray/config

A standalone MIT primitive for typed configuration, feature flags and shared
vocabularies. The same zero-import Blood engine runs in browsers, Node and Bun.
No environment variables, clocks, files or credentials are read by the engine.

Once v0.1.0 is published, install the SDK with `npm install @mayotray/config`
or use the Blood package directly:

```sh
blood pkg add --path blood/mayotray_config --name mayotray.config github:mayotray/mayotray@v0.1.0
```

## Set a guardrail and preview an override

```js
import { createConfig } from "@mayotray/config";
import { loadConfigWasm } from "@mayotray/config/node";

const config = createConfig({ wasm: loadConfigWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const key = "finance.min_margin_bps";
const margin = (layer, value, sealed = false) => ({
  op: "set", assignment: { layer, key, sealed, value: { kind: "decimal_bps", value } },
});
const { state } = config.apply({
  ...config.init({ ctx }), ctx, baseTx: "0",
  edits: [
    { op: "setKey", schema: { key, type: "decimal_bps", min: "0", max: "10000" } },
    margin("global", "1000"), margin("org", "2000", true),
    { op: "setKey", schema: { key: "billing.gateway", type: "secret_ref" } },
    { op: "set", assignment: { layer: "org", key: "billing.gateway",
      value: { kind: "secret_ref", key: "stripe_live_key", scope: "billing" } } },
    { op: "setKey", schema: { key: "sales.beta", type: "bool", flag: true } },
    { op: "set", assignment: { layer: "tray", key: "sales.beta", value: { kind: "bool", value: false } } },
    { op: "setEnum", vocabulary: { layer: "org", id: "org.Role", members: [
      { name: "Rep", status: "active" }, { name: "VP_Sales", status: "active" },
      { name: "CFO", status: "active" },
    ] } },
    { op: "setKey", schema: { key: "sales.approver", type: "enum_ref",
      enumId: "org.Role", allowedValues: ["VP_Sales", "CFO"] } },
    { op: "set", assignment: { key: "sales.approver", layer: "app",
      value: { kind: "enum_ref", enumId: "org.Role", member: "CFO" } } },
  ],
});
config.resolveEnumMember({ state, enumId: "org.Role", member: "CFO" }); // active, org
config.trace({ state, key }).effective; // 2000; org sealed it, overriding global
const edits = [margin("app", "500")];
config.impact({ state, edits }); // affected keys, conflicts, selectors
config.preview({ state, ctx, edits }); // no effective change; sealed_override
config.audit({ state }); // [] — the preview never wrote to state
config.exportValue({ state, selector: `key/${key}` }); // {kind:"i64Decimal",value:"2000"}
```

For browsers supply fetched bytes or a compiled module to the root export;
`configWasmUrl` points to the packaged `wasm/mayotray_config.wasm`. The
`@mayotray/config/tools.json` catalog is data, not an executor: a host resolves
the snapshot or pinned history source, invokes the named operation and pages
its results. The CLI accepts native state or `--at` a pinned revision, Cut or
Tag. For example, `mayotray trace config.json --target finance.min_margin_bps`.

## Resolution and changes

- `setLayers` replaces the ordered chain (default `global`, `org`, `tray`,
  `app`). Each `set` replaces one `(layer, key)` assignment; `unset` removes
  it. The last valid assignment wins until one sets `sealed: true`. An explicit
  `false` is a value, not a missing override. `trace` reports each layer,
  including absent, shadowed and blocked assignments.
- `setKey` and `setEnum` replace whole declarations. Keys share a namespace
  with enum IDs. An enum belongs to one layer, is visible across the chain
  and must have a dotted name. Replace its member list to deprecate or remove
  a symbol. `removeEnum` and `removeKey` require callers to repair dangling
  references in the same batch. Each row can be targeted only once per batch.
- `bool` optionally carries `flag: true` on the schema. `text` is a public
  string. `i64` and `decimal_bps` take canonical signed decimal strings, with
  optional inclusive `min` and `max`. `enum_ref` checks the enum ID and member
  against the vocabulary and optional `allowedValues` subset. A deprecated
  winning member yields a warning. Invalid schemas, unknown references,
  type/bound errors and sealed overrides prevent commit.
- `preview` returns the exact `diff.effective` before/after values and
  provenance plus the entire proposed audit, even if a domain error blocks
  commit. `impact` also includes affected declarations and selectors when
  the effective value is unchanged, such as member deprecation. Malformed
  requests, raw credentials and resource overflows are refusals, not drafts.

## Brain and Link

Use `createDurableConfig({ wasm: compileBuild(bytes), store })` with an
`@mayotray/host` store including `doc`, `actor`, `brain`, `storage`, `authorize`,
`sampleContext` and `requireBuild: true`. The wrapper forwards host options,
including `archive` and `resolveKit`, and supplies a sparse row codec. A
separate store can call detached `reexecute(slice, { start, end })` using
independently trusted pins. A fork starts at tx 0; a `branchAt(revision)`
continuation preserves the transaction number. Neither preview nor detached
replay writes to the live document.

After commit, plan with the source revision and both `changedInputs` and
`recomputedDependents`. Named selectors use namespace `mayotray.config`.
`layers`, `schema/KEY`, `layer/LAYER/KEY`, and `enum/ID` mark changed inputs.
`key/KEY` and `member/ID/NAME` mark dependent publications. Use
`exportValue({ state, selector })` on that same revision:

| Selector | Link scalar |
| --- | --- |
| `key/KEY` | `bool`, `i64Decimal`, or `text` (public text, enum member, or canonical handle metadata) |
| `enum/ID` | `text` containing the canonical vocabulary |
| `member/ID/NAME` | `text` containing `active` or `deprecated` |
| `layers`, `schema/KEY`, `layer/LAYER/KEY` | `text` containing the canonical chain, declaration or assignment, respectively |

Missing declarations yield `errorCode: #N/A`. Declared but unassigned keys
yield `blank` or a supplied Link `fallback`, preserving all six tags including
`floatBits` and `errorCode` without coercion. Registry cursors, mappings,
settled Cuts and publication Uses are host-owned, never snapshot rows.

## Trust Boundary

Only pass opaque `secret_ref` identifiers. The SDK checks declared secret
assignments and common credential patterns before the guest call. The engine
accepts no inline secret payload, and never resolves a handle. Its key and
scope are **public metadata** visible in snapshots, traces, exports and history.
This is not a vault or a general secret detector. A host must classify input,
keep plaintext out of all fields (including text, IDs, labels and context),
authorize edits to each layer, schema, seal and chain, protect storage and
transport, and resolve handles only in a separate authorized execution path.
Raw ABI callers must enforce the same preflight before copying bytes to Wasm.
Trusted commit pins, retention, archive verification and release policy belong
to the host; a seal controls precedence, not the identity of an editor.
