import { readFileSync } from "node:fs";

export function loadGraphWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/graph.wasm", import.meta.url));
}
