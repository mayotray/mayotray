import { openCsv, type CsvOptions, type CsvSource } from "@mayotray/host/csv";
import { snapshot } from "./snapshot.js";
import type { Snapshot } from "./codec.js";

export { CsvRefusal } from "@mayotray/host/csv";
export type { CsvErrorCode, CsvInput, CsvExport, CsvLoss, CsvWindow, CsvWindowOptions } from "@mayotray/host/csv";
export const sheetCsvWasmUrl = (() => {
  try { return new URL("./wasm/csv.wasm", import.meta.url); } catch { return undefined; }
})();

export type SheetCsvOptions = CsvOptions & { sheetName?: string };

export function createSheetCsvCodec(source: CsvSource) {
  return openCsv<Snapshot, SheetCsvOptions>(source, "Sheet", snapshot);
}

export type SheetCsvCodec = ReturnType<typeof createSheetCsvCodec>;
