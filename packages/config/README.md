# @mayotray/config

A standalone MIT primitive for typed configuration, feature flags and shared
vocabularies. The same zero-import Blood engine runs in browsers, Node and Bun.
No environment variables, clocks, files or credentials are read by the engine.

Install the SDK with `npm install @mayotray/config`
or use the Blood package directly:

```sh
blood pkg add --path blood/mayotray_config --name mayotray.config github:mayotray/mayotray@v0.0.28-rev.1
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

## Import and export layer files

`@mayotray/config/toml` and `@mayotray/config/dotenv` are optional, dependency-free
codecs. They work in browsers and Workers without the Wasm module. Pass a
layer name and its declared keys to import files as `set` edits for `apply`.
In this example, `config` and `ctx` are from the first example:

```js
import { importToml, exportToml } from "@mayotray/config/toml";
import { importDotenv, exportDotenv } from "@mayotray/config/dotenv";

const keys = [{ key: "finance.min_margin_bps", type: "decimal_bps", min: "0", max: "10000" }];
const base = { layer: "global", keys };
const overrides = { layer: "app", keys, prefix: "APP_", delimiter: "__" };
const { state } = config.apply({
  ...config.init({ ctx }), ctx, baseTx: "0",
  edits: [
    { op: "setKey", schema: keys[0] },
    ...importToml("[finance]\nmin_margin_bps = 1.25e3\n", base),
    ...importDotenv("APP_finance__min_margin_bps=1500\n", overrides),
  ],
});
config.trace({ state, key: keys[0].key }).effective;
// { value: { kind: "decimal_bps", value: "1500" }, winningLayer: "app",
//   overriddenLayers: ["global"], sealedBy: null }
exportToml(state.assignments.filter(row => row.layer === base.layer), base);
exportDotenv(state.assignments.filter(row => row.layer === overrides.layer), overrides);
```

- **TOML:** `importToml(text)` returns a table with bare or quoted keys, nested
  tables, arrays, booleans, strings, signed 64-bit `bigint` integers, and
  `TomlFloat` objects. `new TomlFloat("1.25e3")` represents a decimal exactly;
  its `.text` is a canonical TOML literal, not a JavaScript `number`. The
  subset supports TOML 1.0 basic, literal, and multiline strings, dotted keys,
  regular headers, inline tables, and `#` comments. It refuses date/time
  values and `[[array-of-tables]]` headers; arrays of inline tables work.
  `exportToml(table)` sorts keys, uses inline tables for nested objects,
  and emits LF-terminated assignments without source comments or formatting.
- **dotenv:** `importDotenv(text, { prefix, delimiter })` returns a table
  of strings, including empty values and strings that look numeric or
  boolean. Both options are optional; names are flat by default. A supplied
  prefix must match every variable and is stripped; a supplied delimiter
  splits the remaining name into nonempty, case-sensitive segments. Names
  match `[A-Za-z_][A-Za-z0-9_]*`; the delimiter is 1–16 characters from
  `[A-Za-z0-9_]`. The parser accepts optional `export`, comments outside
  quotes, unquoted values with surrounding spaces and tabs trimmed, and
  multiline quoted values. Quotes must delimit the entire value; single
  quotes preserve backslashes. Double
  quotes recognize `\n`, `\r`, `\t`, `\"` and `\\`. There is no expansion,
  substitution, or shell evaluation. `exportDotenv(table, options)` sorts
  environment names and double-quotes every value, rejecting key mappings
  that cannot be reversed. Treat its output as dotenv data, not shell code.
- **Native assignments:** The declaration selects the value type. `i64`
  requires a TOML integer or a canonical signed decimal dotenv string.
  `decimal_bps` uses whole basis points, not percentages: TOML also accepts
  a finite decimal that is exactly integral, without rounding. `bool`
  requires a TOML boolean or dotenv `true`/`false`; `text` and `enum_ref`
  use strings. `apply` validates key bounds, enum membership and layer
  precedence. A file does not declare schemas or layers or carry seals.
  Arrays, empty tables and secret references have no native layer-file
  projection; assignments with seal metadata (even `sealed: false`) or from
  other layers are not exported.
- **Refusals:** Both exports and imports fail closed with
  `ConfigInterchangeError` (`format`, `code`, and, for syntax errors,
  a zero-based UTF-16 `offset` after normalizing CRLF and stripping an optional
  initial dotenv BOM). Duplicate keys and table/value conflicts are errors.
  Limits are 1 Mi UTF-16 code units per document, 32 levels, 16,384 nodes and
  256 code units per key segment (per full name for dotenv). TOML numeric
  literals are limited to 256 characters; a native layer supports up to
  512 assignments, with native `text` limited to 4,096 UTF-8 bytes.

Classify and redact any source file **before** reading or emitting it with
these codecs. They do not access ambient environment variables, fetch files,
or turn plaintext into secret handles. The raw format APIs are for public
data and are not secret detectors.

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
