import { readFileSync } from "node:fs";

export function loadScheduleWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/schedule.wasm", import.meta.url));
}
