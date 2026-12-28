import { readFileSync } from "node:fs";

export function loadSlidesWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_slides.wasm", import.meta.url));
}
