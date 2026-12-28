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
