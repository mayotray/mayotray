import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";
import { commercial } from "../test/quote.mjs";

const bytes = loadRatesWasm();
const kit = createRates({ wasm: bytes });
const input = commercial(kit);
const quote = kit.evaluateQuote(input);
assert.equal(quote.lines.length, 500);
assert.equal(quote.jurisdictions.length, 3);
assert.equal(quote.lines.reduce((n, line) => n + BigInt(line.totalMinor), 0n), BigInt(quote.totalMinor));
const frame = Buffer.from(canonical({ v: 1, op: "evaluateQuote", ...input }));
const response = Buffer.from(canonical({ v: 1, ok: true, value: quote }));
const { exports: guest } = await WebAssembly.instantiate(await WebAssembly.compile(bytes));
guest.__wasm_call_ctors();
const { memory, blood_alloc, blood_free, mayotray_run } = guest;
const initialBytes = memory.buffer.byteLength;
const src = blood_alloc(frame.length, 16);
const dst = blood_alloc(response.length, 16);
new Uint8Array(memory.buffer, src, frame.length).set(frame);
const samples = [];
for (let i = 0; i < 36; i++) {
  const start = process.hrtime.bigint();
  const n = mayotray_run(src, frame.length, dst, response.length);
  const elapsed = process.hrtime.bigint() - start;
  assert.equal(n, response.length);
  assert.ok(Buffer.from(memory.buffer, dst, n).equals(response));
  if (i >= 5) samples.push(Number(elapsed));
}
samples.sort((a, b) => a - b);
blood_free(src, frame.length);
blood_free(dst, response.length);
console.log({ operation: "evaluateQuote", lines: quote.lines.length, jurisdictions: quote.jurisdictions.length,
  totalMinor: quote.totalMinor, samples: samples.length, p50Ns: samples[15], initialBytes,
  highWaterBytes: memory.buffer.byteLength, inputBytes: frame.length, outputBytes: response.length, wasmBytes: bytes.length });
