import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { docWasmUrl } from "@mayotray/doc";
import { docxWasmUrl } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { loadDocWasm } from "@mayotray/doc/node";
import { ledgerWasmUrl } from "@mayotray/ledger";
import { linkWasmUrl } from "@mayotray/link";
import { publish } from "./browser.ts";
import { runDeckPipeline } from "./deck-pipeline.ts";

function verified(name, url, bytes) {
  assert.equal(import.meta.resolve(`@mayotray/doc/wasm/${name}.wasm`), url.href);
  assert.deepEqual(bytes, readFileSync(url));
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(WebAssembly.Module.exports(module).map(({ name }) => name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  return module;
}
const doc = verified("mayotray_doc", docWasmUrl, loadDocWasm());
const docx = verified("mayotray_doc_docx", docxWasmUrl, loadDocxWasm());
writeFileSync(process.argv[2], publish(doc, docx));
const load = url => new WebAssembly.Module(readFileSync(url));
const ledger = load(ledgerWasmUrl);
const link = load(linkWasmUrl);
const sheet = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));
process.stdout.write(`${await runDeckPipeline({ doc, ledger, link, sheet })}\n`);
