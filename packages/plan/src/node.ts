import { readFileSync } from "node:fs";

export function loadPlanWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/plan.wasm", import.meta.url));
}
