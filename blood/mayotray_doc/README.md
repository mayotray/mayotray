# mayotray.doc

One deck per Brain, not one script per deck. The document is an ordered template and a sparse set of revision-stamped input values. Changing one input does not rewrite the template. A successful mutation is publishable; a refusal returns **no mutation**. A caller can keep serving the previous revision.

`mayotray.doc` and `mayotray.doc_wasm` have `caps: []`. The Wasm entrypoint is `mayotray_run`, ABI 1, engine `mayotray.doc/1`. Both use the public `mayotray.link.Scalar` and `ChangedElement` types. The host reads sources, chooses mappings, verifies revisions, stores rows and receipts, and records Link outcomes. Nothing in the core fetches an asset or reads a clock.

## A close report without a floating-point detour

Given a loaded Wasm engine `engine`, author one section and bind the balance in the same transaction. Here `sales` is the result of `explainBalance` for the sales account at a specific Ledger Brain revision. Pass the actual revision returned by the host, including its 64-character lowercase SHA-256 digest.

```js
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
function run(op, fields) {
  const result = engine.run({ v: 1, op, ...fields });
  if (!result.ok) throw Object.assign(new Error(result.code), result.details);
  return result.value;
}
const bind = (sales, sourceRev) => ({
  op: "bind",
  slot: {
    slotKey: "revenue", sourceDoc: "general-ledger", sourceRev,
    value: { kind: "i64Decimal", value: sales.balance }
  }
});
const template = {
  op: "setTemplate",
  root: { kind: "document", title: "April close", theme: [] },
  nodes: [{
    kind: "section", id: "summary", title: "Actuals",
    blocks: [{
      id: "net", kind: "paragraph",
      rows: [[
        { kind: "literal", text: "Revenue: " },
        { kind: "slot", slot: { slotKey: "revenue", expected: "currency_minor", format: "USD" } }
      ]]
    }]
  }]
};
const initial = run("init", { ctx }).state;
const { state: before } = run("apply", {
  state: initial, baseTx: "0", ctx, edits: [template, bind(sales, saleRevision)]
});
const markdown = run("renderMarkdown", { state: before });
const ast = run("renderResolvedAst", { state: before });
const provenance = ast.nodes[0].blocks[0].rows[0][1].provenance;
```

For `sales.balance = "9007199254740993"`, the paragraph reads `Revenue: USD 90071992547409.93`. `provenance` contains `{slotKey:"revenue", sourceDoc:"general-ledger", sourceRev:saleRevision, fallback:false}`. Amounts are signed decimal strings throughout, including the minimum i64.

Post a **new** reversing entry; don't rewind the Ledger or any delivery cursor. Read `reversedSales` at `reversalRevision` and publish:

```js
const { state: after, diff } = run("apply", {
  state: before, baseTx: before.tx, ctx, edits: [bind(reversedSales, reversalRevision)]
});
const comparison = run("diffRevisions", { before, after });
```

The number returns to `USD 0.00` for a fully reversed sale. `comparison` equals `diff`: `sections:["summary"]`, `slides:[]`, `blocks:["net"]`, with `slot/revenue` in `changedInputs` and `block/net`, `section/summary` in `recomputedDependents`. These are Link changes (`{element:{named:{namespace:"mayotray.doc",key}}}`), ready for `plan` or `projectSearchEvents`. A new source revision with the same visible amount still changes provenance.

## Ten decks, one logo change

Use `kind:"deck"` with `kind:"slide"` nodes instead. A cover image is a block like:

```json
{"id":"logo","kind":"asset_ref","rows":[[{"kind":"slot","slot":{"expected":"asset_uri","slotKey":"brand"}}]]}
```

Register ten push links from the same Sheet cell to `slot/brand` in ten distinct documents. For each planned delivery read the cell **at the planned revision**, pass its tagged `text` (e.g. `brand:logo_v2`) and that revision to `bind`, and commit with the delivery request ID and current target `baseTx`. Only then record `applied` with the target revision. The image becomes `![logo](brand:logo_v2)`; unrelated slides are not invalidated. For local, non-linked branding use `root.theme:[{key:"mark",value:"brand:logo_v2"}]` and `{kind:"token",token:"mark"}` instead. Theme entries affect only references to that key.

`packages/host/test/doc.test.ts` exercises both sources, a second Sheet cell falling into `#DIV/0!`, per-deck dead letters, retries, and a cold Brain restart. A batch is ten independently idempotent target transactions, **not** a distributed transaction. Do not mark a failed publish as delivered.

## Schema and failure semantics

- Review is opt-in through `apply` edits. `propose` stores `{actor,proposalId,ops}` in optional `doc_review`; `acceptProposal` applies every operation or none, and `rejectProposal` records the decision without changing accepted text. `direct` takes `{actor,ops}`. `requireProposals` pins the reviewer and blocks direct/legacy writes and transitions. The host must authenticate `actor`.
- `RangeHandle` addresses literal content by stable block ID and `[start,end)` UTF-16 offsets on Unicode scalar boundaries. `baseRev` is `doc_review.rev` or the initial `tx`. Each accepted physical operation advances it. `remap` translates disjoint edits, split and join boundaries and point affinity (`before`/`after`); it refuses changed targets with `RangeConflict`. `replace`, `join`, `split`, `addAnchor` and `removeAnchor` never flatten bindings or encode structure as text. Pending changes invalidate `review` separately from accepted block selectors.
- For `replace`, `addAnchor` and `removeAnchor`, omit coordinates on a paragraph, heading or callout. Supply zero-based `row` on a bullet item, or `row` and `column` on a table cell (row 0 is the header). Offsets count only the selected item's concatenated literal runs or the single literal cell. Adjacent cells and items may contain bindings. The same coordinates travel with anchors and history steps; edits elsewhere in the block do not shift the range. A mismatched anchor removal conflicts. `split` and `join` remain paragraph-only.
- Snapshots have `{engine,schema,tx,doc_root,doc_nodes,doc_slots}`. `tx` is a canonical u64 decimal string. Theme and slot arrays are unique and sorted by UTF-8 key; node and block order is authored. Node IDs and block IDs are separately unique across the template. `setTemplate` replaces root and nodes; `bind` upserts one slot; `unbind` removes it. One template edit and one edit per slot per batch. References must resolve and stored slots must be used in the final state.
- Each block has `id`, `kind`, `rows`. `heading`, `paragraph` and `callout` have one nonempty row of concatenated parts. `bullets` has one such row per item. `table` is rectangular, one part per cell, first row headers. `asset_ref` has one part; a slot must be `asset_uri`. Asset identifiers use `brand:`, `asset:` or `https://` with a nonempty ASCII payload and restricted punctuation. No embedded Markdown in assets. Literal text is single-line; inline Markdown punctuation and table pipes are escaped. Slide breaks use `---`.
- `text`, `date` (valid `YYYY-MM-DD`) and `asset_uri` consume `text`. `i64`, `currency_minor` and `percent_bps` consume `i64Decimal`. Minor units and basis points use two decimal places; only `currency_minor` takes an optional three-uppercase-letter `format` prefix. No currency lookup, conversion or rounding. `bool` and `floatBits` are valid Link tags but satisfy none of these expectations. Malformed scalars are `InvalidRequest`, not coerced.
- Missing or `blank` means `UnboundSlot` unless the binding has an explicit, type-correct tagged `fallback`. Its use is visible in provenance (null source fields if absent). `errorCode` means `ErrorValueBlocked`, never fallback; incompatible types mean `TypeMismatch`. The first failure in reading order identifies `details.location.{nodeId,blockId,slotKey}`. A bound slot cannot switch source document or engine, regress, or replace a value/digest at the same source transaction (`StaleRevision`). Deliberate unbinding or historical `transition` does not preserve a separate high-water mark: Link owns delivery history.
- `findings(state)?` returns a `mayotray.abi.FindingsReport` in reading order. The resolver records each use of a fallback and each failing slot occurrence, including repeated references to the same key. Inspect `coverage` before using the result. Rendering and commits remain strict.
- `validate`, `fork` (new tx 0) and `transition` (copy a target at current tx + 1) implement the Brain kit lifecycle. `diffRevisions` compares authored and resolved structure, including additions, removals and position changes. Lists are sorted unique IDs. A moved node alone does not rewrite its blocks. `root`, `theme/…`, `slot/…`, `block/…`, `section/…` and `slide/…` are separate selectors.
- Limits per snapshot: 128 nodes, 512 blocks, 4,096 parts, 256 slots, 256 theme tokens, 256 rows per block, 64 parts per row, 96-byte IDs, 4,096-byte strings. Up to 257 edits. Snapshot and resolved AST each ≤2 MiB, Markdown ≤4 MiB, ABI frames ≤8 MiB, wire depth ≤16 and ≤100,000 JSON values. Oversized expansion is refused during resolution.

## Verified to do what?

Blood tests cover deterministic formatting, structural changes, fallback/error rules and validation. The host test builds the release `wasm32-unknown-unknown` cdylib with `--opt z`, checks zero imports and six exports, logs raw and Brotli q11 sizes and runs real Brain, Link, Sheet and Ledger guests. Run `blood pkg fetch && blood check && blood lint && blood test`, then `pnpm install --frozen-lockfile && pnpm build && pnpm typecheck && pnpm test`. Memory export is enabled only in the test's temporary build copy.

This is a structured publication core, not an editor, layout engine, PPTX/PDF generator, URI fetcher, HTML sanitizer or proof of source authenticity. Hosts must authorize sources and asset access, retain source revisions, and use a safe Markdown renderer. No SQL, network, filesystem, cryptography or runtime-specific adapter lives in the core.
