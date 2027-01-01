import { readFileSync } from "node:fs";

export function loadHistoryWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_history.wasm", import.meta.url));
}
