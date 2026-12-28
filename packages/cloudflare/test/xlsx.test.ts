import { readFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import type { Addr, Cell, Snapshot } from "@mayotray/sheet";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { createXlsxCodec as cloudflareCodec } from "@mayotray/cloudflare/xlsx";

const wasm = readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/sheet_xlsx.wasm")));
const module = new WebAssembly.Module(wasm);
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const a1 = { sheetId: 7, row: 1, col: 1 };
const addr = (col: number): Addr => ({ ...a1, col });
const state: Snapshot = {
  schema: 1, engine: "mayotray.sheet/1", tx: "9007199254740993", calcTx: "9007199254740993",
  ctx, locale: "en", dateSystem: "1900",
  sheets: [{ sheetId: 7, name: "δοκιμή & 😀" }, { sheetId: 2, name: "Other" }],
  names: [{ name: "Factor", formula: "=2" }],
  cells: [
    { sheetId: 2, row: 1, col: 1, input: "'001", kind: "literal", value: ["text", "001"], anchor: null },
    { ...a1, input: "=A2*Factor", kind: "formula", value: ["number", "4018000000000000"], anchor: null },
    { ...addr(2), input: "={1,2}", kind: "formula", value: ["number", "3ff0000000000000"], anchor: null },
    { ...addr(3), input: null, kind: "spill", value: ["number", "4000000000000000"], anchor: addr(2) },
    { ...a1, row: 2, input: "3", kind: "literal", value: ["number", "4008000000000000"], anchor: null },
    { ...a1, row: 3, input: "-0", kind: "literal", value: ["number", "8000000000000000"], anchor: null },
    { ...a1, row: 4, input: "=1/0", kind: "formula", value: ["error", "#DIV/0!"], anchor: null },
    { ...a1, row: 5, input: "=\"\"", kind: "formula", value: ["text", ""], anchor: null },
    { ...a1, row: 6, input: "TRUE", kind: "literal", value: ["boolean", true], anchor: null },
  ],
  spills: [{ ...addr(2), height: 1, width: 2 }],
};

function externalXlsx(): Buffer {
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
  const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const parts = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
    </Types>`,
    "_rels/.rels": `<Relationships xmlns="${pkg}">
      <Relationship Type="${rel}/officeDocument" Id="book" Target="xl/workbook.xml"/>
    </Relationships>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${pkg}">
      <Relationship Type="${rel}/worksheet" Id="tab" Target="worksheets/sheet1.xml"/>
    </Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${rel}">
      <sheets><sheet r:id="tab" sheetId="7" name="External"/></sheets>
    </workbook>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${main}"><sheetData><row r="1">
      <c r="C1"><f>1+2</f></c>
      <c r="A1"><f ca="1">3+4</f><v>99</v></c>
      <c r="B1"><f>3-3</f><v>0</v></c>
    </row></sheetData></worksheet>`,
  };
  let offset = 0;
  const local = [];
  const directory = [];
  for (const [path, text] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    offset += header.length + name.length + data.length;
    local.push(header, name, data);
    directory.push(entry, name);
  }
  const central = Buffer.concat(directory);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(directory.length / 2, 8);
  footer.writeUInt16LE(directory.length / 2, 10);
  footer.writeUInt32LE(central.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, central, footer]);
}

it("executes the standalone ABI v1 and rejects a module with the wrong entry point", () => {
  expect(cloudflareCodec).toBe(createXlsxCodec);
  expect(wasm.equals(loadXlsxWasm())).toBe(true);
  const compat = readFileSync(new URL(import.meta.resolve("@mayotray/cloudflare/wasm/sheet_xlsx.wasm")));
  expect(compat.equals(wasm)).toBe(true);
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(Object.fromEntries(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))).toEqual({
    memory: "memory",
    __wasm_call_ctors: "function",
    __blood_last_trap_ptr: "function",
    blood_alloc: "function",
    blood_free: "function",
    mayotray_sheet_xlsx_run: "function",
  });
  expect(createXlsxCodec(module).info()).toEqual({ abi: 1, engine: "mayotray.sheet.xlsx/1" });
  const other = Buffer.from(wasm);
  other.write("mayotray_sheet_badx_run", other.indexOf("mayotray_sheet_xlsx_run"));
  expect(() => createXlsxCodec(new WebAssembly.Module(other))).toThrow("EngineProtocol");
});

it("round-trips portable formulas, exact values, names, spills, and revision strings", () => {
  const codec = createXlsxCodec(module);
  const bytes = codec.export(state);
  expect(Array.from(new Uint8Array(bytes, 0, 4))).toEqual([0x50, 0x4b, 3, 4]);
  expect(codec.import(bytes, ctx)).toEqual({ snapshot: state, staleFormulaCells: [] });
  expect(createXlsxCodec(module).export(state)).toEqual(bytes);
  const nextContext = { ...ctx, clockMs: "2" };
  expect(codec.import(bytes, nextContext).snapshot).toEqual({ ...state, ctx: nextContext });
});

it("refuses nonzero transaction pins with a different calculation revision on import", () => {
  const codec = createXlsxCodec(module);
  const bytes = codec.export({ ...state, calcTx: "9007199254740992" });
  expect(() => codec.import(bytes, ctx)).toThrow("InvalidWorkbook");
});

it("returns missing and explicitly stale formula caches once in address order without calculating", () => {
  const codec = createXlsxCodec(module);
  const bytes = externalXlsx();
  expect(() => codec.import(bytes, ctx)).toThrow("StaleFormulaCache");
  const result = codec.import(bytes, ctx, { partial: true });
  expect(result.staleFormulaCells).toEqual([addr(1), addr(3)]);
  expect(result.losses.map(({ code }) => code)).toEqual(["StaleFormulaCache", "StaleFormulaCache"]);
  expect(result.snapshot.cells.map(({ input, value }) => ({ input, value }))).toEqual([
    { input: "=3+4", value: ["blank"] },
    { input: "=3-3", value: ["number", "0000000000000000"] },
    { input: "=1+2", value: ["blank"] },
  ]);
});

it("resizes the output buffer for a large snapshot and respects a ZIP subarray's byte window", () => {
  const codec = createXlsxCodec(module);
  const cells: Cell[] = Array.from({ length: 1100 }, (_, i) => ({
    ...a1, row: i + 1, input: `row ${i} ${"é".repeat(64)}`, kind: "literal",
    value: ["text", `row ${i} ${"é".repeat(64)}`], anchor: null,
  }));
  const snapshot = { ...state, cells, spills: [] };
  const bytes = new Uint8Array(codec.export(snapshot));
  const padded = new Uint8Array(bytes.length + 10).fill(0xff);
  padded.set(bytes, 3);
  expect(codec.import(padded.subarray(3, 3 + bytes.length), ctx)).toEqual({ snapshot, staleFormulaCells: [] });
});

it("fails closed on malformed ZIPs, invalid snapshots, contexts, and oversized frames", () => {
  const codec = createXlsxCodec(module);
  const valid = codec.export(state);
  expect(() => codec.import(Uint8Array.of(0, 1, 2, 3), ctx)).toThrow("InvalidZip");
  expect(() => codec.import(valid, { ...ctx, seed: "01" })).toThrow("InvalidContext");
  expect(() => codec.export({ ...state, sheets: [] })).toThrow("InvalidSheet");
  expect(() => codec.export({ ...state, tx: "00" })).toThrow("InvalidRequest");
  expect(() => codec.import(new Uint8Array(7 * 1024 * 1024), ctx)).toThrow("LimitExceeded");
  expect(codec.import(valid, ctx).snapshot).toEqual(state);
});
