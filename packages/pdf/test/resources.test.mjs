import { createHash } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { loadEngine } from "@mayotray/host";
import { createPdf, PdfError } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { expect, it } from "vitest";
import { report } from "./publication.mjs";

const wasm = new WebAssembly.Module(loadPdfWasm());
const pdf = createPdf({ wasm });
const engine = loadEngine(wasm);
const layout = (...blocks) => ({ kind: "layout", blocks });
const image = bytes => ({ kind: "image", bytes, width: 100, height: 100, fit: "contain", align: "right" });
const asText = document => Buffer.from(pdf.render(document).bytes).toString("latin1");

function chunk(tag, data) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(tag, 4);
  bytes.set(data, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function png(color = 6, { width = 2, height = 1, depth = 8, interlace = 0, filter = 0, extra = 0, level = 6 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  const channels = [1, 0, 3, 0, 2, 0, 4][color];
  const pixels = Buffer.from([filter, ...Array.from({ length: 2 * channels + extra }, (_, i) => i + 1)]);
  const data = deflateSync(pixels, { level });
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", data.subarray(0, 3)),
    chunk("IDAT", data.subarray(3)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

it("keeps the WinAnsi report byte-identical to the original renderer", () => {
  const { bytes } = pdf.render(report);
  expect(createHash("sha256").update(bytes).digest("hex"))
    .toBe("0ff616c4b434cd2d58d09bd34e66720eede9c0c0964bc8d87acb880f80f7fcdb");
});

it("round-trips split, stored and compressed PNG channels and filters into color and soft mask streams", () => {
  for (const [color, pixels, mask] of [
    [0, [1, 2]], [2, [1, 2, 3, 4, 5, 6]], [4, [1, 3], [2, 4]], [6, [1, 2, 3, 5, 6, 7], [4, 8]],
  ]) {
    for (const filter of [0, 1, 2, 3, 4]) {
      const bytes = png(color, { filter, level: filter ? 6 : 0 });
      const data = asText(layout(image(bytes)));
      const streams = [...data.matchAll(/\/Subtype \/Image [^\n]*\nstream\n([\s\S]*?)\nendstream/g)]
        .map(match => [...inflateSync(Buffer.from(match[1], "latin1"))]);
      expect(streams).toEqual(mask ? [[filter, ...pixels], [filter, ...mask]] : [[filter, ...pixels]]);
      expect(data.includes("/SMask")).toBe(Boolean(mask));
      expect(data).toContain(color === 0 || color === 4 ? "/DeviceGray" : "/DeviceRGB");
      expect(data).toContain("100.0000 0 0 50.0000 464.0000 670.0000 cm /Im1 Do");
    }
  }
});

it("moves a fitted image and its caption together, with SDK and raw base64 parity", () => {
  const block = { ...image(png()), caption: "Proof" };
  const boxes = { kind: "rect", width: 1, height: 580 };
  const doc = layout(boxes, block);
  const result = pdf.render(doc);
  expect(result.pages).toBe(2);
  expect(pdf.inspect(doc)).toEqual({ pages: 2, bytes: result.bytes.length });
  expect(asText(doc)).toMatch(/Page 2 of 2[\s\S]*\/Im1 Do[\s\S]*\(Proof\)/);
  const wire = layout(boxes, { ...block, bytes: block.bytes.toString("base64") });
  expect(engine.run({ v: 1, op: "render", document: wire }, { initialOutputCapacity: 1 })).toEqual({
    v: 1, ok: true, value: { pages: 2, bytes: result.bytes.length, pdfBase64: Buffer.from(result.bytes).toString("base64") },
  });
});

it("refuses bad assets before publishing and remains usable", () => {
  const damaged = png();
  damaged[31] ^= 1;
  for (const [bytes, reason] of [
    [png(3), "pngColorType"], [png(2, { interlace: 1 }), "pngEncoding"], [png(0, { depth: 16 }), "pngEncoding"],
    [png(6, { extra: 1024 }), "pngDeflate"], [png(6, { filter: 5 }), "pngFilter"], [damaged, "pngChunk"],
    [png().subarray(0, -1), "pngData"], [png(0, { width: 4097 }), "imageWidth"],
    [png(0, { width: 4096, height: 4096 }), "imagePixels"], [new Uint8Array(2_097_153), "imageBytes"],
    [Buffer.from("ffd8ffc00011", "hex"), "jpegSegment"], ["!", "imageBase64"],
  ]) {
    expect(() => pdf.inspect(layout(image(bytes)))).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason }) }));
  }
  for (const [bytes, reason] of [
    ["!", "fontBase64"], [new Uint8Array(4_194_305), "fontBytes"], [new Uint8Array(11), "fontDirectory"],
    [Buffer.from("ttcf12345678"), "fontFormat"], [Buffer.from("000100000001000000000000", "hex"), "fontDirectory"],
  ]) {
    const doc = { ...layout(), fonts: [{ name: "A", bytes }] };
    expect(() => pdf.render(doc)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason }) }));
  }
  expect(() => pdf.render(layout({ kind: "text", font: "Missing", text: "x" })))
    .toThrow(expect.objectContaining({ code: "Unsupported", details: { reason: "unknownFont" } }));
  expect(() => pdf.render(layout({ ...image(png()), fit: "cover" }))).toThrow(PdfError);
  expect(pdf.inspect(report).pages).toBe(2);
});

it("identifies exact page, block and UTF-8 byte budgets on both ABI verbs and the SDK", () => {
  for (const [document, reason, observed, limit] of [
    [layout(...Array(256).fill({ kind: "pageBreak" })), "pages", 257, 256],
    [layout(...Array(4100).fill({ kind: "rule" })), "blocks", 4100, 4096],
    [layout({ kind: "text", text: "é".repeat(32769) }), "stringBytes", 65538, 65536],
  ]) {
    const refusal = { code: "LimitExceeded", details: { reason, observed, limit } };
    for (const op of ["render", "inspect"]) {
      expect(engine.run({ v: 1, op, document })).toEqual({ v: 1, ok: false, ...refusal });
      expect(() => pdf[op](document)).toThrow(expect.objectContaining(refusal));
    }
  }
});

it("publishes the 6,000-row wrapped statement in compact mode without changing comfortable defaults", () => {
  const table = { kind: "table", headers: ["Account", "Description", "Debit", "Credit", "Balance"], right: [2, 3, 4],
    rows: Array.from({ length: 6000 }, (_, i) => [`${1000 + i}`, `Operating expense account ${i % 97}`, "150", "50", "100"]) };
  expect(() => pdf.inspect(layout(table))).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
  const compact = layout({ ...table, density: "compact" });
  const { bytes, pages } = pdf.render(compact);
  expect(pages).toBe(231);
  const text = Buffer.from(bytes).toString("ascii");
  expect(text.match(/\(Account\) Tj/g)).toHaveLength(pages);
  expect(text).toContain("(6999) Tj");
  expect(() => pdf.inspect(layout({ ...table, rows: [], density: "other" }))).toThrow(PdfError);
});
