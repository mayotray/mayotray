import { createHash } from "node:crypto";
import { createDoc } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createPdf } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { createSheetKit } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
function native(kind, kit, edits) {
  const { state } = kit.apply({ ...kit.init(kind === "sheet" ? { ctx, names: [] } : { ctx }), ctx, baseTx: "0", edits });
  return { kind, snapshot: state };
}

function documents() {
  return [
    { kind: "layout", header: "Review", blocks: [
      { kind: "text", text: "Receipts", font: "Helvetica-Bold" },
      { kind: "table", headers: ["Month", "Amount"], rows: [["June", "52"]], right: [1] },
    ] },
    native("doc", createDoc({ wasm: loadDocWasm() }), [{
      op: "setTemplate", root: { kind: "document", title: "Memo" },
      nodes: [{ kind: "section", id: "q2", title: "Q2", blocks: [
        { kind: "paragraph", id: "memo", rows: [[{ kind: "literal", text: "Receipts" }]] },
      ] }],
    }]),
    native("slides", createSlides({ wasm: loadSlidesWasm() }), [{
      op: "setDeck", deck: { title: "Review" }, slides: [{ id: "cover", elements: [{
        id: "headline", bounds: { x: 457200, y: 457200, width: 5486400, height: 914400 },
        content: { kind: "text_box", textAlign: "left", runs: [{ text: "June receipts" }] },
      }] }],
    }]),
    native("sheet", createSheetKit(loadSheetWasm("tier0_calc")), [
      { op: "set", sheetId: 1, row: 1, col: 1, input: "=50+2" },
    ]),
    native("ledger", createLedger({ wasm: loadLedgerWasm() }), [
      { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
      { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
      { op: "post", id: "sale", date: "2026-06-01", lines: [
        { accountId: "cash", side: "debit", currency: "USD", amount: "5200" },
        { accountId: "sales", side: "credit", currency: "USD", amount: "5200" },
      ] },
    ]),
  ];
}

const examples = run => () => {
  const pdf = createPdf({ wasm: loadPdfWasm() });
  return documents().map(document => ({ input: { document }, output: run(pdf, document) }));
};

export const fixtures = {
  "mayotray.pdf.inspect": examples((pdf, document) => pdf.inspect(document)),
  "mayotray.pdf.render": examples((pdf, document) => {
    const { pages, bytes } = pdf.render(document);
    const bytesRef = `pdf:sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    return { pages, bytes: bytes.length, bytesRef };
  }),
};
