import { readFileSync } from "node:fs";

export function loadPipelineWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_pipeline.wasm", import.meta.url));
}
