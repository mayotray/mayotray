# @mayotray/palette

This primitive recalls authored highlights across applications and projects temporary color lenses.

```sh
npm install @mayotray/palette
blood pkg add --path blood/mayotray_palette --name mayotray.palette github:mayotray/mayotray@v0.4.0
```

## Session setup

Use `session.open("colors", createDurablePalette, { wasm })` to store definitions in a Host session.
Call `create({ requestId })` once. Read the definitions with `snapshot()`.
Keep authored highlights on the source commits. Compute temporary overlays with `createPalette({ wasm })`.

## Example

```ts
import { createPalette, reviewLens } from "@mayotray/palette"
import { loadPaletteWasm } from "@mayotray/palette/node"

const palette = createPalette({ wasm: loadPaletteWasm() })
const after = palette.mark({ id: "review", version: "1", value: "#ff0" })
const txMeta = palette.record({
  eventId: "e1", gestureId: "g1", origin: "manual", operation: "apply",
  channel: "highlight", targets: [{ id: "invoice-17", original: "Open!B8" }],
  occurredAtMs, after
})
await book.apply({ requestId: "e1", baseTx, edits, txMeta })
const journal = await palette.readJournal(book, coverage)
const result = palette.query({ actor: "alex", color: { family: "yellow" }, startMs, endMs },
  journal ? [journal] : [], locate)
const view = reviewLens(result.results)
```

The application writes its mark and action in one command. A mark captures the resolved color and family.
Blood color parses hex and OKLCH. The fallback classifier recognizes five conservative sRGB bands.
Declare a family on the swatch to override classification. Translucent compositions return unknown contrast.
The CLI accepts `mayotray inspect --kind palette` with a file containing `{"value":"#ff0","background":"#fff"}`.

The host helper `reviewPeriods(nowMs, timeZone)` resolves the previous week and next month using local calendar dates.
Save both boundaries to reproduce a query across timezone database updates.
Pass a History pin as the third argument to `readJournal` for an earlier cut. That query requires the retained actions.
A tag alone preserves endpoint state.

### Missing highlight history

The first retained highlight on a target may repeat an earlier mark. `readJournal`
starts with an unknown baseline after compaction, after skipping an undated or
unannotated prefix, or on a fork (Host reports `clockMs: null` at transaction zero).
Custom sources should preserve that clock field. A dated, unrelated commit does
not establish a target's previous mark. Missing recording time or transaction
metadata after the first dated commit still raises `TimeUnavailable`.

A revert preserves earlier evidence but can invalidate the inferred mark. When a
Host slice is available, `readJournal` reads the single transition and invalidates
only targets with highlight writes after the revert destination. Without `slice`
or a measured build, it invalidates all previously tracked highlights in that
source. A revert at the compaction floor already has an unknown baseline; no
slice below the floor is needed.

A qualifying, accessible write with an unknown predecessor appears in `uncertain`,
not in `results`, and makes coverage `partial`. Any recorded highlight write,
including a clear or an uncertain write, establishes the mark for the next
comparison on that target. A fill does not. For a past match invalidated by a
later revert, `current` is `null`, `state` is `"unknown"` and coverage is
`partial` unless the locator supplies a current mark, an explicit clear
(`current: null`), or a tombstone. An explicit current mark cannot prove an
unknown historical change.

Use stable IDs across moves. The locator returns an authorized current address or a permitted tombstone.
An undefined locator excludes the target. Rebuild the view for each viewer.
The optional Link projection follows named target and customer endpoints one hop.
The investigation uses the latest qualifying action and groups unique open invoices by currency.
It includes only evidence recorded and performed by `asOfMs`, not current
locations or mark state. Use a pinned journal for that historical view.

## Saved lenses

```ts
import { createRecordHost } from "@mayotray/host"
import { paletteModel } from "@mayotray/palette"

const colors = createRecordHost(store, paletteModel(palette))
await colors.create({ requestId: "init" })
await colors.apply({ requestId: "save", baseTx: "0", edits: [
  { op: "swatch", swatch: { id: "attention", version: "1", value: "#ff0" } },
  { op: "lens", lens: { id: "review", label: "Review", priority: 1, channel: "outline",
    swatchId: "attention", selection: { doc: "rules", id: "unpaid" } } }
] })
```

Changing a swatch or lens advances the Palette document. The workbook keeps its own authored gestures.
Each swatch ID and version names one immutable definition. Recolor with a new
version; removal or revert does not release an old version for reuse.
A saved lens refers to a declaration by document and stable ID. Add `selection.pin` to freeze the declaration.
The application resolves the declaration, evaluates it against authorized inputs, and calls `resolveLens(state, id, targets)`.
Saved lenses reject materialized targets. The rendered overlay lasts only for the view.

## Trust Boundary

The host supplies actor identity, authorized evidence, capture coverage, resolved calendar boundaries and current locators.
It also supplies authorized Link edges, invoice snapshots, call coverage and renewal forecasts.
Mark metadata inherits the journal's read permissions. Store only information each journal reader may inspect.
An ordinary fill, imported style or unrecorded gesture cannot establish historical authorship.
The renderer owns the temporary overlay. Removing it makes zero document writes.
