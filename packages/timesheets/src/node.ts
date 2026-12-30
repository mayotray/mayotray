import { readFileSync } from "node:fs";

export function loadTimesheetsWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/timesheets.wasm", import.meta.url));
}
