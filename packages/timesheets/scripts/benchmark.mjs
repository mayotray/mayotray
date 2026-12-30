import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { exercise, period } from "../test/payroll.ts";

const bytes = loadTimesheetsWasm();
const { state, summary } = exercise(bytes);
const { exports: guest } = await WebAssembly.instantiate(await WebAssembly.compile(bytes));
guest.__wasm_call_ctors();
const { memory, blood_alloc, blood_free, mayotray_run } = guest;
const input = { v: 1, op: "summarizePeriod", state, period };
const frame = Buffer.from(canonical(input));
const response = Buffer.from(canonical({ v: 1, ok: true, value: summary }));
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
console.log({ workers: summary.workers.length, days: 14, entries: state.events.length, operation: "summarizePeriod", samples: samples.length,
  p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
  inputBytes: frame.length, outputBytes: response.length, wasmBytes: bytes.length });
