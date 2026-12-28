import { loadBrainWasm } from "@mayotray/brain/node";
import { CalendarError, createCalendar, createDurableCalendar } from "@mayotray/calendar";
import { IcsRefusal } from "@mayotray/calendar/ics";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { createDurableFacts, createFacts } from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";
import { compileBuild, createWasmBrainPort, HostError, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { N8nError } from "@mayotray/pipeline/n8n";
import { createBrainPort, createSheetKit, createWorkbook, Refusal } from "@mayotray/sheet";
import type { WorkbookOptions } from "@mayotray/sheet";
import { CsvRefusal } from "@mayotray/sheet/csv";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec, XlsxRefusal } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { createDurableTable, createTable } from "@mayotray/table";
import type { DurableKitOptions, WasmSource } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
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
  ] as const;
  for (const [error, name, code, details] of cases) {
    expect(error).toBeInstanceOf(HostError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name, code, details });
  }
  expect(cases[5][0].message).toBe("Unsupported at /nodes: Unsupported node");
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
