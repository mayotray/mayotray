import { readFileSync } from "node:fs";

export function loadLedgerWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/ledger.wasm", import.meta.url));
}
