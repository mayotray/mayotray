import { readFileSync } from "node:fs";

export function loadDiagramWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/diagram.wasm", import.meta.url));
}
