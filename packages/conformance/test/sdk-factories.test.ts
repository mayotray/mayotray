import { loadBrainWasm } from "@mayotray/brain/node";
import { CalendarError, createCalendar, createDurableCalendar } from "@mayotray/calendar";
import { IcsRefusal } from "@mayotray/calendar/ics";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { UblError } from "@mayotray/commitments/ubl";
import { ConfigInterchangeError } from "@mayotray/config/toml";
import { DocxError } from "@mayotray/doc/docx";
import { createDurableFacts, createFacts } from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";
import { GraphInterchangeError } from "@mayotray/graph/dot";
import { compileBuild, createWasmBrainPort, HostError, MemoryStorage } from "@mayotray/host";
import { LedgerInterchangeError } from "@mayotray/ledger/beancount";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { N8nError } from "@mayotray/pipeline/n8n";
import { StatementError } from "@mayotray/reconcile/ofx";
import { createBrainPort, createSheetKit, createWorkbook, Refusal } from "@mayotray/sheet";
import type { WorkbookOptions } from "@mayotray/sheet";
import { CsvRefusal } from "@mayotray/sheet/csv";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec, XlsxRefusal } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { PptxError } from "@mayotray/slides/pptx";
import { createDurableTable, createTable } from "@mayotray/table";
import type { DurableKitOptions, WasmSource } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { TodoInterchangeError } from "@mayotray/todos/vtodo";
import { importFcpxml, VideoInterchangeError } from "@mayotray/video/fcpxml";
import { expect, expectTypeOf, it } from "vitest";

it("accepts options with Wasm bytes or a compiled module alongside positional sources", () => {
  const sheet = loadSheetWasm("tier0_calc");
  expect(createSheetKit({ wasm: sheet }).info()).toEqual(createSheetKit(sheet).info());
  const calendar = loadCalendarWasm();
  expect(createCalendar({ wasm: calendar }).info()).toEqual(createCalendar(calendar).info());
  const facts = loadFactsWasm();
  expect(createFacts({ wasm: new WebAssembly.Module(facts) }).info()).toEqual(createFacts(facts).info());
  const link = loadLinkWasm();
  expect(createLink({ wasm: link }).info()).toEqual(createLink(link).info());
  const table = loadTableWasm();
  expect(createTable({ wasm: table }).info()).toEqual(createTable(table).info());
  const bounds = { after: "0", through: "2" };
  expect(createBrainPort({ wasm: sheet }).window(bounds)).toEqual(createBrainPort(new WebAssembly.Module(sheet)).window(bounds));
  const brain = loadBrainWasm();
  expect(createWasmBrainPort({ wasm: brain }).window(bounds))
    .toEqual(createWasmBrainPort(new WebAssembly.Module(brain)).window(bounds));
});

it("preserves strict host options and legacy durable factory calls", async () => {
  expectTypeOf<Parameters<typeof createWorkbook>>().toEqualTypeOf<[options: WorkbookOptions]>();
  expectTypeOf<Parameters<typeof createDurableTable>>().toEqualTypeOf<[wasm: WasmSource, options: DurableKitOptions]>();
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const brain = createWasmBrainPort({ wasm: loadBrainWasm() });
  const store = () => ({
    actor: "test",
    authorize: () => true,
    brain,
    doc: "factory/parity",
    requireBuild: true,
    sampleContext: () => ctx,
    sampleRecordedAtMs: () => "0",
    storage: new MemoryStorage(),
  });
  const facts = compileBuild(loadFactsWasm());
  const calendar = compileBuild(loadCalendarWasm());
  const table = compileBuild(loadTableWasm());
  const sheet = compileBuild(loadSheetWasm("tier0_calc"));
  const pairs = [
    [createDurableFacts({ wasm: facts, store: store() }), createDurableFacts(facts, store())],
    [createDurableCalendar({ wasm: calendar, store: store() }), createDurableCalendar(calendar, store())],
    [createDurableTable({ wasm: table, store: store() }), createDurableTable(table, store())],
    [createWorkbook({ wasm: sheet, ...store() }), createWorkbook({ module: sheet, ...store() })],
  ] as const;
  for (const [modern, legacy] of pairs) {
    const request = { requestId: "create" };
    const receipt = await modern.create(request);
    expect(JSON.parse(receipt)).toMatchObject({ ok: true, value: { tx: "0" } });
    expect(receipt).toBe(await legacy.create(request));
    expect(await modern.pin("0")).toEqual(await legacy.pin("0"));
  }
});

it("keeps each refusal's identity, code, and details under HostError", () => {
  const cases = [
    [new CalendarError("Conflict", { headTx: "1" }), "CalendarError", "Conflict", { headTx: "1" }],
    [new Refusal("Conflict", { headTx: "1" }), "Refusal", "Conflict", { headTx: "1" }],
    [new XlsxRefusal("InvalidZip"), "XlsxRefusal", "InvalidZip", {}],
    [new IcsRefusal("LossyExport"), "IcsRefusal", "LossyExport", {}],
    [new CsvRefusal("InvalidHeader", "/header", "Missing"), "CsvRefusal", "InvalidHeader", { location: "/header", detail: "Missing" }],
    [new N8nError("Unsupported", "/nodes", "Unsupported node"), "N8nError", "Unsupported", { location: "/nodes", detail: "Unsupported node" }],
    [new DocxError("InvalidZip"), "DocxError", "InvalidZip", {}],
    [new PptxError("InvalidZip"), "PptxError", "InvalidZip", {}],
    [new UblError("InvalidXml", "document"), "UblError", "InvalidXml", { field: "document" }],
    [new StatementError("InvalidAmount", "amount"), "StatementError", "InvalidAmount", { field: "amount" }],
    [new LedgerInterchangeError("InvalidAccount", "currency"), "LedgerInterchangeError", "InvalidAccount", { reason: "currency" }],
    [new TodoInterchangeError("LossyConversion", "todo/report", "checklist"), "TodoInterchangeError", "LossyConversion",
      { location: "todo/report", detail: "checklist" }],
    [new GraphInterchangeError("InvalidSyntax", "Expected node", 12), "GraphInterchangeError", "InvalidSyntax",
      { message: "Expected node", offset: 12 }],
    [new ConfigInterchangeError("toml", "InvalidSyntax", "Expected assignment", 5), "ConfigInterchangeError", "InvalidSyntax",
      { format: "toml", reason: "Expected assignment", offset: 5 }],
  ] as const;
  for (const [error, name, code, details] of cases) {
    expect(error).toBeInstanceOf(HostError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name, code, details });
  }
  expect(cases[5][0].message).toBe("Unsupported at /nodes: Unsupported node");
  expect(cases[8][0].field).toBe("document");
  expect(cases[9][0].field).toBe("amount");
  expect(cases[11][0]).toMatchObject({ location: "todo/report", detail: "checklist" });
  expect(cases[12][0].offset).toBe(12);
  expect(cases[13][0]).toMatchObject({ format: "toml", offset: 5 });
  expect(() => importFcpxml("")).toThrow(expect.toSatisfy(error =>
    error instanceof HostError && error instanceof VideoInterchangeError && error.name === "VideoInterchangeError"));
});

it("keeps the XLSX runner explicit before and after a codec call", () => {
  const wasm = loadXlsxWasm();
  const module = new WebAssembly.Module(wasm);
  const codec = createXlsxCodec({ wasm: module });
  expect(codec.info()).toEqual(createXlsxCodec({ wasm }).info());
  expect(codec.info()).toEqual(createXlsxCodec(module).info());
  expect(() => createLink({ wasm: module })).toThrow("EngineProtocol");
  expect(codec.info()).toEqual({ abi: 1, engine: "mayotray.sheet.xlsx/1" });
});
