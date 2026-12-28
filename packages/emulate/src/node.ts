import { readFileSync } from "node:fs";

export function loadEmulateWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_emulate.wasm", import.meta.url));
}
