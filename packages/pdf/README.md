# @mayotray/pdf

An experimental **composed** renderer for deterministic PDF reports. Pass a layout or a native snapshot to one stateless Blood Wasm module. `inspect` measures a document; `render` returns its page count and binary bytes. Neither operation writes files or changes the source.

## Render a report

Install the SDK with `npm install @mayotray/pdf`.

```ts
import { createPdf, type Document } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { writeFileSync } from "node:fs";

const pdf = createPdf({ wasm: loadPdfWasm() });
const report: Document = {
  kind: "layout", header: "Operations", footer: "Internal",
  blocks: [
    { kind: "text", text: "Quarterly receipts", font: "Helvetica-Bold", size: 18 },
    { kind: "rule" },
    { kind: "table", headers: ["Period", "Receipts"], rows: [["Q1", "42"], ["Q2", "57"]], right: [1] },
    { kind: "bars", labels: ["Q1", "Q2"], values: [42, 57] },
    { kind: "callout", text: "Q2 exceeded Q1 by 15." },
  ],
};
const measured = pdf.inspect(report); // { pages: number, bytes: number }
const { pages, bytes } = pdf.render(report);
if (pages !== measured.pages || bytes.length !== measured.bytes) throw new Error("Size mismatch");
writeFileSync("receipts.pdf", bytes, { flag: "wx" });
```

For a browser, import only the root and supply a `WebAssembly.Module` or the bytes of `@mayotray/pdf/wasm/mayotray_pdf.wasm`. The root also exports `pdfWasmUrl` when the runtime exposes a usable module URL. Loading the asset is the caller's responsibility.

## Unicode invoices and images

Supply the font program and images with each request. The renderer does not discover system fonts, download assets or carry built-in font files.

```ts
import { readFileSync } from "node:fs";

const invoice: Document = {
  kind: "layout",
  fonts: [{ name: "Body", bytes: readFileSync("regular.ttf") }],
  font: "Body",
  header: "Łódź — faktura",
  blocks: [
    { kind: "image", bytes: readFileSync("mark.png"), width: 96, height: 48, align: "right" },
    { kind: "text", font: "Helvetica-Bold", text: "Invoice 0418", size: 24 },
    { kind: "text", text: "ł/ż Ω/π Привет", size: 16 },
    { kind: "table", density: "compact", headers: ["Usługa", "Kwota"], rows: [["Projekt", "€210"]], right: [1] },
    { kind: "image", bytes: readFileSync("proof.jpg"), width: 516, height: 140, fit: "contain", caption: "Próba" },
  ],
};
writeFileSync("invoice.pdf", pdf.render(invoice).bytes, { flag: "wx" });
```

- `fonts` accepts up to 8 `{ name, bytes }` entries. Use unique nonblank names of at most 128 UTF-8 bytes, distinct from the four standard fonts. `bytes` is a `Uint8Array` or standard padded base64 string, not a URL. The document's `font` covers headers, footers, body text and native projections. Layout `text`, `table`, `callout`, `bars` and image captions can override it with `font`. Automatic page numbers use a standard font.
- Use a standalone TrueType font (sfnt `0x00010000` or `true`, TrueType outlines, Unicode cmap format 4 or 12, at most 4 MiB per font). No collections, CFF outlines, font fallback, shaping, bidirectional reordering or synthetic styles. Text is laid out in scalar order using horizontal advances rounded to thousandths of an em. A missing glyph refuses with `Unsupported` and `{ reason: "missingGlyph", font, codePoint }` rather than drawing a replacement. Supply a font covering every printed character, including spaces and punctuation.
- Each used face embeds the **whole** font compressed as `/FontFile2`. A Type0 font references a CIDFontType2, used widths, a CID-to-glyph map and a UTF-16BE `/ToUnicode` map. Distinct characters can share an outline without losing their identity. If size matters, subset the font before supplying it and ensure it is licensed for that use.
- Images accept the same `bytes` representations, at most 2 MiB each, at most 4,096 pixels per side and 4,194,304 pixels **in total**. The signature selects baseline/progressive 8-bit grayscale or three-component JPEG, or non-interlaced 8-bit grayscale, grayscale+alpha, RGB or RGBA PNG. PNG alpha becomes a soft mask. Palette, `tRNS`, animation, CMYK and interlacing are unsupported. Pixels are placed in stored orientation; normalize orientation and color profiles beforehand.
- `width` and `height` are required positive integer point bounds inside the flow area. `fit: "contain"` preserves the aspect ratio. `align` chooses `left` (default), `center` or `right` within the page body. The fitted image and optional single-line `caption` stay on the same page. A block too tall for an empty page refuses.

## Native documents

The same binary composes `mayotray.doc` for resolved document content, `mayotray.slides` for decks, `mayotray.sheet` for worksheet values and `mayotray.ledger` for accounting reports. Supply the SDK's canonical **state object**, not a receipt, JSON string, external file or history bundle. Choose the matching `kind` and optionally add `header` and `footer`. The native engines own their domain semantics.

```ts
import { createSheetKit } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";

const kit = createSheetKit(loadSheetWasm("tier0_calc"));
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.apply({
  ...kit.init({ ctx, names: [] }), ctx, baseTx: "0",
  edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "=42+57" }],
});
const worksheet = pdf.render({ kind: "sheet", snapshot: state, header: "Receipts" });
```

Each projection is a report, not a replica of an editor view:

| Source | Published content |
| --- | --- |
| `doc` | Resolved titles, headings, paragraphs, lists, callouts and tables. Assets are unsupported. Deck nodes start new pages. |
| `slides` | Landscape handout of visible slides, in order. Each starts a fresh page. Reflows uniform text runs, scalar slots, rectangles, tables and integer bar series. It does not reproduce positions, colors, master backgrounds or speaker notes. Other shapes, plots, mixed face/size runs, italics and assets are unsupported. |
| `sheet` | Each tab starts a fresh page. A full first row of text above data becomes the repeating header; otherwise column letters are used. Publishes cached results with Sheet display formats on body cells and headers, **not** a recalculation. Supply a trusted calculated snapshot. Missing formula or spill caches, masked numbers (`###`), and formats that hide a number or nonempty text refuse export. Limits: 32 tabs, A–J, **10,000 rectangular slots across tabs**, and a bounded formula-validation budget. |
| `ledger` | Trial balance for all postings, with signed normal-side balances and debit/credit totals per currency. Amounts stay in exact minor units. |

Unpublishable values, including tagged errors in the published content, refuse the export. No value is substituted for missing glyphs.

### Export selected worksheets

The slot budget is the sum of `last populated row × last populated column` for
each exported tab, measured from A1. Empty tabs use no slots, but gaps inside
nonempty rectangles count: a single populated J1000 uses all 10,000 slots.
An oversized selection returns `LimitExceeded` before cell values are decoded.

For larger workbooks, calculate the full workbook first, then render separate
scoped snapshots. Keep the original coordinates and cached results, including
cross-sheet formulas; do not delete source tabs and recalculate the scoped copy.
Each render gets its own slot budget.

```ts
function renderTabs(ids: readonly number[]) {
  const selected = new Set(ids);
  const included = ({ sheetId }: { sheetId: number }) => selected.has(sheetId);
  return pdf.render({
    kind: "sheet",
    snapshot: {
      ...state,
      sheets: state.sheets.filter(included),
      cells: state.cells.filter(included),
      spills: state.spills.filter(included),
      names: state.names.filter(name => name.scope === undefined || selected.has(name.scope)),
      ...(state.formats && { formats: state.formats.filter(included) }),
    },
  });
}
```

Pass at least one existing tab ID. If one tab by itself exceeds the budget, use
bounded layout tables for explicit row or column sections rather than dropping
rows from the native export.

## Layout and limits

- Flow pages use a 516 × 648 point content area on US Letter. Deck pages are landscape, 864 × 486 points. A document can have at most 256 pages, 4,096 layout blocks and 6,000,000 output bytes.
- Without a supplied face, use printable WinAnsi (Windows-1252) text. Use LF line breaks and at most 65,536 UTF-8 bytes per text string. Headers and footers are single lines. `text` supports `Helvetica`, `Helvetica-Bold`, `Times-Roman`, `Courier` and named fonts, integer sizes 7–48 points, and `left`, `center` or `right` alignment.
- `table` takes 1–10 `headers`, matching string `rows`, and optional zero-based `right` column indices. `density: "comfortable"` (default) uses 10-point text and 25-point single-line rows; `"compact"` uses 8-point text and 14-point rows. A row with its repeated header, a `callout` or a chart must fit one page. `bars` takes 1–20 matching single-line `labels` (130 points wide) and nonnegative integer `values` up to 1,000,000,000.
- `rule` and `pageBreak` need only `kind`. A `rect` takes positive integer `width` and `height` in points that fit the content area.
- This is a bounded export, not a PDF reader or a lossless conversion of arbitrary files. Unsupported content refuses rather than enabling a partial mode. `PdfError.code` is `InvalidRequest`, `InvalidSnapshot`, `Unsupported`, `LimitExceeded` or `UnsupportedVersion`. For page, block and text limits, `PdfError.details` carries `{ reason, observed, limit }`, for example `{ reason: "pages", observed: 257, limit: 256 }`. The reasons for the other two are `blocks` and `stringBytes`. ABI v1 canonical JSON budgets apply, including 8 MiB per frame **after** base64 expansion in both directions.

## Interfaces

`pdf.info()` discovers `mayotray.pdf` via `mayotray_run`. The `inspect` and `render` ABI requests are `{v:1,op,document,fonts?}`. On the wire, the SDK moves `document.fonts` to the top-level `fonts` array and encodes all font and image `bytes` as standard base64. Both results include `pages` and the numeric `bytes` count; `render` also carries `pdfBase64`. The SDK decodes this into a fresh `Uint8Array`. Descriptors in `@mayotray/pdf/tools.json` expose `mayotray.pdf.inspect` and `mayotray.pdf.render`; the host stores the artifact and returns a bounded `bytesRef` instead of embedding it in tool output.

```sh
mayotray inspect report.json --kind pdf --json
mayotray render report.json --out receipts.pdf --json
```

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_pdf --name mayotray.pdf github:mayotray/mayotray@v0.4.0
```

## Trust Boundary

The engine measures and renders the supplied data deterministically. It owns no journal, storage, clock, network access or Link cursor. The host must authenticate inputs, pin builds and revisions, replay trusted history, check settled bindings and record a Use before external release. Preserve typed errors rather than turning them into printable text. Storage, access control, transport, retention, redaction and approval of the final artifact remain host policy. A rendered report does not prove the underlying business facts.

Supply trusted, licensed assets. Restricted or bitmap-only embedding flags are refused, but the host is responsible for licensing and asset sanitization. The renderer checks font directory bounds, checksums, metrics and mappings; it does not execute or sanitize TrueType bytecode. JPEG frame and scan structure are checked, not entropy-decoded. The original JPEG stream (including any metadata) is passed to the reader as `/DCTDecode`.

## Verify the output

The renderer writes PDF 1.7 with fixed object order and byte offsets, adding no time or random metadata. It emits new pages directly and runs `pdf.parse_doc` and `pdf.check_doc` before returning them. When the checker reaches its unsupported `/DCTDecode` filter, the renderer uses strict page-tree validation alongside its own JPEG checks.

After `pnpm build`, run `node packages/conformance/test/pdf-oracle.mjs` at the workspace root with `qpdf`, Poppler utilities, FFmpeg and Bun 1.4 installed. Supply `MAYOTRAY_PDF_TTF` if DejaVu Sans is not at `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`. Optionally point `MAYOTRAY_PDF_CJK` to a standalone font covering `請求書中文東京`. Pass an output directory to retain the generated PDFs and PNGs. The oracle checks syntax, page counts, byte-exact Unicode extraction, visible word contrast, image colors, transparency and margins, then compares every byte with a second render under Bun.
