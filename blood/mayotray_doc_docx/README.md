# mayotray.doc.docx

This optional `caps: []` boundary exchanges WordprocessingML packages with
`mayotray.doc` snapshots. `export_docx(snapshot, partial)` returns ZIP bytes
and losses; `import_docx(bytes, partial)` returns a validated snapshot and
losses. Both default to strict mode. The separate `mayotray.doc.docx_wasm`
target exposes `info`, `export` and `import` via ABI v1. The JSON wire uses
`docxBase64`; native Blood callers use bytes.

Word output is for `document` roots, not decks. Source values and theme text
come from `mayotray.doc.render_resolved_ast`. Unsupported asset references
require partial export. A tagged Link error always blocks publication.
`word/mayotray.json` includes the whole snapshot, including provenance. Import
requires the same part set and byte-for-byte equality of **each inflated
part** before returning that snapshot. Partial recovery after a mismatch
reports `StaleSnapshot` and builds a fresh snapshot from Word content. This
is not authentication or redaction.

Pending proposals are projected onto the current literal runs, including
individual bullet items and table cells, as tracked
insertions and deletions, paragraph mark changes, and point comment
references backed by `word/comments.xml`. Resolved proposals add no revision
markup: the body shows the current accepted content and active comments.
Review history, proposal grouping and range affinity are native metadata.
Stale or overlapping revisions, including a deletion spanning an existing
comment, require partial export. The codec omits the whole conflicting
proposal from the body and reports `Revisions` at its proposal ID. The
validated native snapshot still contains that proposal; partial import
returns the same losses.

Without matching native metadata, each inline `w:ins` or `w:del` with a
numeric `w:id` in editable text becomes a pending replacement at revision
`0`, in document order. Base text retains deleted runs (`w:delText`) and
excludes insertions. `w:author` supplies the actor, or `unknown` if absent
or blank. Names outside the native key limits require partial mode and a
`RevisionAuthor` loss. The `docx.trackRevisions` theme token preserves the
file's tracking preference (`on` or `off`), not an authorization policy.
Foreign author strings are untrusted. Dates, original IDs, insertion styling
and prior decisions are not reconstructed. Titles, paragraph and row marks,
moves, formatting-only revisions and foreign comments still require partial
mode; inspect the losses before publishing.

Limits include 1,024 ZIP entries, 384-byte paths, 8 MiB archive and entry
limits, 32 MiB total inflation, 1 MiB XML tokens, depth 64, 65,536 nodes,
128 attributes per tag, 32-byte entity references and 256 unknown namespaces
per part. The ABI's 8 MiB JSON frame leaves less than 6 MiB for ZIP bytes.
Partial recovery never relaxes these limits or loads external resources.
See the SDK README for supported styles, loss semantics and usage.
