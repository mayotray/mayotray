import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { ctx, input } from "../test/statement.mjs";
import { richBoard } from "../test/scale.mjs";

const bytes = loadTodosWasm();
const module = new WebAssembly.Module(bytes);
const kit = createTodos({ wasm: module });
const state = richBoard(kit);
assert.equal(state.todos.length, 5000);
const filter = { listId: "board-00", sectionId: "board-00-Queue", overdueAsOfMs: ctx.clockMs, limit: 50 };
const query = kit.query({ state, ...filter });
assert.deepEqual(query.items.map(t => t.id), Array.from({ length: 50 }, (_, i) =>
  `task-${String(Math.floor(i / 8) * 800 + (i % 8)).padStart(4, "0")}`));
const edits = [{ op: "reorderTodo", todoId: "task-4800", beforeId: "task-0000" }];
const moved = kit.apply({ ...input(state), edits });
assert.equal(kit.query({ state: moved.state, ...filter }).items[0].id, "task-4800");
assert.equal(kit.projectPatch({ before: state, ...moved }).length, 2);

for (const [frame, value] of [
  [{ v: 1, op: "query", state, ...filter }, query],
  [{ v: 1, op: "apply", ...input(state), edits }, moved],
]) {
  const request = Buffer.from(canonical(frame));
  const expected = Buffer.from(canonical({ ok: true, v: 1, value }));
  const { exports: guest } = new WebAssembly.Instance(module);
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
  console.log({ operation: frame.op === "apply" ? "reorderTodo" : "query", todos: state.todos.length,
    lists: state.lists.length, samples: samples.length, p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
    inputBytes: request.length, outputBytes: expected.length, wasmBytes: bytes.length });
}
