# @mayotray/doc

Use Doc when the question is **what can we publish, what changed, and which source revision did this slide actually show?** Start with one disposable deck and independently check the numbers against their sources. A document that renders is not evidence that its sources were correct or that anyone was authorized to distribute it.

**Role:** Doc is a primitive (`kind: "primitive"` in the MIT npm package manifest) for resolving structured documents. It uses Link's public wire types for source bindings; it does not run an upstream domain engine.

## Install

```sh
pnpm add @mayotray/doc
# or
npm install @mayotray/doc
```

## First checkable answer

```ts
import { createDoc } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";

const doc = createDoc({ wasm: loadDocWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state: empty } = doc.init({ ctx });
const { state } = doc.apply({ state: empty, baseTx: empty.tx, ctx, edits: [{
  op: "setTemplate",
  root: { kind: "document", title: "April close" },
  nodes: [{ kind: "section", id: "summary", title: "Actuals", blocks: [{
    kind: "paragraph", id: "note", rows: [[{ kind: "literal", text: "Pending review" }]],
  }] }],
}] });
console.log(doc.renderMarkdown({ state }));
// "# April close\n\n## Actuals\n\nPending review\n"
```

In a browser or worker, use the same root import. Serve `@mayotray/doc/wasm/mayotray_doc.wasm` at an approved asset URL; pass an `ArrayBuffer`, byte view, or compiled `WebAssembly.Module` to `createDoc`. `docWasmUrl` points to the installed asset for loaders that support package-relative URLs. The root import makes no filesystem or network calls.

Use `createDurableDoc({ wasm, store })` to keep one Brain history per document. `store` supplies `doc`, `actor`, `brain`, `storage`, `authorize`, and `sampleContext`; give `build` an identity that matches your deployed artifact. `create({ requestId })` initializes an empty document. `apply({ requestId, baseTx, edits })` commits one candidate; `snapshot({ at })`, `renderMarkdown({ at })`, and `renderResolvedAst({ at })` read a retained transaction (or the current head if `at` is omitted). Use `diffRevisions({ before, after })` with two transaction IDs from the same history, or pass two snapshots to the stateless client. Use a pinned transaction when rendering both Markdown and AST so the reads cannot straddle a publication.

## Review a change without publishing it

Use the `note` paragraph above. `doc.range` captures a half-open UTF-16
range in a stable block, not a search string. Validation happens inside
the mutation. The reviewer can accept the group or reject it in one step:

```ts
const { state: locked } = doc.requireProposals({ state, ctx, baseTx: state.tx, actor: "editor" });
const range = doc.range({ state: locked, blockId: "note", start: 0, end: 7 });
const { state: pending } = doc.propose({
  state: locked, ctx, baseTx: locked.tx, actor: "writer", proposalId: "p1",
  ops: [
    { op: "replace", range, text: "Final" },
    { op: "addAnchor", range: { ...range, start: 14, end: 14 }, threadId: "c1", text: "Check dates" },
  ],
});
const decision = { state: pending, ctx, baseTx: pending.tx, actor: "editor", proposalId: "p1" };
const accepted = doc.acceptProposal(decision).state;
const rejected = doc.rejectProposal(decision).state;
console.log(doc.renderMarkdown({ state: accepted }));
console.log(doc.renderMarkdown({ state: rejected }));
```

Only `accepted` says “Final review”. Pending and rejected states still
publish “Pending review”. The optional `doc_review` relation stores proposal
groups, decisions, active point comments and offset history. A proposal-only
change invalidates the `review` selector, not the published blocks. Replacing
text can also be expressed as a deletion (`text: ""`) followed by an
insertion at its start. `direct` takes `actor` and `ops` without a proposal ID.
All these verbs are also `apply` edits, including for durable clients.

- Use `baseTx` for optimistic concurrency and `range.baseRev` for the
  accepted content version (`doc_review.rev`, initially the snapshot `tx`).
  Physical operations advance the latter; proposing and rejecting do not.
  Keep handles on the same document lineage. Use `doc.remap({ state, range })`
  to inspect a handle before submitting it. A disjoint edit shifts a
  handle; a changed target or unknown version gives `RangeConflict` with
  `details.blockId`, never a match elsewhere. A point with `affinity: "before"`
  stays before a concurrent insertion; `"after"` is the default.
- `replace` addresses concatenated literal runs in paragraphs, headings,
  callouts and individual bullet items, or one literal table cell. Offsets
  cannot bisect a surrogate pair. `split` at a point
  creates a paragraph with the supplied `rightId`; `join` at the left
  paragraph's end requires that exact next paragraph in the same section.
  `addAnchor` and `removeAnchor` address a point and `threadId` (the
  resulting anchor's `commentId`); neither inserts a text character.
- Set the template before tracking. `requireProposals` locks the document
  to that reviewer for decisions and refuses direct edits, slot changes,
  policy replacement and historical transitions with `ProposalRequired`.
  The host must authenticate actors and authorize enabling review. Durable
  writes verify the edit actor against `store.actor`. A caller controlling
  a stateless snapshot is **not** constrained by an authorization service.
- A group has 1–64 operations. A snapshot supports 256 proposals, 256
  active anchors, 1,024 stored proposal operations and 1,024 history
  steps. Limits refuse rather than silently discarding history.

### Edit an item or cell

Use zero-based `row` for a bullet item and **both** `row` and `column` for
a table cell. Table row 0 is the header. Omit both coordinates for regular
paragraphs, callouts and headings. For example, given a list and table that
each contain `📅30 days` at these positions:

```ts
const item = doc.range({ state, blockId: "terms", row: 1, start: 2, end: 4 });
const cell = doc.range({ state, blockId: "fees", row: 1, column: 2, start: 4 });
const change = doc.propose({
  state, ctx, baseTx: state.tx, actor: "writer", proposalId: "dates",
  ops: [
    { op: "replace", range: item, text: "45" },
    { op: "addAnchor", range: cell, threadId: "fee-date", text: "Match the terms?" },
  ],
});
```

Offsets start at zero **inside** the selected item or cell. The emoji takes
two UTF-16 units; list markers, table separators and neighboring content do
not count. A range cannot span items or cells, target a slot or token, or
split or join rows. Anchors and history keep the coordinates, so changes in
another item or cell cannot move the point. Removing an anchor at a different
location gives `RangeConflict` even when the thread ID matches.

## Worked Edge-Case Examples

### Ten investor decks, one brand token and one live revenue figure

Give each deck a cover with an asset slot and a finance slide with a revenue slot. Bind a **revision**, not a URL to mutable data or a cell value copied out of a chat. Here the logo is an external brand identifier from a Sheet; `disclaimer` is a local theme token. Replacing only a local theme token requires a `setTemplate` edit and invalidates only the blocks that reference it.

```ts
import type { Edit } from "@mayotray/doc";

const deckTemplate = (title: string): Edit => ({
  op: "setTemplate",
  root: { kind: "deck", title, theme: [{ key: "disclaimer", value: "Unaudited" }] },
  nodes: [
    { kind: "slide", id: "cover", title: "Highlights", blocks: [
      { kind: "asset_ref", id: "logo", rows: [[{ kind: "slot", slot: {
        slotKey: "brand", expected: "asset_uri",
      } }]] },
    ] },
    { kind: "slide", id: "finance", title: "Close", blocks: [
      { kind: "table", id: "amount", rows: [[{ kind: "literal", text: "Revenue" }], [{ kind: "slot", slot: {
        slotKey: "revenue", expected: "currency_minor", format: "USD",
      } }]] },
      { kind: "paragraph", id: "note", rows: [[{ kind: "token", token: "disclaimer" }]] },
    ] },
  ],
});
```

For each of the ten deck documents, initially publish the template and both required bindings in the same `apply`. Take the Sheet value at the chosen `head().tx` using `read({ at, … })`; for the Ledger, use `explainBalance({ accountId: "sales", at: ledgerRevision.tx })`. A brand value of `{ kind: "text", value: "brand:logo_v1" }` renders `![logo](brand:logo_v1)`. A Ledger balance of `"9007199254740993"` in USD minor units binds as `i64Decimal` and renders `USD 90071992547409.93` without a floating-point detour.

Register two push links per deck: Sheet A1 → `slot/brand` and Ledger `balance/sales` → `slot/revenue`, using the `mayotray.doc` namespace for target selectors. When A1 changes to `brand:logo_v2`, pass its revision and published cell changes to `link.plan`. The resulting ten deliveries carry independent request IDs. Read the source at the **planned** revision, preserve its tag, and use the following write pattern for each target:

```ts
// Given a planned delivery, its plan's sourceRev, an already opened durable
// deck, and a checked mapping from the Link target selector to slotKey:
const before = await deck.head();
const command = {
  requestId: delivery.requestId,
  baseTx: before.tx,
  edits: [{ op: "bind", slot: {
    slotKey,
    sourceDoc: delivery.link.source.doc,
    sourceRev,
    value: link.validateScalar(scalar),
  } }],
} satisfies Parameters<typeof deck.apply>[0];
const receipt = await deck.apply(command);
```

Retain the exact command before attempting delivery; after a lost reply, do not rebuild it with a new `baseTx` under the same request ID. After success, record `applied` with the target **commit** revision from the receipt, not an unpinned read of the latest head. Preserve both revision IDs in your journal. Only `cover`/`logo` changes for the rebrand. Ten deliveries are ten idempotent target transactions, not one atomic cross-deck publication.

### The spreadsheet is broken; the last published deck is not

Add a `status` callout on `cover` with a `text` binding and an explicit fallback such as `{ kind: "text", value: "Pending" }`; connect it to Sheet B1. After B1 has published `Approved`, it falls into `=1/0`. Pass the Sheet tuple `["error", "#DIV/0!"]` through as `{ kind: "errorCode", value: "#DIV/0!" }`, not `"0"`, blank, or cooked prose.

| Candidate value | Result |
| --- | --- |
| `errorCode` with `"#DIV/0!"` | `DocError` with `code: "ErrorValueBlocked"`, `details.errorCode`, and `details.location: { nodeId: "cover", blockId: "status", slotKey: "status" }`. Fallback does not hide a source error. |
| Missing slot or `blank` | `UnboundSlot` unless the binding declares a valid typed fallback. For a bound blank, the AST still shows its source revision with `fallback: true`. |
| `bool` or `floatBits` for a `text` slot | `TypeMismatch` at the same location; neither value is converted. |

On refusal, `apply` does not move the published head or write a receipt. Render the previous head and check that it still says `Approved`; record a Link `deadLetter` only if that is your policy, never `applied`. Host and storage errors such as `Conflict`, authorization denial, and unknown commit outcomes are separate from Doc's value guards.

### Reverse the invoice forward; change one slide and one block

Post a new Ledger `reverse` edit for the original invoice. Do not rewind the Ledger or the delivery cursor. Re-read `balance/sales` at the new Ledger revision and bind `{ kind: "i64Decimal", value: "0" }`. The old deck still renders `USD 90071992547409.93` at its original transaction; the new one renders `USD 0.00`.

```ts
const impact = await deck.diffRevisions({ before: publishedTx, after: reversedTx });
// sections: []
// slides: ["finance"]
// blocks: ["amount"]
// changedInputs:          mayotray.doc → slot/revenue
// recomputedDependents:   mayotray.doc → block/amount, slide/finance
```

The selectors are Link changes, ready for a downstream plan or search projection. The unrelated cover, disclaimer, and authoring order are unchanged; the diff does not report a rewrite of the whole deck.

### Same number, different evidence

Create an unrelated Ledger account after the reversal, then explicitly resync the sales link from that new revision. Ordinary change-driven planning does not select `balance/sales` for this account-only edit. After resync, both deck revisions still render `USD 0.00`, byte for byte. Compare `renderResolvedAst({ at })` for the two deck transactions: `finance → amount → rows[1][0].provenance.sourceRev` now points at the newer Ledger revision. `diffRevisions` still lists `finance`/`amount` and `slot/revenue`. Equality of Markdown is not equality of evidence; neither is a recorded revision proof that the source was authorized or true.

### Check a draft or retained revision

`doc.findings({ state })` and `await deck.findings({ at })` return a version 1
`FindingsReport` from the same Blood resolver that renders the AST. The
resolver checks **each occurrence**, even when a key appears twice with
different expectations. `subject.resource.segments` identifies the node,
block, zero-based row and part; `affectedSelectors` names `slot/<key>` in
`mayotray.doc`. Neither call changes the snapshot.

An absent or blank-bound value using a valid fallback emits a `FallbackUsed`
notice. Without a fallback it emits `UnboundSlot`. Draft errors include
`ErrorValue` (even with fallback), `TypeMismatch` (including invalid dates
and asset identifiers) and `InvalidFormat` (such as noncanonical minor units
or a malformed currency code). The renderer and `apply` still refuse invalid
values instead of publishing a partial document.

Inspect `coverage.kind` before using the result: reports stop at 1,024
findings, and a resolution limit can leave even an empty list incomplete.
Only `complete` covers all parts. Invalid snapshot structure can still
raise a `DocError`. Use the matching Wasm build; the additive `findings`
operation does not change ABI v1 discovery.

## Wire and publication rules

- Documents contain sections; decks contain slides. Node, block, and row order is preserved. Paragraphs, headings, and callouts concatenate parts in one row. Bullets use one row per item; tables are rectangular with a header row. An asset reference has one part and accepts only the engine's restricted `brand:`, `asset:`, or `https://` identifiers.
- `text`, `date` (`YYYY-MM-DD`), and `asset_uri` expect tagged `text`; `i64`, `currency_minor`, and `percent_bps` expect tagged `i64Decimal`. Currency and percentage formatting uses two decimal places with no conversions or rounding; a currency code is an optional display prefix, not a unit check. Source revisions and transaction IDs use decimal strings, and the digest is lowercase hexadecimal. A slot cannot switch source document or engine, move backwards, or change value or digest at the same source transaction while bound.
- To repoint a slot at the same source revision, send `unbind` immediately followed by `bind` for that key in one batch. The source document, engine, transaction and digest must match. Only the final value is rendered.
- The AST retains slide/section and block IDs, each resolved slot's source revision and fallback flag, and each theme part's token name. Source-backed content is resolved from supplied snapshots and tags; Doc itself does not read upstream systems. Use a new forward edit for an upstream correction; a Doc `revertTo` is a new Doc revision with historical content, not a rewind of any source or Link cursor.

For strict history, set `store.requireBuild: true` and pass `wasm: compileBuild(bytes)` from `@mayotray/host` to `createDurableDoc`. The wrapper forwards `store.archive` and `store.resolveKit`. With trusted pins, `deck.reexecute(slice, { start, end })` does not publish or write to live state.

## Exchange Word documents

Use the optional `mayotray.doc.docx` codec at the file boundary. For example,
take the April close `state` above through Word format and validate the result
before using it in a document history:

```ts
import { createDocxCodec } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";

const codec = createDocxCodec({ wasm: loadDocxWasm() });
const { bytes, losses } = codec.export(state);
const imported = codec.import(bytes);
doc.validate({ state: imported.snapshot });
console.log(doc.renderMarkdown({ state: imported.snapshot }));
```

`import` accepts a `Uint8Array` or `ArrayBuffer`; `export` returns `Uint8Array`
bytes. Both return an empty `losses` array on strict success. In a browser or
worker, load `@mayotray/doc/wasm/mayotray_doc_docx.wasm` separately and pass
the bytes or a compiled `WebAssembly.Module` to `createDocxCodec`. The codec
exports `docxWasmUrl` for package-relative asset loaders. Neither the Doc root
nor the browser codec reads files or makes network requests.

Strict mode refuses unsupported conversions with `DocxError` (`Unsupported`).
For example, foreign comments require `codec.import(bytes, { partial: true })` and an
`asset_ref` requires `codec.export(state, { partial: true })`, which writes the
identifier as inert text rather than fetching the asset. Review every
`{ code, location, detail }` loss before accepting the result. Partial mode
does not repair malformed archives, lift resource limits or permit publishing
an `errorCode` slot: `ErrorValueBlocked` still carries the source error and
slot location.

The codec uses existing `doc_root.theme` keys, not a new snapshot schema.
Set `docx.list.<blockId>` to `decimal` to number a `bullets` block. For
paragraphs, list items and headings, `docx.run.<blockId>.<row>.<part>` takes
a space-separated subset of `bold italic underline`. Both indexes start at
zero: `{ key: "docx.run.note.0.0", value: "bold underline" }` styles the first
part of the `note` paragraph above.

Foreign Word imports target semantic content. `Title` becomes the document
title, `Heading1` starts a section, deeper headings become `heading` blocks
and `Quote` becomes a `callout`. Table cells import as plain text. Do not rely
on preserving page layout, templates, fonts, package metadata, table styling,
or automatic numbering policies and counters.

An inline `w:ins` or `w:del` with a numeric `w:id` in editable text imports
as one pending `replace` proposal. The published text is the **original**:
deleted text is present and inserted text is absent. Apply decisions in
document order to preserve the order of adjacent insertions at the same
point. For example, to accept all pending changes in the imported snapshot:

```ts
const original = imported.snapshot;
const edits = (original.doc_review?.proposals ?? [])
  .filter(p => p.status === "pending")
  .map(p => ({ op: "acceptProposal" as const, proposalId: p.proposalId, actor: "editor" }));
const revised = edits.length
  ? doc.apply({ state: original, baseTx: original.tx, ctx, edits }).state
  : original;
```

Use `rejectProposal` to keep the original text. Foreign `w:author` names
become proposal actors, not authenticated identities. Missing or blank names
use `unknown`; invalid or oversized names require partial mode and report
`RevisionAuthor`. A `docx.trackRevisions` theme token (`on` or `off`) carries
the file's tracking preference, not a native reviewer lock. Foreign dates,
IDs and inserted-run styles are not preserved. Title and section-name edits,
paragraph and row marks, moves, formatting-only revisions and unsupported
revision wrappers require partial mode and report `Revisions`.

Pending review exports use tracked insertions, deletions, paragraph marks
and comment references. Resolved proposals leave no tracked markup. Stale
or overlapping proposals require partial export: a `Revisions` loss names
the whole group omitted from the body. Native metadata still includes the
review record, including rejected proposals; this is **not redaction**.

Exports include `word/mayotray.json` so an unchanged file can restore the
native snapshot. Import checks that re-exporting the snapshot reproduces
every uncompressed part. If a Word edit makes it stale, strict import refuses;
partial import reads the edited Word content and reports `StaleSnapshot`
instead of restoring old values. Keep only canonical native snapshots in Brain
history, Link Cuts and replay slices, not the ZIP bytes.

## Tool descriptors

Load `@mayotray/doc/tools.json` as plain data without executing the SDK, loading
WebAssembly, or installing a transport dependency. A host uses the supplied
snapshot or resolves the document, revision/Cut/Tag and proof reference under
its own history policy. Include the resolved revision when available; a
detached preview is not a commit.

Use `validate` for structural reports and `renderResolvedAst` for publication
checks, fallback locations and slot provenance. `impact` projects template
references from the validated snapshot; it does not speculate about rendering
changes. `preview` calls detached `apply` with the snapshot transaction and
returns its native `diff` and the complete candidate publication audit, with
findings paged. `renderResolvedAst` pages resolved nodes; `renderMarkdown`
returns one text artifact, not a round-trip codec.

`@mayotray/doc/docx/tools.json` describes `mayotray.doc.docx.importDocx` and
`mayotray.doc.docx.exportDocx`. The host resolves artifact handles (`bytesRef`
and `snapshotRef`) and pages the loss report with `limit` and `skip`.

## Install the Blood library

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_doc --name mayotray.doc github:mayotray/mayotray@v0.3.0
blood pkg add --path blood/mayotray_doc_docx --name mayotray.doc.docx github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

Doc verifies supported templates and source bindings and records which supplied revision resolved a value. It cannot establish that a source was true, authorized or approved for release. The host owns trusted build and commit pins, authenticated authorization, durable storage, safe rendering and transport.

**DOCX conversion is not redaction.** Every export, including a partial one,
retains the complete native snapshot in `word/mayotray.json`, including slot
values, source identifiers and revision provenance. Visible text alone does
not tell you what a recipient can extract. Hidden or unmapped Word constructs
may not appear in the imported snapshot or in the loss report. The part
comparison detects edits, not authenticity. The host must inspect and
authorize the whole file and its embedded data before distribution.

## Verified to Do What?

| Checked for `@mayotray/doc` 0.3.0 (`mayotray.doc/1`) | Not claimed |
| --- | --- |
| The isolated release `--opt z` Wasm has zero imports and exactly six exports, including `mayotray_run`. The packed root bundles and runs a Brain write and render with no Node imports or globals. | A browser UI, slide layout, PPTX/PDF export, font or image fetching, or HTML sanitization. |
| The real Sheet–Link–Doc path preserves a tagged `#DIV/0!`, refuses it at a known slide/block, and leaves all ten stored deck heads and receipts unchanged. | Source authorization, business approval, a particular dead-letter policy, or atomic writes across ten decks. |
| A Ledger counter-entry updates exact decimal revenue in one slide and one block per deck. An explicit same-value resync changes provenance and the structural diff without changing Markdown. | Accounting correctness, discovery of reports outside configured links, or a signed proof of provenance. |
| After an offline install into an empty npm cache, Node 24 and Bun 1.4 produce byte-identical transcripts and Brain storage for the ten-deck fixture, including a cold reload and receipt retries. | The durability or access control of a production storage adapter, or support for arbitrary host runtimes and Markdown renderers. |
| The packed DOCX fixture compares the entire ZIP across Node 24, Bun 1.4 and a browser bundle and checks the round-tripped report, linked amount and provenance. | Fidelity for arbitrary Word files, layout equivalence, sanitization or redaction. |

Re-check the result when the build, source mapping, or permissions change. From the workspace, use `pnpm build && pnpm --filter @mayotray/doc test` for the public SDK tests and `pnpm --filter @mayotray/doc test:packed` for the offline install, cross-runtime replay, and browser-target bundle.
