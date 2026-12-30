import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { ctx, exercise, rules, statement } from "../test/statement.mjs";

const bytes = loadReconcileWasm();
exercise(bytes);
const kit = createReconcile({ wasm: bytes });
const { state } = statement(kit);
const { exports: guest } = await WebAssembly.instantiate(await WebAssembly.compile(bytes));
guest.__wasm_call_ctors();
const { memory, blood_alloc, blood_free, mayotray_run } = guest;
const input = { v: 1, op: "apply", baseTx: state.tx, ctx, state, edits: [{ op: "autoMatch", rules }] };
const frame = Buffer.from(canonical(input));
const expected = kit.apply({ baseTx: state.tx, ctx, state, edits: input.edits });
const response = Buffer.from(canonical({ v: 1, ok: true, value: expected }));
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
console.log({ left: 500, right: 540, operation: "apply(autoMatch)", samples: samples.length,
  p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
  inputBytes: frame.length, outputBytes: response.length, wasmBytes: bytes.length });
