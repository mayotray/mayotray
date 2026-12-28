# mayotray.slides.pptx

Optional PowerPoint boundary for `mayotray.slides`. `export_pptx(snapshot)`
returns ZIP bytes and `losses`; `import_pptx(bytes)` returns a canonical
snapshot and `losses`. Both are strict by default. Pass `true` as the second
argument to permit reported substitutions and dropped unsupported content.
Check every loss before accepting a conversion. Invalid archives and
structural or resource-limit violations are not salvageable.

An export includes the complete native snapshot, including hidden content
and binding provenance. A reader verifies it against every package part
before using it. If another editor has changed the file, partial mode reads
the supported OpenXML instead and reports the stale snapshot. No archive
member executes or resolves external resources. These checks establish
structural consistency, not origin or authorization. Store only native
snapshots and mutations in Brain history.
