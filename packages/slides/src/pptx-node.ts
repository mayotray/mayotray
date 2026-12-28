import { readFileSync } from "node:fs";

export function loadSlidesPptxWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_slides_pptx.wasm", import.meta.url));
}

export { loadSlidesPptxWasm as loadPptxWasm };
