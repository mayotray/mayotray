import { createPdf, type Document } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { expect, it } from "vitest";

const pdf = createPdf({ wasm: loadPdfWasm() });
const snapshot = {
  schema: 1, engine: "mayotray.sheet/1", tx: "1", calcTx: "1", locale: "en", dateSystem: "1900",
  ctx: { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" },
  sheets: [{ sheetId: 1, name: "Report" }], names: [], spills: [],
} as const;

it("renders formatted Sheet numbers as the same PDF as the displayed report", () => {
  const data = [
    [46000.5, "yyyy-mm-dd hh:mm", "2025-12-09 12:00"],
    [0.25, "0%", "25%"],
    [1234567.5, "$#,##0.00", "$1,234,567.50"],
  ] as const;
  const cells = data.map(([n], i) => {
    const bits = Buffer.alloc(8);
    bits.writeDoubleBE(n);
    return { sheetId: 1, row: i + 1, col: 1, input: String(n), kind: "literal", anchor: null, value: ["number", bits.toString("hex")] };
  });
  const formats = data.map(([, format], i) => ({ sheetId: 1, row: i + 1, col: 1, format }));
  const sheet: Document = { kind: "sheet", snapshot: { ...snapshot, cells, formats } };
  const expected = pdf.render({ kind: "layout", blocks: [
    { kind: "text", text: "Report", size: 22, font: "Helvetica-Bold" },
    { kind: "table", headers: ["A"], rows: data.map(([, , display]) => [display]), right: [0] },
  ] });
  expect(pdf.render(sheet)).toEqual(expected);
  expect(pdf.inspect(sheet)).toEqual({ pages: expected.pages, bytes: expected.bytes.length });
});

it("refuses a missing formula cache before publication and a tagged error after recalculation", () => {
  for (const [value, code] of [[["blank"], "InvalidSnapshot"], [["error", "#DIV/0!"], "Unsupported"]] as const) {
    const cells = [{ sheetId: 1, row: 1, col: 1, input: "=1/0", kind: "formula", anchor: null, value }];
    const sheet: Document = { kind: "sheet", snapshot: { ...snapshot, cells } };
    expect(() => pdf.inspect(sheet)).toThrowError(expect.objectContaining({ code }));
    expect(() => pdf.render(sheet)).toThrowError(expect.objectContaining({ code }));
  }
});
