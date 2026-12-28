import assert from "node:assert/strict";
import { calendarWasmUrl } from "@mayotray/calendar";
import { graphWasmUrl } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { canonical } from "@mayotray/host";
import { ledgerWasmUrl } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { linkWasmUrl } from "@mayotray/link";
import { planWasmUrl } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";
import { runSixKitClose } from "./six-kit-close.ts";

for (const [resolved, url] of [
  [import.meta.resolve("@mayotray/ledger/wasm/ledger.wasm"), ledgerWasmUrl],
  [import.meta.resolve("@mayotray/plan/wasm/plan.wasm"), planWasmUrl],
  [import.meta.resolve("@mayotray/graph/wasm/graph.wasm"), graphWasmUrl],
  [import.meta.resolve("@mayotray/calendar/wasm/calendar.wasm"), calendarWasmUrl],
  [import.meta.resolve("@mayotray/link/wasm/link.wasm"), linkWasmUrl],
]) {
  assert.equal(resolved, url.href);
}
for (const load of [loadLedgerWasm, loadPlanWasm, loadGraphWasm]) {
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(load())), []);
}
process.stdout.write(`${canonical(await runSixKitClose())}\n`);
