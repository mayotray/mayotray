import { readFileSync } from "node:fs";

export function loadSearchWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_search.wasm", import.meta.url));
}
