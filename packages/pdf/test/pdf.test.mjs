import { canonical, loadEngine } from "@mayotray/host";
import { createPdf, PdfError } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { expect, it } from "vitest";
import { report } from "./publication.mjs";

it("renders identical bytes via the SDK and a retried ABI v1 frame", () => {
  const wasm = loadPdfWasm();
  const module = new WebAssembly.Module(wasm);
  const pdf = createPdf({ wasm });
  expect(pdf.info()).toEqual({ abi: 1, kit: "mayotray.pdf", schema: 1, capabilities: ["inspect", "render"], hooks: [] });
  const original = canonical(report);
  const result = pdf.render(report);
  expect(result.pages).toBe(2);
  expect(pdf.inspect(report)).toEqual({ pages: result.pages, bytes: result.bytes.length });
  expect(createPdf({ wasm: module }).render(report)).toEqual(result);
  expect(loadEngine(module).run({ v: 1, op: "render", document: report }, { initialOutputCapacity: 1 })).toEqual({
    ok: true, v: 1, value: { pages: 2, bytes: result.bytes.length, pdfBase64: Buffer.from(result.bytes).toString("base64") },
  });
  expect(canonical(report)).toBe(original);
});

it("refuses malformed, unsupported and noncanonical documents without poisoning the next render", () => {
  const pdf = createPdf({ wasm: loadPdfWasm() });
  const before = pdf.render(report);
  for (const document of [
    { ...report, op: "info" }, { ...report, header: "One\nTwo" },
    { kind: "doc", snapshot: {} }, { kind: "layout", blocks: [{ kind: "text", text: "漢" }] },
    { kind: "layout", blocks: [{ kind: "text", text: "x".repeat(65_537) }] },
    { kind: "layout", blocks: [{ kind: "table", headers: ["One"], rows: [["A", "B"]] }] },
    { kind: "layout", blocks: [{ kind: "bars", values: [1.5], labels: ["A"] }] },
    { kind: "layout", blocks: [{ kind: "rect", width: 0, height: 12 }] },
  ]) {
    expect(() => pdf.render(document)).toThrow(PdfError);
    expect(() => pdf.inspect(document)).toThrow(PdfError);
  }
  expect(pdf.render(report)).toEqual(before);
});

it("renders sheet snapshots from any pinned time zone and refuses unknown ones", () => {
  const pdf = createPdf({ wasm: loadPdfWasm() });
  const book = timeZone => ({
    kind: "sheet",
    snapshot: {
      schema: 1, engine: "mayotray.sheet/1", tx: "0", calcTx: "0", locale: "en", dateSystem: "1900",
      ctx: { clockMs: "1710052200000", seed: "1", timeZone, tzVersion: "2026e" },
      sheets: [{ sheetId: 1, name: "Sheet1" }], names: [], spills: [],
      cells: [{ sheetId: 1, row: 1, col: 1, kind: "literal", input: "Total", anchor: null, value: ["text", "Total"] }],
    },
  });
  const utc = pdf.render(book("UTC"));
  for (const timeZone of ["America/Chicago", "+05:30"]) {
    expect(pdf.inspect(book(timeZone))).toEqual({ pages: utc.pages, bytes: utc.bytes.length });
    expect(pdf.render(book(timeZone))).toEqual(utc);
  }
  for (const timeZone of ["America/Unknown", "+25:00"]) {
    expect(() => pdf.render(book(timeZone))).toThrowError(expect.objectContaining({ code: "InvalidSnapshot" }));
  }
});
