# @mayotray/pdf

An experimental **composed** renderer for deterministic PDF reports. Pass a layout or a native snapshot to one stateless Blood Wasm module. `inspect` measures a document; `render` returns its page count and binary bytes. Neither operation writes files or changes the source.

## Render a report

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
| `sheet` | Each tab starts a fresh page. A full first row of text above data becomes the repeating header; otherwise column letters are used. Publishes cached results, **not** a recalculation. Supply a trusted calculated snapshot. Limits: 32 tabs, A–J, 10,000 rectangular cells including gaps across tabs and a bounded formula-validation budget. |
| `ledger` | Trial balance for all postings, with signed normal-side balances and debit/credit totals per currency. Amounts stay in exact minor units. |

Unpublishable values, including tagged errors in the published content, refuse the export. No value is substituted for missing glyphs.

## Layout and limits

- Flow pages use a 516 × 648 point content area on US Letter. Deck pages are landscape, 864 × 486 points. A document can have at most 256 pages, 4,096 layout blocks and 6,000,000 output bytes.
- Use printable WinAnsi (Windows-1252) text, LF line breaks and at most 65,536 UTF-8 bytes per string. Headers and footers are single lines. `text` supports `Helvetica`, `Helvetica-Bold`, `Times-Roman` and `Courier`, integer sizes 7–48 points, and `left`, `center` or `right` alignment.
- `table` takes 1–10 `headers`, matching string `rows`, and optional zero-based `right` column indices. A row with its repeated header, a `callout` or a chart must fit one page. `bars` takes 1–20 matching single-line `labels` (130 points wide) and nonnegative integer `values` up to 1,000,000,000.
- `rule` and `pageBreak` need only `kind`. A `rect` takes positive integer `width` and `height` in points that fit the content area.
- This is a bounded export, not a PDF reader or a lossless conversion of arbitrary files. Unsupported content refuses rather than enabling a partial mode. `PdfError.code` is `InvalidRequest`, `InvalidSnapshot`, `Unsupported`, `LimitExceeded` or `UnsupportedVersion`. ABI v1 canonical JSON budgets apply, including 8 MiB per frame and base64 overhead in the render reply.

## Interfaces

`pdf.info()` discovers `mayotray.pdf` via `mayotray_run`. The `inspect` and `render` ABI requests are `{v:1,op,document}`. Both results include `pages` and the numeric `bytes` count; `render` also carries `pdfBase64`. The SDK decodes this into a fresh `Uint8Array`. Descriptors in `@mayotray/pdf/tools.json` expose `mayotray.pdf.inspect` and `mayotray.pdf.render`; the host stores the artifact and returns a bounded `bytesRef` instead of embedding it in tool output.

```sh
mayotray inspect report.json --kind pdf --json
mayotray render report.json --out receipts.pdf --json
```

Blood 0.0.26 source installation (use a revision containing the package; the versioned command is for a matching release):

```sh
blood pkg add --path blood/mayotray_pdf --name mayotray.pdf github:mayotray/mayotray@v0.1.0
```

## Trust Boundary

The engine measures and renders the supplied data deterministically. It owns no journal, storage, clock, network access or Link cursor. The host must authenticate inputs, pin builds and revisions, replay trusted history, check settled bindings and record a Use before external release. Preserve typed errors rather than turning them into printable text. Storage, access control, transport, retention, redaction and approval of the final artifact remain host policy. A rendered report does not prove the underlying business facts.

## Verify the output

The renderer writes PDF 1.7 with fixed object order, byte offsets, standard Type 1 fonts and no time or random metadata. Blood's `pdf` writer assembles existing pages, so this engine emits new pages directly and runs `pdf.parse_doc` and `pdf.check_doc` before returning them.

After `pnpm build`, run `node packages/conformance/test/pdf-oracle.mjs` at the workspace root with `qpdf`, Poppler utilities and Bun 1.4 installed. Pass an output directory to retain the generated PDFs and PNGs. The oracle checks syntax, page counts, extracted text, visible contrast and margins, then compares every byte with a second render under Bun.
