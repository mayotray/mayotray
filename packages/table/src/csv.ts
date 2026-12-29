import { canonical, EngineError, loadEngine, resolveBuild, type Ctx } from "@mayotray/host";
import { CsvRefusal, openCsv } from "@mayotray/host/csv";
import type { CsvErrorCode, CsvInput, CsvLoss, CsvOptions, CsvSource } from "@mayotray/host/csv";
import { fields, snapshot } from "./snapshot.js";
import type { AppendRowsEdit, Snapshot } from "./types.js";

export { CsvRefusal } from "@mayotray/host/csv";
export type { CsvErrorCode, CsvInput, CsvExport, CsvLoss, CsvWindow, CsvWindowOptions } from "@mayotray/host/csv";
export const tableCsvWasmUrl = (() => {
  try { return new URL("./wasm/csv.wasm", import.meta.url); } catch { return undefined; }
})();

export type CsvColumn = { name: string } & (
  | { kind: "text" | "int64" | "bool" | "date" | "timestamp" }
  | { kind: "decimal"; scale?: number }
);
export type TableCsvOptions = CsvOptions & {
  tableName?: string;
  header?: boolean;
  columns?: readonly CsvColumn[];
};

export type HeaderMapping = { column: number; original: string; normalized: string; collision: boolean };
export type TableCsvImportOptions = TableCsvOptions & { ctx?: Ctx; normalizeHeaders?: boolean };
export type TableCsvAppendOptions = TableCsvImportOptions & { ids?: readonly string[] };
export type TableCsvReport = { losses: CsvLoss[]; headerMapping?: HeaderMapping[] };
export type TableCsvImport = TableCsvReport & { snapshot: Snapshot };
export type TableCsvAppend = TableCsvReport & { edit: AppendRowsEdit };

const importErrors = [
  "InvalidHeader", "InvalidColumns", "InvalidRequest", "InvalidContext", "InvalidValue", "InvalidScale",
  "EmptyTable", "InvalidTable", "LimitExceeded", "InvalidUtf8", "Utf8Bom", "RaggedRow", "MalformedCsv",
] as const satisfies readonly CsvErrorCode[];

function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

function checkOptions(options: TableCsvImportOptions) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new CsvRefusal("InvalidRequest");
  try { canonical(options); } catch { throw new CsvRefusal("InvalidRequest"); }
}

function decoded(input: CsvInput): string {
  if (typeof input === "string") {
    if (input.length > 1_048_576) throw new CsvRefusal("LimitExceeded");
    if (!input.isWellFormed()) throw new CsvRefusal("InvalidUtf8");
    return input;
  }
  if (!(input instanceof Uint8Array || input instanceof ArrayBuffer)) throw new CsvRefusal("InvalidRequest");
  if (input.byteLength > 1_048_576) throw new CsvRefusal("LimitExceeded");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
  } catch {
    throw new CsvRefusal("InvalidUtf8");
  }
}

function mappedHeader(item: unknown, index: number): item is HeaderMapping {
  return fields(item, "column", "original", "normalized", "collision") && item.column === index + 1 &&
    typeof item.original === "string" && typeof item.normalized === "string" &&
    /^[a-z0-9_]{1,64}$/.test(item.normalized) && typeof item.collision === "boolean";
}

function importLoss(item: unknown): item is CsvLoss {
  return fields(item, "code", "detail", "location") && (item.code === "RaggedRow" || item.code === "Utf8Bom") &&
    typeof item.detail === "string" && typeof item.location === "string";
}

export function createTableCsvCodec(source: CsvSource) {
  const wasm = resolveBuild(source.wasm);
  const base = openCsv<Snapshot, TableCsvOptions>({ wasm }, "Table", snapshot);
  const engine = loadEngine(wasm, { kit: "mayotray.csv" });

  function importRows(input: CsvInput, options: TableCsvImportOptions & { normalizeHeaders: true }): TableCsvImport & { headerMapping: HeaderMapping[] };
  function importRows(input: CsvInput, options?: TableCsvImportOptions): TableCsvImport;
  function importRows(input: CsvInput, options: TableCsvImportOptions = {}): TableCsvImport {
    if (!options || !Object.hasOwn(options, "normalizeHeaders")) return base.import(input, options);
    checkOptions(options);
    const { normalizeHeaders, ...plain } = options;
    if (normalizeHeaders === false) return base.import(input, plain);
    if (normalizeHeaders !== true || ["text", "v", "op"].some(key => Object.hasOwn(plain, key))) {
      throw new CsvRefusal("InvalidRequest");
    }
    const reply = engine.run({
      v: 1, op: "importTable", text: decoded(input), normalizeHeaders,
      ctx: { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" },
      header: true, partial: false, columns: [], delimiter: ",", tableName: "Table1", ...plain,
    });
    if (!reply.ok) {
      if (reply.code === "LimitExceeded" && fields(reply.details)) throw new CsvRefusal("LimitExceeded");
      const code = importErrors.find(name => name === reply.code);
      const { detail, location } = reply.details;
      check(code && fields(reply.details, "detail", "location") && typeof detail === "string" && typeof location === "string");
      throw new CsvRefusal(code, location, detail);
    }
    const value = reply.value;
    check(fields(value, "snapshot", "losses", "headerMapping") && snapshot(value.snapshot) &&
      value.snapshot.tables.length === 1 && Array.isArray(value.losses) && value.losses.every(importLoss) &&
      (plain.partial || !value.losses.length) && Array.isArray(value.headerMapping) &&
      value.headerMapping.length === value.snapshot.tables[0]?.columns.length && value.headerMapping.every(mappedHeader));
    return { snapshot: value.snapshot, headerMapping: value.headerMapping, losses: value.losses };
  }

  function appendRows(input: CsvInput, options: TableCsvAppendOptions & { normalizeHeaders: true }): TableCsvAppend & { headerMapping: HeaderMapping[] };
  function appendRows(input: CsvInput, options?: TableCsvAppendOptions): TableCsvAppend;
  function appendRows(input: CsvInput, options: TableCsvAppendOptions = {}): TableCsvAppend {
    checkOptions(options);
    const { ids, ...config } = options;
    const { snapshot: chunk, ...report } = importRows(input, config);
    const table = chunk.tables[0];
    check(table && chunk.tables.length === 1 && Array.isArray(table.rows) && Array.isArray(table.columns));
    if (!table.rows.length) throw new CsvRefusal("EmptyTable");
    if (ids !== undefined && (!Array.isArray(ids) || ids.length !== table.rows.length || ids.some(id => typeof id !== "string"))) {
      throw new CsvRefusal("InvalidRequest", "/ids", "Expected one row ID per data record");
    }
    return {
      ...report,
      edit: {
        op: "appendRows", table: table.name,
        columns: table.columns.map(({ name, kind }) => ({ name, kind })),
        rows: table.rows.map(({ cells }, i) => ({ id: ids?.[i] ?? null, cells })),
      },
    };
  }

  return { ...base, import: importRows, appendRows };
}

export type TableCsvCodec = ReturnType<typeof createTableCsvCodec>;
