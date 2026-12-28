import { readFileSync } from "node:fs";

export function loadWorkflowWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/workflow.wasm", import.meta.url));
}
