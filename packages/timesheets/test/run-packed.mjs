import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { timesheetsWasmUrl } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { publish } from "./payroll.ts";

const wasm = loadTimesheetsWasm();
assert.equal(import.meta.resolve("@mayotray/timesheets/wasm/timesheets.wasm"), timesheetsWasmUrl.href);
assert.deepEqual(wasm, readFileSync(timesheetsWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
