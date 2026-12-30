import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reconcileWasmUrl } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { publish } from "./statement.mjs";

const wasm = loadReconcileWasm();
assert.equal(import.meta.resolve("@mayotray/reconcile/wasm/reconcile.wasm"), reconcileWasmUrl.href);
assert.deepEqual(wasm, readFileSync(reconcileWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
