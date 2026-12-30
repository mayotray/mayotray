import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { allocationsWasmUrl } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { publish } from "./statement.mjs";

const wasm = loadAllocationsWasm();
assert.equal(import.meta.resolve("@mayotray/allocations/wasm/allocations.wasm"), allocationsWasmUrl.href);
assert.deepEqual(wasm, readFileSync(allocationsWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
