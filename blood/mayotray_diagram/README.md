# mayotray.diagram

Experimental Blood 0.0.28 primitive for editing a measured diagram. The public
`init`, `validate`, `fork`, `apply`, `inverse_edits` and `transition` functions
operate on values. `dispatch` accepts ABI v1 frames, including `preview`, which
uses the same pure `apply` operation. Each mutation returns the entire candidate
snapshot and a sparse, reversible diff. Only the host commits it.

`Snapshot` is the layout input, not a cache. `edit.blood` stages semantic changes
and invalidates affected routes; `layout.blood` places boxes; `routing.blood`
tests paths against pinned geometry. `geometry.blood` also validates complete
scenes from scratch, including external snapshots and undo. Sorted stable IDs
break ties. The primitive depends only on `mayotray.abi` and accepts no host
capabilities. See the [SDK guide](../../packages/diagram/README.md) for limits,
examples, persistence and boundary formats.

Single-line labels are at most 128 UTF-8 bytes. Layout uses 8 pixels per
`std.text.char_width` cell, including for captions and group headers. A failed
route search retries once with additional detours and a 36-million-unit budget
after the initial 12 million. Only fresh or explicitly requested full layouts
increase row and column spacing; incremental edits preserve unrelated geometry.
Crossings are not globally optimized, and `NoRoute` remains a bounded refusal.
