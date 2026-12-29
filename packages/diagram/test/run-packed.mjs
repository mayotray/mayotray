import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { diagramWasmUrl } from "@mayotray/diagram";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { publish } from "./scene.mjs";

const wasm = loadDiagramWasm();
assert.equal(import.meta.resolve("@mayotray/diagram/wasm/diagram.wasm"), diagramWasmUrl.href);
assert.deepEqual(wasm, readFileSync(diagramWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
