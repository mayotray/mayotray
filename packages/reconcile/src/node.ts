import { readFileSync } from "node:fs";

export function loadReconcileWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/reconcile.wasm", import.meta.url));
}
