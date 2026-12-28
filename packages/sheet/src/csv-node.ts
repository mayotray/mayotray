import { readFileSync } from "node:fs";

export function loadSheetCsvWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/csv.wasm", import.meta.url));
}
