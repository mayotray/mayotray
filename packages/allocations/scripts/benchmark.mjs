import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { ctx, examples, exercise, input } from "../test/statement.mjs";

const bytes = loadAllocationsWasm();
exercise(bytes);
const module = await WebAssembly.compile(bytes);
const kit = createAllocations({ wasm: module });
for (const example of examples) {
  const { scheduleId } = example;
  const { state } = kit.createSchedule({ ...input(kit.init({ ctx }).state), ...example });
  const request = Buffer.from(canonical({ v: 1, op: "getSchedule", state, scheduleId }));
  const expected = Buffer.from(canonical({ ok: true, v: 1, value: kit.getSchedule({ state, scheduleId }) }));
  const { exports: guest } = await WebAssembly.instantiate(module);
  guest.__wasm_call_ctors();
  const { memory, blood_alloc, blood_free, mayotray_run } = guest;
  const initialBytes = memory.buffer.byteLength;
  const src = blood_alloc(request.length, 16);
  const dst = blood_alloc(expected.length, 16);
  new Uint8Array(memory.buffer, src, request.length).set(request);
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const start = process.hrtime.bigint();
    const n = mayotray_run(src, request.length, dst, expected.length);
    const elapsed = process.hrtime.bigint() - start;
    assert.equal(n, expected.length);
    assert.ok(Buffer.from(memory.buffer, dst, n).equals(expected));
    if (i >= 10) samples.push(Number(elapsed));
  }
  samples.sort((a, b) => a - b);
  blood_free(src, request.length);
  blood_free(dst, expected.length);
  console.log({ scheduleId, periods: example.periods.length, operation: "getSchedule", samples: samples.length,
    p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
    inputBytes: request.length, outputBytes: expected.length, wasmBytes: bytes.length });
}
