import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createQueue } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";
import { scaledDesk } from "../test/desk.ts";

const bytes = loadQueueWasm();
const wasm = new WebAssembly.Module(bytes);
for (const { request, value } of scaledDesk(createQueue({ wasm }))) {
  const guest = new WebAssembly.Instance(wasm).exports;
  guest.__wasm_call_ctors();
  const { memory, blood_alloc, blood_free, mayotray_run } = guest;
  const frame = Buffer.from(canonical({ ...request, v: 1 }));
  const response = Buffer.from(canonical({ v: 1, ok: true, value }));
  const initialBytes = memory.buffer.byteLength;
  const src = blood_alloc(frame.length, 16);
  const dst = blood_alloc(response.length, 16);
  new Uint8Array(memory.buffer, src, frame.length).set(frame);
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const start = process.hrtime.bigint();
    const n = mayotray_run(src, frame.length, dst, response.length);
    const elapsed = process.hrtime.bigint() - start;
    assert.equal(n, response.length);
    assert.ok(Buffer.from(memory.buffer, dst, n).equals(response));
    if (i >= 10) samples.push(Number(elapsed) / 1e6);
  }
  samples.sort((a, b) => a - b);
  blood_free(src, frame.length);
  blood_free(dst, response.length);
  console.log({ items: 2500, agents: 50, windows: 365, op: request.op, samples: samples.length, p50Ms: samples[15],
    initialBytes, highWaterBytes: memory.buffer.byteLength, inputBytes: frame.length, outputBytes: response.length, wasmBytes: bytes.length });
}
