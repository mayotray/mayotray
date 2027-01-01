import { readFileSync } from "node:fs";

export function loadPaletteWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_palette.wasm", import.meta.url));
}
