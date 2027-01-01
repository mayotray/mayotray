# mayotray.config

MIT, Blood 0.0.30, `caps: []`. A configuration primitive over explicit data,
not a file or environment loader. See the [SDK example](../../packages/config)
for the wire shapes, precedence rules and Link selectors.

`init()` returns an empty four-layer snapshot. `apply(state, base_tx, edits)`
and `transition(state, base_tx, target)` return a new canonical snapshot and
sparse `MutationDiff`. Unordered collections are sorted by identifier (then
layer for assignments); the layer vector alone defines precedence. No derived
values, traces or Link cursors are persisted. `validate` requires canonical
order. `audit` and `trace` can also diagnose structurally valid drafts.

`dispatch` handles ABI v1 requests. Mutations and preview take a UTC context
with tzVersion `2026e` or `2026f`, canonical i64 clockMs and nonnegative i64 seed strings.
The frame cap is 8 MiB and 500,000 nodes, depth 16. A snapshot has at most
16 layers, 128 vocabularies, 512 keys and 2,048 assignments. Each vocabulary
or allowed set has at most 256 entries (2,048 members and 4,096 allowed
entries overall). Batches contain 1–512 edits. Text is at most 4,096 UTF-8
bytes; identifiers are ASCII, up to 96 bytes, with letter-led segments
followed by letters, digits, underscores or hyphens. Keys and enum IDs may
contain dots between segments. Handle names and scopes are lowercase,
single-segment identifiers of at most 64 bytes.

## Trust Boundary

An opaque `secret_ref` names a host-owned secret; it is not itself secret.
Do not pass plaintext to this package or copy it into guest memory. Validate
and authorize inputs before framing, including schemas, layer edits and
metadata. The engine enforces handle shapes, checks common credential
patterns and never dereferences a handle. It cannot classify arbitrary text.
