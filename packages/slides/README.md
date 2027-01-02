# @mayotray/slides

Slides is a **primitive** for authoring spatial presentations. A native snapshot
preserves ordered slides, z-ordered elements, speaker notes, geometry, theme and
layout references, and typed values with their source revisions. SVG previews
and PowerPoint files are artifacts, not a replacement for that history. The
optional PowerPoint adapter uses a separate Wasm module.

Install the SDK with `npm install @mayotray/slides`.
For the durable replay example, also install `@mayotray/host` and `@mayotray/brain`
as direct dependencies.

## Author and check a slide

```ts
import { createSlides, EMU_PER_INCH } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const slides = createSlides({ wasm: loadSlidesWasm() });
const { state: empty } = slides.init({ ctx });
const inch = EMU_PER_INCH;
const { state, diff } = slides.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [{
    op: "setDeck",
    deck: {
      title: "Quarterly review",
      theme: [{ key: "ink", kind: "color", value: "#253e84" }],
      masters: [{ id: "paper", name: "Paper", background: "#fffaf0" }],
      layouts: [{ id: "intro", masterId: "paper", name: "Intro" }],
    },
    slides: [{
      id: "cover", layoutId: "intro", notes: "Verify the source before release.",
      elements: [{
        id: "heading",
        bounds: { x: inch, y: inch, width: 10 * inch, height: inch },
        content: {
          kind: "text_box", textAlign: "left",
          runs: [{ text: "Quarterly review", color: "@ink", bold: true }],
        },
      }],
    }],
  }],
});
console.log(slides.inspect({ state }), slides.audit({ state }));
console.log(slides.trace({ state, target: "element/heading" }));
console.log(slides.impact({ state, target: "theme/ink" }));
const svg = slides.renderSlideSvg({ state, slideId: "cover" });
```

Geometry uses integer English Metric Units (914,400 EMU per inch), not pixels or
floating-point coordinates. The default canvas is 12,192,000 × 6,858,000;
set `width` and `height` to 9,144,000 and 6,858,000 for 4:3. A referenced
placeholder supplies bounds from the slide's layout; explicit element bounds
are the fallback. An empty `layoutId` selects the blank layout. A slide
background overrides its master's background. Use `#rrggbb` colors and decimal
strings for run sizes in EMU, or `@key` for color, font and size tokens.

Use `setDeck`, `setSlide`, `setSlot`, `removeSlide`, `bind` and `unbind` in ordered batches.
To repoint a slot at the same source revision, send `unbind` immediately
followed by `bind` for that key in one batch. The source document, engine,
transaction and digest must match.
`setDeck` replaces the template catalog and slide order, retaining bindings.
`setSlide` replaces an existing slide in place or appends a new one.
Keep identifiers to 1–96 ASCII letters, digits or `._:-`; element IDs are unique
across the deck. `text_box`, `shape`, `table`, `chart_spec`, `asset_slot` and
`link_slot` are distinct content variants. Use decimal strings rather than
JavaScript numbers for chart values (signed 64-bit integral part, at most
nine fractional digits) and tagged scalars for table cells. A snapshot fits
in 2 MiB and contains at most 256 slides, 2,048 elements and 512 bindings.
Each coordinate or extent is bounded to ±1,000,000,000 EMU.
Inputs can omit defaulted fields; keep the complete snapshots returned by the
engine. Transactions are decimal strings.

`inspect` summarizes the deck without listing its contents. `audit` also accepts
drafts with duplicate IDs that cannot be committed. It reports geometry,
reference and binding problems; text overflow is an estimate, not a font
measurement. `trace` and `impact` take `deck` or `theme/…`, `master/…`,
`layout/…`, `slide/…`, `element/…`, `slot/…` selectors. `preview({ state, ctx,
edits })` applies a detached candidate and returns `{ diff, audit }` for
coordinate-only decks. Semantic decks also include `state` and `inverseEdits`.
`renderDeckSvg({ state })` includes hidden slides in authoring order.

## Edit a semantic slot

Give a slide a `flow` frame and each participating element a slide-local
`slot.id`. A **layout slot** is independent of the element's deck-wide `id`
and of Link's `slotKey`. Edit by `(slideId, slotId)` even after reordering
elements. `setSlot` replaces the content, not the slot's constraints.

```ts
import { EMU_PER_POINT as pt, type SlotEdit } from "@mayotray/slides";

const label = (text: string) => ({
  kind: "text_box", textAlign: "left", runs: [{ text, size: String(16 * pt) }],
} as const);
const { state: original } = slides.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [{ op: "setSlide", slide: {
    id: "review",
    flow: {
      bounds: { x: 24 * pt, y: 24 * pt, width: 480 * pt, height: 280 * pt },
      columns: 2, gapEmu: 12 * pt,
    },
    elements: [
      { id: "h1", slot: { id: "headline" }, content: label("Forecast") },
      { id: "p1", slot: { id: "summary" }, content: label("Demand is steady.") },
      { id: "p2", slot: { id: "owner", column: 1 }, content: label("Planning") },
    ],
  } }],
});
const edits: SlotEdit[] = [{
  op: "setSlot", slideId: "review", slotId: "headline",
  content: label("Forecast and assumptions for the next quarter"),
}];
const check = slides.preview({ state: original, ctx, edits, diagnostics: true });
console.log(check.diff.slotChanges, check.audit);
for (const { slideId, slotId, axis, neededEmu, availableEmu, deficitEmu } of check.overflows) {
  console.log({ slideId, slotId, axis, neededEmu, availableEmu, deficitEmu });
}
if (!check.overflows.length && !check.audit.length) {
  const accepted = slides.apply({ state: original, baseTx: original.tx, ctx, edits });
  const restored = slides.undo({ state: accepted.state, inverseEdits: accepted.inverseEdits });
  console.log(restored.state.tx); // original.tx
}
```

`diagnostics: true` checks the final batch, including displaced neighbors,
without throwing for overflow. It returns the greatest deficit per slot and
axis in layout order, a projected diff and the draft audit. A height or
obstacle violation may have no matching audit finding: inspect **both** arrays.
The projection is not a revision: it returns no state or inverse, uses at
least one point per column and caps out-of-range bounds at the coordinate
limit. The EMU deficits are measured before that cap. Other refusals still
throw. This works with durable `preview` (including `at`) without a write.
Check `slides.info().capabilities.includes("preview")` for guest support.

One column is a stack. Up to 64 equal columns stack independently in element
order. `columns` defaults to 1; the zero-based `column`, `gapEmu` and
`minHeightEmu` default to 0. Blood rounds the frame inward and gaps and
heights up to whole points (12,700 EMU), partitioning the remaining points
by cumulative column edges. Slots get at least one point of height. Supply
`minHeightEmu` for non-text content. Their solved `bounds` are persisted and
verified on reload. Do not combine a slot with a placeholder, background or
overlap exemption. Fixed elements keep their coordinates; unless exempt, they
block intersecting slots both before and after independent point rounding.

Text and linked scalar labels wrap at spaces and tabs, with explicit line
breaks preserved. Fixed boxes honor explicit breaks without soft wrapping.
Both use integer glyph advances in hundredths of an em, selected from the
resolved font's sans (fallback), serif or monospace family. Proportional bold
adds 8%; wide Unicode scalars use a full em (two cells for mono), combining
marks zero. Each line reserves 1/16 em on each side, 1/5 em below its
baseline and up to 1/8 em for slanted or overhanging ink. An unbreakable token
that exceeds a column reports `axis: "width"` rather than inventing lines.
Default preview and apply refuse atomically with a positive `deficitEmu` on `"width"` or
`"height"` overflow. This model is not font shaping or raster measurement.

With flow present before or after an edit, default preview and apply share the same
candidate, diff and inverse edits. `diff.slotChanges` records only affected
slots with before/after boxes and an `authored` flag. Displaced neighbors
are recomputed dependents, not direct edits. Repeated `setSlot` operations
have one inverse per address; structural batches restore the prior deck.
Apply inverse edits normally for a new transaction (subject to Link revision
checks). Use `slides.undo` only with the matching detached candidate to
reconstruct the previous snapshot and export bytes, including the previous
transaction. It does not authenticate history or rewind a durable host.
Older ABI v1 placements are accepted only if the entire deck matches the
old solver. The next edit uses the new metrics; a migration inverse restores
the prior deck, including its original coordinates.
The SDK still accepts prior ABI v1 guests for coordinate-only operations;
check `slides.info().capabilities.includes("undo")` for this extension.

## Exchange PowerPoint files

```ts
import { createPptxCodec } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";

const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
const { bytes, losses } = codec.export(state);
const imported = codec.import(bytes);
slides.validate({ state: imported.snapshot });
console.log(codec.summarizeLosses(imported.losses)); // total, categories, byCode
```

`import` accepts `Uint8Array` or `ArrayBuffer`. `export` returns `Uint8Array`
bytes. Both return `losses`, empty on strict success. Strict mode is the
default: unsupported features raise `PptxError` rather than silently changing
the presentation. Use `codec.import(bytes, { partial: true })` or
`codec.export(state, { partial: true })` only if the caller reviews every
`{ code, location, detail }` loss. For example, an unknown slide layout fails
strict export; partial export substitutes a blank layout and reports
`MissingLayout` at the slide ID. Partial mode does not authorize releasing
source errors or accepting malformed archives.

The loss summary counts package, template, table, content, formatting and
other markup findings; it never replaces the individual `losses`. Foreign
layout placeholders inherit master geometry. A slide-specific override
gets a scoped placeholder (for example `ph2:slide1:e3`) so the original
layout and other slides remain unchanged. Tables retain their rectangular
grid, literal text and empty cells. Styling and merged-cell semantics require
partial mode and are reported separately. Empty metadata lists, empty text
effects and identity transforms alone do not require partial mode.

The writer creates editable text boxes, shapes, tables and inline charts,
plus themes, masters, layouts and speaker notes. It includes the complete
native snapshot in `ppt/mayotray.json` to preserve typed cells, bindings
and provenance. The reader accepts that snapshot only if re-exporting it
reproduces every uncompressed part byte for byte. A third-party save can
invalidate it: partial import then reads the edited OpenXML and reports
`StaleSnapshot` rather than restoring old data. This check is not a signature.

For foreign presentations the reader supports static slides, styled text,
basic geometry, tables, backgrounds, theme colors and fonts, layout bounds
and notes. It does not import foreign chart workbooks, animation, transitions,
SmartArt, macros, OLE or media. Asset slots preview as placeholders; partial
export can substitute the URI as text. Neither engine retrieves assets.
Choose font sizes divisible by 127 EMU for exact PowerPoint hundredths of
a point. ZIPs must fit the 8 MiB base64 request frame. Import allows at
most 1,024 entries, 8 MiB per part, 32 MiB inflated in total, and 64 XML
levels. Budget and malformed-archive errors are not recoverable losses.

In browsers and workers, use the same `createSlides` and `createPptxCodec`
factories with approved bytes or a compiled `WebAssembly.Module`. The roots
perform no filesystem or network I/O. Serve the required package assets
`@mayotray/slides/wasm/mayotray_slides.wasm` and, only for PowerPoint,
`@mayotray/slides/wasm/mayotray_slides_pptx.wasm` explicitly. The corresponding
exports `slidesWasmUrl` and `slidesPptxWasmUrl` are package-relative URLs.
The catalogs `@mayotray/slides/tools.json` and
`@mayotray/slides/pptx/tools.json` are plain data for host-owned tools.

`slides.findings({ state })` and `await durable.findings({ at })` run the
same Blood checks as `audit` and return a version 1 `FindingsReport`.
The existing `audit` and `preview` shapes stay unchanged. Use matching
SDK and Wasm builds; ABI v1 discovery has not changed.

For a `link_slot` named `check` on element `badge`, `text_overflow` and
`slot_error` are errors with display path `["slides", "cover", "elements",
"badge"]` in `subject.resource.segments`. Route them by `affectedSelectors`:
`[{ named: { namespace: "mayotray.slides", key: "slot/check" } }]`, not by
joining the display path. An overlap can affect both participants. Reports
stop at 1,024 findings; `coverage.kind` of `truncated` or `incomplete` is
not a clean result, even when `findings` is empty.

## Check a linked value before publication

```ts
const sourceRev = { engine: "mayotray.sheet/1", tx: "4", digest: "a".repeat(64) };
const candidate = slides.apply({
  state, baseTx: state.tx, ctx,
  edits: [
    { op: "setSlide", slide: {
      ...state.slides[0]!, elements: [...state.slides[0]!.elements, {
        id: "decision", bounds: { x: inch, y: 3 * inch, width: 5 * inch, height: inch },
        content: { kind: "link_slot", slotKey: "status" },
      }],
    } },
    { op: "bind", slot: {
      slotKey: "status", sourceDoc: "metrics", sourceRev,
      value: { kind: "errorCode", value: "#DIV/0!" },
    } },
  ],
});
console.log(slides.audit({ state: candidate.state }));
```

The revision above is illustrative. In production, read from the planned
source revision and preserve the Link scalar (`blank`, `text`, `bool`,
`floatBits`, `i64Decimal` or `errorCode`). Asset slots take a text asset URI.
The draft retains the error for inspection; SVG rendering and PowerPoint
export refuse with `ErrorValueBlocked` and
`details: { slotKey: "status", errorCode: "#DIV/0!" }`, even on partial export.
Use a detached candidate or `branchAt` before replacing a published head.

Pass `diff.changedInputs` and `diff.recomputedDependents` to Link after the
host computes the target revision. Named selectors use `mayotray.slides`.
A new source revision can change `diffRevisions` without changing SVG text.
Keep delivery cursors outside deck rows. Retain the delivery request ID,
mapping version and both revisions, verify the settled Cut, and append a
`UseLog` record before releasing the artifact.

## Replay native history

```ts
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableSlides } from "@mayotray/slides";

const deck = createDurableSlides({
  wasm: compileBuild(loadSlidesWasm()),
  store: {
    doc: "review", actor: "fixture", requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), authorize: () => true, sampleContext: () => ctx,
  },
});
await deck.create({ requestId: "init" });
const start = await deck.pin();
await deck.apply({
  requestId: "author", baseTx: start.tx,
  edits: [{ op: "setDeck", deck: state.deck, slides: state.slides }],
});
const end = await deck.pin();
const slice = await deck.slice(start.tx, end.tx, end);
const replay = await deck.reexecute(slice, { start, end });
console.log(replay.grade, await deck.renderDeckSvg({ at: end.tx }));
```

This example uses `@mayotray/brain` and a
disposable store. Any compatible Brain port works. The wrapper forwards
`store.requireBuild`, `store.archive` and `store.resolveKit`. A resolver can
return `createSlidesKit({ wasm: compileBuild(trustedBytes) })` for the requested
build digest. Use independently trusted pins for detached replay. `snapshot`,
rendering, inspection and diagnostics accept `{ at }`; use `diffRevisions({
before, after })` with transaction IDs. `revertTo` creates a new revision.
Read back sealed history before compaction.

## Install the Blood libraries

From your Blood 0.0.30 project, run the following commands. The second package is optional.

```sh
blood pkg add --path blood/mayotray_slides --name mayotray.slides github:mayotray/mayotray@v0.4.0
blood pkg add --path blood/mayotray_slides_pptx --name mayotray.slides.pptx github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

The engines validate supported structures, preserve supplied evidence and
compute deterministic diffs, findings and artifacts. They do not authenticate
sources, fetch assets, measure installed fonts or prove visual equivalence to
PowerPoint. The host owns trusted build and commit pins, authorization,
durability, safe asset resolution and rendering, transport and release policy.
Treat exports as sensitive: hidden slides, speaker notes and native snapshot
data can travel in the file. Redact before exporting; neither hiding content
nor requesting a partial export is redaction.

From the workspace, run `pnpm build`, `pnpm --filter @mayotray/slides test`
and `pnpm --filter @mayotray/slides test:packed`. The packed exercise installs
tarballs offline into an empty npm cache and compares the actual PPTX bytes,
SVG, Link delivery and refusal details, commit digests and detached replay
across Node 24, Bun 1.4 and a browser-targeted bundle without Node globals.
