import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pdfWasmUrl } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { publish } from "./publication.mjs";

const wasm = loadPdfWasm();
assert.equal(import.meta.resolve("@mayotray/pdf/wasm/mayotray_pdf.wasm"), pdfWasmUrl.href);
assert.deepEqual(wasm, readFileSync(pdfWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
