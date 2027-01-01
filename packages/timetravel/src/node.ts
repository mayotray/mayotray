import { readFileSync } from "node:fs";

export function loadTimetravelWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_timetravel.wasm", import.meta.url));
}
