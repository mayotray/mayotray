# mayotray.slides

A pure, storage-independent presentation primitive. `init()` returns an empty
16:9 presentation at transaction zero. `apply` and `transition` create new
snapshots and sparse selector diffs; `fork` resets the transaction of a copy.
Deck and slide sizes use EMUs. Slide order and the order of each slide's
elements are significant. Layout placeholders override explicit bounds.

```blood
let draft = mayotray.slides.init()
let edit: mayotray.slides.Edit = .SetSlide {
    slide: mayotray.slides.Slide { id: "cover", notes: "Discuss the assumptions." }
}
let authored = mayotray.slides.apply(draft, 0, [edit])?
let findings = mayotray.slides.audit(authored.state)?
let svg = mayotray.slides.render_slide_svg(authored.state, "cover")?
```

`audit` can inspect duplicate IDs in a draft. `validate` rejects ambiguous
identity. `publication` additionally refuses unresolved bindings and tagged
errors before rendering or PowerPoint export. `trace`, `impact` and
`diff_revisions` use the same `mayotray.slides` named selectors. The host
owns revision digests, storage, Link cursors, settled Cuts and release policy.
The separate `mayotray.slides.pptx` package is not a core dependency.

`findings(state)?` runs the same draft checks and returns a bounded
`mayotray.abi.FindingsReport`. Its resource subject preserves the display
location. Link and asset slots use their content key (`slot/<key>`) in
`affected_selectors`, not the visible element ID. Check `coverage` before
interpreting an empty report.

For constraint layout, set `Slide.flow` to a `Flow` frame and assign
`Element.slot` a `LayoutSlot` with a slide-local ID and zero-based column.
Slots stack in element order on a 12,700-EMU point grid. `apply` resolves
`.SetSlot { slide_id, slot_id, content }` against the detached candidate
and solves once per batch. A successful semantic mutation includes
`inverse_edits`; `diff.slot_changes` distinguishes authored edits from
displaced neighbors. `undo` reconstructs the prior detached snapshot,
whereas a forward commit advances the transaction. `.LayoutOverflow`
reports the slot, axis and exact EMU deficit without publishing a partial
candidate. `preview(state, edits)` instead returns a projected `diff`, `audit`
and `overflows` (largest deficit per slot and axis) without exposing a
committable state. Fixed and wrapped text share integer glyph advances,
weight, ink padding and descent estimates; they do not read installed fonts.
