import { readFileSync } from "node:fs";
import type { Tier } from "./kit.js";

const files: Record<Tier, URL> = {
  tier0_calc: new URL("./wasm/tier0_calc.wasm", import.meta.url),
  tier1_table: new URL("./wasm/tier1_table.wasm", import.meta.url),
  tier2_finance: new URL("./wasm/tier2_finance.wasm", import.meta.url),
  tier3_full: new URL("./wasm/tier3_full.wasm", import.meta.url),
};

export function loadSheetWasm(tier: Tier): Uint8Array<ArrayBuffer> {
  if (!Object.hasOwn(files, tier)) throw new RangeError("Unknown Sheet tier");
  return readFileSync(files[tier]);
}
