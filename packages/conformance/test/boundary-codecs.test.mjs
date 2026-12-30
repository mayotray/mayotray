import { createRequire } from "node:module";
import { calendarEvent, localDateTime } from "@mayotray/calendar";
import { exportIcs, IcsRefusal } from "@mayotray/calendar/ics";
import * as ubl from "@mayotray/commitments/ubl";
import * as dotenv from "@mayotray/config/dotenv";
import * as toml from "@mayotray/config/toml";
import { DocxError } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import * as dot from "@mayotray/graph/dot";
import * as jgf from "@mayotray/graph/jgf";
import { HostError, loadEngine } from "@mayotray/host";
import * as beancount from "@mayotray/ledger/beancount";
import * as iif from "@mayotray/ledger/iif";
import { createN8nCodec, N8nError } from "@mayotray/pipeline/n8n";
import * as camt053 from "@mayotray/reconcile/camt053";
import * as ofx from "@mayotray/reconcile/ofx";
import { XlsxRefusal } from "@mayotray/sheet/xlsx";
import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
import { createTableCsvCodec, CsvRefusal } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";
import { createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec, PptxError } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import * as todoTxt from "@mayotray/todos/todotxt";
import * as vtodo from "@mayotray/todos/vtodo";
import * as edl from "@mayotray/video/edl";
import * as fcpxml from "@mayotray/video/fcpxml";
import * as otio from "@mayotray/video/otio";
import Ajv2020 from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import { calendarCtx, codecSetup, docxSetup, externalDocx, externalXlsx, sheetCtx, window } from "./tool-fixtures-codecs.mjs";
import { unsupported } from "./tool-fixtures-pipeline.mjs";

const require = createRequire(import.meta.url);
const schemas = new Ajv2020({ strictRequired: true });
const interchange = [
  ["commitments/ubl", ubl, "importUbl", "UblError",
    require("@mayotray/commitments/ubl/tools.json")],
  ["config/dotenv", dotenv, "importDotenv", "ConfigInterchangeError",
    require("@mayotray/config/dotenv/tools.json")],
  ["config/toml", toml, "importToml", "ConfigInterchangeError",
    require("@mayotray/config/toml/tools.json")],
  ["graph/dot", dot, "importDot", "GraphInterchangeError",
    require("@mayotray/graph/dot/tools.json")],
  ["graph/jgf", jgf, "importJgf", "GraphInterchangeError",
    require("@mayotray/graph/jgf/tools.json")],
  ["ledger/beancount", beancount, "importBeancount", "LedgerInterchangeError",
    require("@mayotray/ledger/beancount/tools.json")],
  ["ledger/iif", iif, "importIif", "LedgerInterchangeError",
    require("@mayotray/ledger/iif/tools.json")],
  ["reconcile/camt053", camt053, "importCamt053", "StatementError",
    require("@mayotray/reconcile/camt053/tools.json")],
  ["reconcile/ofx", ofx, "importOfx", "StatementError",
    require("@mayotray/reconcile/ofx/tools.json")],
  ["todos/todotxt", todoTxt, "importTodoTxt", "TodoInterchangeError",
    require("@mayotray/todos/todotxt/tools.json")],
  ["todos/vtodo", vtodo, "importVtodo", "TodoInterchangeError",
    require("@mayotray/todos/vtodo/tools.json")],
  ["video/edl", edl, "importEdl", "VideoInterchangeError",
    require("@mayotray/video/edl/tools.json")],
  ["video/fcpxml", fcpxml, "importFcpxml", "VideoInterchangeError",
    require("@mayotray/video/fcpxml/tools.json")],
  ["video/otio", otio, "importOtio", "VideoInterchangeError",
    require("@mayotray/video/otio/tools.json")],
];

it.each(interchange)("%s publishes schema-backed tools and refuses invalid input as HostError",
  (subpath, sdk, importer, errorName, catalog) => {
    const prefix = `mayotray.${subpath.replace("/", ".")}.`;
    const names = catalog.map(tool => tool.name);
    expect(new Set(names).size).toBe(catalog.length);
    expect(names).toContain(prefix + importer);
    expect(names).toEqual(expect.arrayContaining(Object.keys(sdk)
      .filter(name => name.startsWith("export")).map(name => prefix + name)));
    for (const { name, description, mode, inputSchema, outputSchema } of catalog) {
      expect(name.startsWith(prefix)).toBe(true);
      const verb = name.slice(prefix.length);
      expect(sdk[verb]).toBeTypeOf("function");
      expect(description.trim()).not.toBe("");
      expect(mode).toBe(verb.startsWith("import") ? "read" : "export");
      for (const schema of [inputSchema, outputSchema]) {
        expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
        expect(schema.additionalProperties).toBe(false);
        expect(schemas.compile(schema)({})).toBe(false);
      }
    }
    const error = sdk[errorName];
    expect(error).toBeTypeOf("function");
    expect(() => sdk[importer](null)).toThrow(expect.toSatisfy(caught =>
      caught instanceof HostError && caught instanceof error && caught.name === errorName &&
      typeof caught.code === "string" && caught.details !== null && typeof caught.details === "object"));
  });

it("refuses n8n code nodes by default and discloses partial conversion without running them", () => {
  const codec = createN8nCodec();
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.import(unsupported, options)).toThrow(N8nError);
  }
  const result = codec.import(unsupported, { partial: true });
  expect(result.losses).toContainEqual({ code: expect.any(String), location: expect.any(String), detail: expect.any(String) });
  expect(codec.import(unsupported, { partial: true })).toEqual(result);
  expect(() => codec.export(result.definition)).toThrow(N8nError);
  const exported = codec.export(result.definition, { partial: true });
  expect(exported.losses).toContainEqual({ code: expect.any(String), location: expect.any(String), detail: expect.any(String) });
  expect(codec.export(result.definition, { partial: true })).toEqual(exported);
  expect(() => codec.import({ ...unsupported, nodes: null }, { partial: true })).toThrow(N8nError);
});

it("matches the DOCX ABI v1 wire format and preserves native slot values and provenance", () => {
  const { codec, state } = docxSetup();
  const engine = loadEngine(new WebAssembly.Module(loadDocxWasm()));
  expect(engine.info).toEqual({ abi: 1, kit: "mayotray.doc.docx", schema: 1, capabilities: ["export", "import"], hooks: [] });
  const { bytes, losses } = codec.export(state);
  expect(losses).toEqual([]);
  expect(codec.import(bytes)).toEqual({ snapshot: state, losses: [] });
  const docxBase64 = Buffer.from(bytes).toString("base64");
  expect(engine.run({ v: 1, op: "export", snapshot: state })).toEqual({ v: 1, ok: true, value: { docxBase64, losses: [] } });
  expect(engine.run({ v: 1, op: "import", docxBase64 })).toEqual({ v: 1, ok: true, value: { snapshot: state, losses: [] } });
  expect(engine.run({ v: 1, op: "import", docxBase64, kind: "codec" })).toMatchObject({ ok: false, code: "InvalidRequest" });
});

it("requires opt-in on each lossy Word boundary and never trusts stale native metadata", () => {
  const { sdk, codec, state, withLogo } = docxSetup();
  const plain = codec.import(externalDocx());
  expect(plain.losses).toEqual([]);
  expect(sdk.renderMarkdown({ state: plain.snapshot })).toContain("Edited in Word");
  const comments = externalDocx({ comments: true });
  const stale = externalDocx({ snapshot: state });
  const partial = codec.export(withLogo, { partial: true });
  const loss = { code: expect.any(String), location: expect.any(String), detail: expect.any(String) };
  expect(partial.losses).toEqual([loss]);
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.export(withLogo, options)).toThrow(new DocxError("Unsupported"));
    for (const bytes of [partial.bytes, comments, stale]) {
      expect(() => codec.import(bytes, options)).toThrow(new DocxError("Unsupported"));
    }
  }
  expect(codec.import(partial.bytes, { partial: true })).toEqual({ snapshot: withLogo, losses: partial.losses });
  const staleLoss = { ...loss, code: "StaleSnapshot", location: "word/mayotray.json" };
  for (const [bytes, expectedLoss] of [[comments, loss], [stale, staleLoss]]) {
    const { snapshot, losses } = codec.import(bytes, { partial: true });
    expect(sdk.renderMarkdown({ state: snapshot })).toContain("Edited in Word");
    expect(losses).toContainEqual(expectedLoss);
    expect(codec.import(bytes, { partial: true })).toEqual({ snapshot, losses });
  }
  expect(() => codec.import(partial.bytes.subarray(0, 32), { partial: true })).toThrow(new DocxError("InvalidZip"));
});

it("blocks DOCX publication of #DIV/0! even for unused slots and partial exports", () => {
  const { codec, state } = docxSetup();
  const error = { ...state.doc_slots[0], value: { kind: "errorCode", value: "#DIV/0!" } };
  for (const doc_slots of [[error], [...state.doc_slots, { ...error, slotKey: "unused" }]]) {
    for (const partial of [false, true]) {
      expect(() => codec.export({ ...state, doc_slots }, { partial })).toThrow(expect.objectContaining({
        code: "ErrorValueBlocked", details: expect.objectContaining({ errorCode: "#DIV/0!" }),
      }));
    }
  }
});

it.each([
  ["table", createTableCsvCodec, loadTableCsvWasm],
  ["sheet", createSheetCsvCodec, loadSheetCsvWasm],
])("%s CSV validates the entire file and reports every correction even outside the window", (_, create, load) => {
  const codec = create({ wasm: new WebAssembly.Module(load()) });
  expect(codec.info.kit).toBe("mayotray.csv");
  const input = new TextEncoder().encode("\uFEFFa;b\r\n1\r\n2;\"3;\n4\"\r\n5;6;7");
  const config = { delimiter: ";", header: true, offset: 1, limit: 1 };
  for (const partial of [false, "true", 1, null]) {
    expect(() => codec.scan(input, { ...config, partial })).toThrow(CsvRefusal);
  }
  const expected = {
    header: ["a", "b"], width: 2, rows: [["2", "3;\n4"]], total: 3,
    losses: [
      { code: "Utf8Bom", detail: "Removed UTF-8 BOM", location: "/bytes/1" },
      { code: "RaggedRow", detail: "Padded from 1 to 2 fields", location: "/rows/2" },
      { code: "RaggedRow", detail: "Truncated from 3 to 2 fields", location: "/rows/4" },
    ],
  };
  expect(codec.scan(input, { ...config, partial: true })).toEqual(expected);
  expect(codec.import(input, { delimiter: ";", partial: true }).losses).toEqual(expected.losses);
  expect(() => codec.import(input, { delimiter: ";" })).toThrow(new CsvRefusal("Utf8Bom", "/bytes/1", "Removed UTF-8 BOM"));
  expect(() => codec.import("a,b\n1")).toThrow(new CsvRefusal("RaggedRow", "/rows/2", "Padded from 1 to 2 fields"));
  for (const options of [null, [], { extra: true }, Object.create({ partial: true }), { get partial() { return true; } }]) {
    expect(() => codec.import("a,b\n1", options)).toThrow(new CsvRefusal("InvalidRequest"));
  }
  for (const bad of ['a,b\n1,2\n3,"bad', 'a,b\n1,2\n3,b"ad', 'a,b\n1,2\n3,"b"ad', "x\n\0=1", Uint8Array.of(0xc0, 0x80)]) {
    expect(() => codec.scan(bad, { limit: 0, partial: true })).toThrow(CsvRefusal);
    expect(() => codec.import(bad, { partial: true })).toThrow(CsvRefusal);
  }
});

it("scans exact CSV limits without materializing a native snapshot or bypassing refusals", () => {
  const codec = createTableCsvCodec({ wasm: loadTableCsvWasm() });
  const options = { partial: true, header: false, limit: 1 };
  const page = ("a,".repeat(255) + "z\n").repeat(256);
  expect(codec.scan(page, { ...options, offset: 255 }).rows[0]).toHaveLength(256);
  expect(() => codec.import(page, { header: false, partial: true })).toThrow(new CsvRefusal("LimitExceeded"));
  const maxBytes = ("x".repeat(32_767) + "\n").repeat(32);
  expect(codec.scan(maxBytes, options).total).toBe(32);
  expect(codec.scan("x\n".repeat(10_000), options).total).toBe(10_000);
  expect(codec.scan(`"${'""'.repeat(32_767)}"`, options).rows[0][0]).toHaveLength(32_767);
  for (const over of [maxBytes + "x", "x".repeat(32_768), "x\n".repeat(10_001), ",".repeat(256)]) {
    expect(() => codec.scan(over, options)).toThrow(new CsvRefusal("LimitExceeded"));
  }
  expect(() => codec.scan("x", { limit: 257 })).toThrow(new CsvRefusal("LimitExceeded"));
  expect(codec.scan("x\n1")).toMatchObject({ total: 1, rows: [["1"]] });
});

it("refuses lossy PowerPoint conversions unless both boundaries opt in", () => {
  const slides = createSlides({ wasm: loadSlidesWasm() });
  const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const { state } = slides.apply({
    ...slides.init({ ctx }), baseTx: "0", ctx,
    edits: [{ op: "setSlide", slide: { id: "cover", elements: [{
      id: "label", bounds: { x: 0, y: 0, width: 6000000, height: 400000 },
      content: { kind: "text_box", textAlign: "left", runs: [{ text: "Forecast", size: "228601" }] },
    }] } }],
  });
  const partial = codec.export(state, { partial: true });
  expect(partial.losses).toEqual([{ code: "FontSize", location: "label", detail: expect.any(String) }]);
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.export(state, options)).toThrow(new PptxError("Unsupported"));
    expect(() => codec.import(partial.bytes, options)).toThrow(new PptxError("Unsupported"));
  }
  expect(codec.import(partial.bytes, { partial: true })).toEqual({ snapshot: state, losses: partial.losses });
  expect(() => codec.import(partial.bytes.subarray(0, 32), { partial: true })).toThrow(new PptxError("InvalidZip"));
});

it("requires opt-in to blank stale XLSX caches and reports each deterministic loss", () => {
  const { codec, sheetState } = codecSetup();
  const bytes = externalXlsx();
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.import(bytes, sheetCtx, options)).toThrow(new XlsxRefusal("StaleFormulaCache"));
  }
  expect(() => codec.import({ bytes, ctx: sheetCtx })).toThrow(new XlsxRefusal("StaleFormulaCache"));
  expect(() => codec.import({ bytes, ctx: sheetCtx, partial: false })).toThrow(new XlsxRefusal("StaleFormulaCache"));
  const result = codec.import(bytes, sheetCtx, { partial: true });
  expect(result).toEqual(codec.import({ bytes, ctx: sheetCtx, partial: true }));
  expect(result.staleFormulaCells).toEqual([{ sheetId: 7, row: 1, col: 1 }, { sheetId: 7, row: 1, col: 3 }]);
  expect(result.losses).toEqual(result.staleFormulaCells.map(({ col }) => ({
    code: "StaleFormulaCache", location: `sheet:7/R1C${col}`, detail: expect.any(String),
  })));
  expect(result.snapshot.cells.map(({ input, value }) => ({ input, value }))).toEqual([
    { input: "=3+4", value: ["blank"] },
    { input: "=3-3", value: ["number", "0000000000000000"] },
    { input: "=1+2", value: ["blank"] },
  ]);
  const exported = codec.export(sheetState, { partial: true });
  expect(exported).toEqual({ bytes: codec.export(sheetState), losses: [] });
  expect(codec.import(exported.bytes, sheetCtx, {})).toEqual({ snapshot: sheetState, staleFormulaCells: [], losses: [] });
});

it("does not salvage unsupported, invalid or over-limit XLSX input or output", () => {
  const { codec, sheetState } = codecSetup();
  const malformed = Uint8Array.of(0x50, 0x4b, 3, 4);
  const oversized = new Uint8Array(6 * 1024 * 1024);
  const unsupported = [externalXlsx({ date1904: true }), externalXlsx({ formulaType: "dataTable" })];
  const missingSharedIndex = externalXlsx({ formulaType: "shared" });
  for (const options of [{}, { partial: true }]) {
    expect(() => codec.import(malformed, sheetCtx, options)).toThrow(new XlsxRefusal("InvalidZip"));
    expect(() => codec.import(oversized, sheetCtx, options)).toThrow(new XlsxRefusal("LimitExceeded"));
    expect(() => codec.import(missingSharedIndex, sheetCtx, options)).toThrow(new XlsxRefusal("InvalidCell"));
    expect(() => codec.export({ ...sheetState, sheets: [] }, options)).toThrow(new XlsxRefusal("InvalidSheet"));
    for (const bytes of unsupported) {
      expect(() => codec.import(bytes, sheetCtx, options)).toThrow(new XlsxRefusal("Unsupported"));
    }
  }
});

it("exports ICS rules without loss and makes materialization losses explicit", () => {
  const { calendar, calendarState: state } = codecSetup();
  const text = new TextDecoder();
  const rules = exportIcs(calendar, { state });
  expect(rules.losses).toEqual([]);
  expect(text.decode(rules.bytes)).toBe(calendar.exportIcs({ state }));
  expect(text.decode(rules.bytes)).toContain("RRULE:FREQ=DAILY;COUNT=2");
  expect(() => exportIcs(calendar, { state, window })).toThrow(new IcsRefusal("LossyExport"));
  expect(() => exportIcs(calendar, { state, window, partial: false })).toThrow(new IcsRefusal("LossyExport"));
  const result = exportIcs(calendar, { state, window, partial: true });
  expect(result).toEqual(exportIcs(calendar, { state, window, partial: true }));
  expect(result.losses).toEqual([{ code: "RecurrenceMaterialized", location: "/events/0", detail: expect.any(String) }]);
  expect(text.decode(result.bytes)).toBe(calendar.exportIcs({ state, window }));
  expect(text.decode(result.bytes).match(/BEGIN:VEVENT/g)).toHaveLength(2);
  expect(text.decode(result.bytes)).not.toContain("RRULE:");
});

it("does not salvage subsecond event precision or invalid and oversized ICS windows", () => {
  const { calendar, calendarState: state } = codecSetup();
  const { state: subsecond } = calendar.apply({
    state, baseTx: state.tx, ctx: calendarCtx, edits: [{ op: "upsertEvent", event: calendarEvent({
      id: "precision", calendarId: "work", start: localDateTime({ year: 2025, month: 1, day: 1 }, 10, 0, 0, 1),
      durationMs: "1000",
    }) }],
  });
  for (const partial of [false, true]) {
    expect(() => exportIcs(calendar, { state: subsecond, partial })).toThrow("InvalidDate");
    expect(() => exportIcs(calendar, { state, window: { startMs: "2", endMs: "1" }, partial })).toThrow("InvalidRequest");
    expect(() => exportIcs(calendar, { state, window: { startMs: "0", endMs: "31708800000" }, partial })).toThrow("LimitExceeded");
  }
});
