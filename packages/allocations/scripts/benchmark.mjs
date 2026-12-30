import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { ctx, examples, exercise, input, months } from "../test/statement.mjs";

const bytes = loadAllocationsWasm();
exercise(bytes);
const module = await WebAssembly.compile(bytes);
const kit = createAllocations({ wasm: module });
async function measure(scheduleId, periods, op, fields) {
  const request = Buffer.from(canonical({ v: 1, op, ...fields }));
  const expected = Buffer.from(canonical({ ok: true, v: 1, value: kit[op](fields) }));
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
  console.log({ scheduleId, periods, operation: op, samples: samples.length,
    p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
    inputBytes: request.length, outputBytes: expected.length, wasmBytes: bytes.length });
}

const empty = kit.init({ ctx }).state;
for (const example of examples) {
  const { scheduleId } = example;
  const { state } = kit.createSchedule({ ...input(empty), ...example });
  await measure(scheduleId, example.periods.length, "getSchedule", { state, scheduleId });
}

const periods = months(32);
const edits = Array.from({ length: 256 }, (_, i) => ({
  op: "createSchedule", currency: "USD", scheduleId: `sub-${String(i).padStart(3, "0")}`, periods,
  plan: { ...examples[0].plan, serviceEndMs: periods.at(-1).endMs, targetTotalMinor: String(3600000 + i * 101) },
}));
const { state } = kit.apply({ ...input(empty), edits });
const scheduleId = "sub-100";
await measure(scheduleId, 8192, "getSchedule", { state, scheduleId });
await measure(scheduleId, 8192, "apply", { ...input(state), edits: [{ op: "markPosted", scheduleId, periodId: "m1" }] });
