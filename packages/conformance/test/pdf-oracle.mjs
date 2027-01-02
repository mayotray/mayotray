import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoc } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createPdf } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { createWorkbook } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { illustratedInvoice, verifyInvoice } from "./pdf-invoice.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const filename = `release_${"ad57046abdfc109e".repeat(12)}.csv`;
const pdf = createPdf({ wasm: loadPdfWasm() });
const invoice = {
  kind: "layout", header: "FIELDWORK   /   DESIGN OFFICE", footer: "Accounts receivable     /     January 2026",
  blocks: [
    { kind: "text", text: "Invoice   0418", size: 34, font: "Helvetica-Bold" },
    { kind: "text", text: "Issued 12 January 2026     /     Due 11 February 2026", size: 12 },
    { kind: "rule" },
    { kind: "text", text: "BILL TO", font: "Helvetica-Bold", size: 9 },
    { kind: "text", text: "Café de la Côte — Élodie’s studio", size: 19, font: "Times-Roman" },
    { kind: "table", headers: ["Service", "Days", "Rate", "Amount"], right: [1, 2, 3], rows: [
      ["Discovery", "3", "€640", "€1,920"], ["Illustration", "6", "€520", "€3,120"],
      ["Production", "2", "€460", "€920"], ["Press checks", "1", "€390", "€390"],
    ] },
    { kind: "text", text: "Total due     €6,350", font: "Helvetica-Bold", size: 20, align: "right" },
    { kind: "callout", text: "Please include reference 0418 with your transfer. Thank you for working with us." },
    { kind: "text", text: "Delivery record", size: 12, font: "Helvetica-Bold" },
    { kind: "text", text: filename, font: "Courier", size: 9 },
  ],
};

function authored(kit, edits) {
  const { state } = kit.init({ ctx });
  return kit.apply({ state, baseTx: state.tx, ctx, edits }).state;
}

function proposal() {
  const block = (kind, text) => ({ id: kind, kind, rows: [[{ kind: "literal", text }]] });
  return authored(createDoc({ wasm: loadDocWasm() }), [{
    op: "setTemplate", root: { kind: "document", title: "Restoring the harbour" },
    nodes: [{ id: "design", title: "Design proposal", kind: "section", blocks: [
      block("paragraph", "Provide sheltered seating on the eastern quay and a step-free approach to the water."),
      block("callout", "Review the proposed route with residents before starting construction."),
    ] }],
  }]);
}

function deck() {
  const text = (text, size, bold = false) =>
    ({ kind: "text_box", textAlign: "left", runs: [{ text, size: String(size * 12700), bold }] });
  const slide = (id, contents) => ({ id, notes: "Private notes", elements: contents.map((content, i) => ({
    id: `${id}-${i}`, bounds: { x: 500000, y: 500000 + i * 1000000, width: 10000000, height: 900000 }, content,
  })) });
  return authored(createSlides({ wasm: loadSlidesWasm() }), [{
    op: "setDeck", deck: { title: "Board review" }, slides: [
      slide("growth", [
        text("Quarterly growth", 32, true), text("Net new memberships by region", 17),
        { kind: "chart_spec", plot: "bar", series: [
          { name: "Central", values: ["164"] }, { name: "East", values: ["132"] },
          { name: "West", values: ["116"] }, { name: "South", values: ["88"] },
        ] },
        text("Central and East accounted for 296 of the 500 new memberships.", 14),
      ]),
      slide("planning", [
        text("Next quarter", 32, true), text("Approve two additional service desks in the Central region.", 18),
      ]),
    ],
  }]);
}

function journal() {
  const entries = [["cash", "asset"], ["receivables", "asset"], ["sales", "income"], ["printing", "expense"]];
  const post = (id, debit, credit, amount) => ({ op: "post", id, date: "2026-01-12", lines: [
    { accountId: debit, side: "debit", currency: "EUR", amount },
    { accountId: credit, side: "credit", currency: "EUR", amount },
  ] });
  return authored(createLedger({ wasm: loadLedgerWasm() }), [
    ...entries.map(([id, kind]) => ({ op: "createAccount", id, kind, currency: "EUR" })),
    post("issue", "receivables", "sales", "635000"), post("payment", "cash", "receivables", "425000"),
    post("cost", "printing", "cash", "120000"),
  ]);
}

async function sheet() {
  const book = createWorkbook({ module: loadSheetWasm("tier3_full"), sampleContext: () => ctx });
  await book.create({ requestId: "open" });
  const rows = [["Shipment", "Units", "Rate", "Value"], ...Array.from({ length: 60 }, (_, i) =>
    [`Batch-${101 + i}`, String(i + 3), "17", `=B${i + 2}*C${i + 2}`])];
  await book.apply({ baseTx: "0", requestId: "loads", edits: rows.flatMap((row, i) =>
    row.map((input, j) => ({ op: "set", sheetId: 1, row: i + 1, col: j + 1, input }))) });
  return (await book.snapshot()).state;
}

async function scaledSheet() {
  const book = createWorkbook({ module: loadSheetWasm("tier3_full"), sampleContext: () => ctx });
  await book.create({ requestId: "open" });
  await book.apply({
    baseTx: "0", requestId: "amounts",
    edits: [
      ["Revenue", "1234567.891", '$#,##0.0,,"M"'],
      ["Cost", "-845000", '$#,##0.0,"K"'],
      ["Rounding", "999950", '#,##0.0,"K"'],
      ["Unscaled", "1234567.891", '#,##0.0","'],
      ["Decimal", "1234.5", ".00"],
      ["Share", "0.125", ".0%"],
      ["Amount", "1234.5", "$.00"],
      ["Signed", "-1234567.891", '.0,,"M";(.0,,"M")'],
      ["Half", "1.005", "0.00"],
    ].flatMap(([label, input, format], i) => {
      const addr = { sheetId: 1, row: i + 1, col: 2 };
      return [
        { op: "set", ...addr, col: 1, input: label },
        { op: "set", ...addr, input },
        { op: "setFormat", ...addr, height: 1, width: 1, format },
        { op: "set", ...addr, col: 3, input: `=TEXT(B${addr.row},"${format.replaceAll('"', '""')}")` },
      ];
    }),
  });
  return (await book.snapshot()).state;
}

function raster(file, page) {
  const data = execFileSync("pdftoppm", ["-gray", "-singlefile", "-r", "72", "-f", String(page), file]);
  const [head, w, h] = /^P5\n(\d+) (\d+)\n255\n/.exec(data.subarray(0, 40).toString("ascii"));
  const pixels = data.subarray(head.length);
  assert.equal(pixels.length, Number(w) * Number(h));
  let ink = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i] > 230) continue;
    const x = i % w, y = Math.floor(i / w);
    assert(x >= 44 && x < w - 44 && y >= 24 && y < h - 24, `ink outside margins: ${file} page ${page}`);
    if (y >= 65 && y < h - 65) ink++;
  }
  assert(ink > 500, `empty body: ${file} page ${page}`);
  const boxes = text("pdftotext", "-bbox", "-f", String(page), "-l", String(page), file, "-");
  const words = [...boxes.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]+)</g)];
  assert(words.length > 0 && words.length === boxes.split("<word ").length - 1);
  for (const match of words) {
    const [, left, top, right, bottom, word] = match;
    let min = 255, max = 0;
    for (let y = Math.floor(top); y < Math.ceil(bottom); y++) {
      for (let x = Math.floor(left); x < Math.ceil(right); x++) {
        const shade = pixels[y * w + x];
        min = Math.min(min, shade);
        max = Math.max(max, shade);
      }
    }
    assert(max - min > 45, `no visible contrast for "${word}" in ${file} page ${page}`);
  }
}

const text = (command, ...args) => execFileSync(command, args, { encoding: "utf8" });
const normalize = s => s.replaceAll(/\s+/g, "");
const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), "mayotray-pdf-"));
const compare = process.argv[3] === "--compare";
mkdirSync(out, { recursive: true });
try {
  for (const [name, document, pages, expected] of [
    ["invoice", invoice, 1, ["Invoice 0418", "Café de la Côte — Élodie’s studio", "Total due €6,350", filename]],
    ["invoice-unicode-image", illustratedInvoice(), 1, ["Invoice 0418", "Total due €5,960"]],
    ["proposal", { kind: "doc", snapshot: proposal() }, 1, ["Restoring the harbour", "Design proposal", "eastern quay"]],
    ["board", { kind: "slides", snapshot: deck(), header: "MEMBERSHIP   /   BOARD REVIEW", footer: "Operations   /   Q4" },
      2, ["Quarterly growth", "Central", "164", "Next quarter", "service desks"]],
    ["statement", { kind: "ledger", snapshot: journal(), header: "FIELDWORK   /   FINANCE", footer: "January 2026" },
      1, ["Trial balance", "receivables", "210000", "305000", "1180000"]],
    ["shipments", { kind: "sheet", snapshot: await sheet(), header: "DISTRIBUTION   /   SHIPMENT REGISTER" },
      3, Array.from({ length: 60 }, (_, i) => `Batch-${101 + i} ${i + 3} 17 ${(i + 3) * 17}`)],
    ["scaled-sheet", { kind: "sheet", snapshot: await scaledSheet(), header: "FINANCE   /   REVENUE SUMMARY" },
      1, ["Revenue $1.2M $1.2M", "Cost -$845.0K -$845.0K", "Rounding 1,000.0K 1,000.0K",
        "Unscaled 1,234,567.9, 1,234,567.9,", "Decimal 1234.50 1234.50", "Share 12.5% 12.5%",
        "Amount $1234.50 $1234.50", "Signed (1.2M) (1.2M)", "Half 1.01 1.01"]],
  ]) {
    const { bytes, pages: count } = pdf.render(document);
    assert.equal(count, pages, name);
    assert.deepEqual(pdf.inspect(document), { bytes: bytes.length, pages });
    const file = join(out, `${name}.pdf`);
    if (compare) {
      assert(Buffer.from(bytes).equals(readFileSync(file)), `runtime mismatch: ${name}`);
      continue;
    }
    writeFileSync(file, bytes);
    text("qpdf", "--check", file);
    if (name === "invoice-unicode-image") verifyInvoice(file, pdf, document.fonts);
    const info = text("pdfinfo", file);
    assert.match(info, /^PDF version:\s+1\.7$/m);
    assert.equal(Number(/^Pages:\s+(\d+)$/m.exec(info)[1]), pages);
    const content = text("pdftotext", "-layout", "-enc", "UTF-8", file, "-");
    assert(!content.includes("Private notes"));
    for (const phrase of expected) assert(normalize(content).includes(normalize(phrase)), `${name}: missing ${phrase}`);
    for (let page = 1; page <= pages; page++) {
      const body = content.split("\f")[page - 1];
      assert(body.includes(`Page ${page} of ${pages}`));
      if (name === "shipments") assert.match(body, /Shipment\s+Units\s+Rate\s+Value/);
      raster(file, page);
    }
    if (process.argv[2]) execFileSync("pdftoppm", ["-png", "-r", "120", file, join(out, name)]);
    console.log(`${name}: ${count} pages, ${bytes.length} bytes; structure, text and raster OK`);
  }
  if (!compare) {
    execFileSync(process.env.MAYOTRAY_BUN ?? "bun", [import.meta.filename, out, "--compare"], { stdio: "inherit" });
    console.log("PDF bytes match across Node and Bun");
  }
} finally {
  if (!process.argv[2]) rmSync(out, { recursive: true, force: true });
}
