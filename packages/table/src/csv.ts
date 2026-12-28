import { openCsv, type CsvOptions, type CsvSource } from "@mayotray/host/csv";
import { snapshot } from "./snapshot.js";
import type { Snapshot } from "./types.js";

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

export function createTableCsvCodec(source: CsvSource) {
  return openCsv<Snapshot, TableCsvOptions>(source, "Table", snapshot);
}

export type TableCsvCodec = ReturnType<typeof createTableCsvCodec>;
