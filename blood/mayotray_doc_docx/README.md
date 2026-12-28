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

Limits include 1,024 ZIP entries, 384-byte paths, 8 MiB archive and entry
limits, 32 MiB total inflation, 1 MiB XML tokens, depth 64, 65,536 nodes,
128 attributes per tag, 32-byte entity references and 256 unknown namespaces
per part. The ABI's 8 MiB JSON frame leaves less than 6 MiB for ZIP bytes.
Partial recovery never relaxes these limits or loads external resources.
See the SDK README for supported styles, loss semantics and usage.
