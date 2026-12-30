import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ratesWasmUrl } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";
import { publish } from "./quote.mjs";

const wasm = loadRatesWasm();
assert.equal(import.meta.resolve("@mayotray/rates/wasm/rates.wasm"), ratesWasmUrl.href);
assert.deepEqual(wasm, readFileSync(ratesWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
